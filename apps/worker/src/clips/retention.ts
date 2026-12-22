import { and, asc, eq, isNotNull, lte, sql } from "drizzle-orm";
import {
  clipExports,
  clipRenderJobs,
  clips,
  type Database,
} from "@warfork-ranked/db";
import {
  DEFAULT_CLIP_STALE_JOB_TIMEOUT_MS,
  DEFAULT_R2_BUCKET_SOFT_LIMIT_BYTES,
  DEFAULT_R2_BUCKET_TARGET_BYTES,
} from "../env.js";
import { defaultLogger, serializeError, type Logger } from "../logger.js";
import type { R2FullUploader } from "../storage/r2.js";

export const DEFAULT_MAX_RENDER_JOB_ATTEMPTS = 2;

export interface ExpireExportsOptions {
  r2Uploader: Pick<R2FullUploader, "enabled" | "deleteObject">;
  now?: () => Date;
  logger?: Logger;
}

export interface ExpireExportsResult {
  expiredCount: number;
  deletedBytes: number;
  errors: number;
}

export interface PruneR2BudgetOptions {
  r2Uploader: Pick<R2FullUploader, "enabled" | "listObjects" | "deleteObject">;
  softLimitBytes?: number;
  targetBytes?: number;
  now?: () => Date;
  logger?: Logger;
}

export interface PruneR2BudgetResult {
  skipped: boolean;
  totalBytesBefore: number;
  totalBytesAfter: number;
  prunedCount: number;
  reclaimedBytes: number;
  errors: number;
}

export interface RecoverStaleJobsOptions {
  staleTimeoutMs?: number;
  maxAttempts?: number;
  now?: () => Date;
  logger?: Logger;
}

export interface RecoverStaleJobsResult {
  requeuedCount: number;
  failedCount: number;
}

export interface ClipRetentionCycleOptions {
  r2Uploader: Pick<R2FullUploader, "enabled" | "listObjects" | "deleteObject">;
  softLimitBytes?: number;
  targetBytes?: number;
  staleTimeoutMs?: number;
  maxAttempts?: number;
  now?: () => Date;
  logger?: Logger;
}

export interface ClipRetentionCycleResult {
  exports: ExpireExportsResult;
  budget: PruneR2BudgetResult;
  staleJobs: RecoverStaleJobsResult;
}

function isS3NotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const e = err as {
    name?: string;
    Code?: string;
    code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return (
    e.name === "NoSuchKey" ||
    e.name === "NotFound" ||
    e.Code === "NoSuchKey" ||
    e.code === "NoSuchKey" ||
    e.$metadata?.httpStatusCode === 404
  );
}

/**
 * Deletes expired high-quality HEVC exports (`status = 'ready' AND expires_at <= NOW()`)
 * from Cloudflare R2 and marks their database rows `expired`.
 */
export async function expireOldClipExports(
  db: Database,
  options: ExpireExportsOptions,
): Promise<ExpireExportsResult> {
  const logger = options.logger ?? defaultLogger;
  const now = (options.now ?? (() => new Date()))();

  const expiredRows = await db
    .select({
      id: clipExports.id,
      r2Key: clipExports.r2Key,
      fileSizeBytes: clipExports.fileSizeBytes,
    })
    .from(clipExports)
    .where(
      and(
        eq(clipExports.status, "ready"),
        isNotNull(clipExports.expiresAt),
        lte(clipExports.expiresAt, now),
      ),
    );

  let expiredCount = 0;
  let deletedBytes = 0;
  let errors = 0;

  for (const row of expiredRows) {
    try {
      if (row.r2Key && options.r2Uploader.enabled) {
        try {
          await options.r2Uploader.deleteObject(row.r2Key);
        } catch (err: unknown) {
          if (!isS3NotFoundError(err)) {
            throw err;
          }
        }
      }

      await db
        .update(clipExports)
        .set({
          status: "expired",
          r2Key: null,
          fileSizeBytes: null,
        })
        .where(eq(clipExports.id, row.id));

      expiredCount += 1;
      deletedBytes += row.fileSizeBytes ?? 0;
    } catch (err: unknown) {
      errors += 1;
      logger.error("clip_export_expiry_error", {
        exportId: row.id,
        r2Key: row.r2Key,
        error: serializeError(err),
      });
    }
  }

  if (expiredCount > 0) {
    logger.info("clip_exports_expired", {
      expiredCount,
      deletedBytes,
      errors,
    });
  }

  return { expiredCount, deletedBytes, errors };
}

/**
 * Measures total Cloudflare R2 bucket usage across all prefixes (maps, images,
 * demos, HUDs, public clips, active exports). When usage exceeds
 * `softLimitBytes` (default 9.0 GB), deletes the oldest public `720p60` MP4s
 * (preserving metadata and `.webp` thumbnails) until usage drops to or below
 * `targetBytes` (default 8.5 GB).
 */
export async function prunePublicClipsForR2Budget(
  db: Database,
  options: PruneR2BudgetOptions,
): Promise<PruneR2BudgetResult> {
  const logger = options.logger ?? defaultLogger;
  const softLimitBytes =
    options.softLimitBytes ?? DEFAULT_R2_BUCKET_SOFT_LIMIT_BYTES;
  const targetBytes = Math.min(
    options.targetBytes ?? DEFAULT_R2_BUCKET_TARGET_BYTES,
    softLimitBytes,
  );
  const now = (options.now ?? (() => new Date()))();

  if (!options.r2Uploader.enabled) {
    return {
      skipped: true,
      totalBytesBefore: 0,
      totalBytesAfter: 0,
      prunedCount: 0,
      reclaimedBytes: 0,
      errors: 0,
    };
  }

  const allObjects = await options.r2Uploader.listObjects("");
  const sizeByKey = new Map<string, number>();
  let totalBytesBefore = 0;
  for (const obj of allObjects) {
    const size = Math.max(0, obj.size);
    sizeByKey.set(obj.key, size);
    totalBytesBefore += size;
  }

  if (totalBytesBefore <= softLimitBytes) {
    return {
      skipped: false,
      totalBytesBefore,
      totalBytesAfter: totalBytesBefore,
      prunedCount: 0,
      reclaimedBytes: 0,
      errors: 0,
    };
  }

  const candidates = await db
    .select({
      id: clips.id,
      previewR2Key: clips.previewR2Key,
      previewSizeBytes: clips.previewSizeBytes,
    })
    .from(clips)
    .where(
      and(eq(clips.previewStatus, "ready"), isNotNull(clips.previewR2Key)),
    )
    .orderBy(asc(clips.createdAt), asc(clips.id));

  let currentBytes = totalBytesBefore;
  let prunedCount = 0;
  let reclaimedBytes = 0;
  let errors = 0;

  for (const clip of candidates) {
    if (currentBytes <= targetBytes) {
      break;
    }
    const key = clip.previewR2Key;
    if (!key) {
      continue;
    }

    try {
      try {
        await options.r2Uploader.deleteObject(key);
      } catch (err: unknown) {
        if (!isS3NotFoundError(err)) {
          throw err;
        }
      }

      const objectSize = sizeByKey.get(key) ?? clip.previewSizeBytes ?? 0;

      await db
        .update(clips)
        .set({
          previewStatus: "pruned",
          previewR2Key: null,
          previewSizeBytes: null,
          updatedAt: now,
        })
        .where(eq(clips.id, clip.id));

      currentBytes = Math.max(0, currentBytes - objectSize);
      reclaimedBytes += objectSize;
      prunedCount += 1;
    } catch (err: unknown) {
      errors += 1;
      logger.error("clip_r2_budget_prune_error", {
        clipId: clip.id,
        previewR2Key: key,
        error: serializeError(err),
      });
    }
  }

  logger.info("r2_budget_prune_complete", {
    totalBytesBefore,
    totalBytesAfter: currentBytes,
    softLimitBytes,
    targetBytes,
    prunedCount,
    reclaimedBytes,
    errors,
  });

  return {
    skipped: false,
    totalBytesBefore,
    totalBytesAfter: currentBytes,
    prunedCount,
    reclaimedBytes,
    errors,
  };
}

/**
 * Recovers `clip_render_jobs` stuck in `running` whose heartbeat is older than
 * `staleTimeoutMs` (default 5 minutes): requeues if `attempts < maxAttempts`
 * (default `2`), otherwise marks `failed` along with the parent clip/export.
 */
export async function recoverStaleRenderJobs(
  db: Database,
  options: RecoverStaleJobsOptions = {},
): Promise<RecoverStaleJobsResult> {
  const logger = options.logger ?? defaultLogger;
  const staleTimeoutMs =
    options.staleTimeoutMs ?? DEFAULT_CLIP_STALE_JOB_TIMEOUT_MS;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_RENDER_JOB_ATTEMPTS;
  const now = (options.now ?? (() => new Date()))();
  const cutoff = new Date(now.getTime() - staleTimeoutMs);

  const staleJobs = await db
    .select({
      id: clipRenderJobs.id,
      jobKind: clipRenderJobs.jobKind,
      clipId: clipRenderJobs.clipId,
      exportId: clipRenderJobs.exportId,
      attempts: clipRenderJobs.attempts,
    })
    .from(clipRenderJobs)
    .where(
      and(
        eq(clipRenderJobs.status, "running"),
        sql`COALESCE(${clipRenderJobs.workerHeartbeatAt}, ${clipRenderJobs.startedAt}, ${clipRenderJobs.createdAt}) < ${cutoff}`,
      ),
    );

  let requeuedCount = 0;
  let failedCount = 0;

  for (const job of staleJobs) {
    if (job.attempts < maxAttempts) {
      const msg = "Worker heartbeat timed out; requeued automatically.";
      await db
        .update(clipRenderJobs)
        .set({
          status: "queued",
          workerHeartbeatAt: null,
          startedAt: null,
          progressPct: 0,
          stageText: "requeued_after_stale_heartbeat",
          errorText: msg,
        })
        .where(eq(clipRenderJobs.id, job.id));

      if (job.jobKind === "public_preview") {
        await db
          .update(clips)
          .set({ previewStatus: "queued", updatedAt: now })
          .where(
            and(eq(clips.id, job.clipId), eq(clips.previewStatus, "rendering")),
          );
      } else if (job.exportId !== null) {
        await db
          .update(clipExports)
          .set({ status: "queued" })
          .where(
            and(
              eq(clipExports.id, job.exportId),
              eq(clipExports.status, "rendering"),
            ),
          );
      }

      requeuedCount += 1;
      logger.warn("clip_render_job_requeued_stale", {
        jobId: job.id,
        clipId: job.clipId,
        exportId: job.exportId,
        attempts: job.attempts,
      });
    } else {
      const msg = "Render job timed out after maximum retry attempts.";
      await db
        .update(clipRenderJobs)
        .set({
          status: "failed",
          finishedAt: now,
          stageText: "failed_stale_timeout",
          errorText: msg,
        })
        .where(eq(clipRenderJobs.id, job.id));

      if (job.jobKind === "public_preview") {
        await db
          .update(clips)
          .set({
            previewStatus: "failed",
            lastError: msg,
            updatedAt: now,
          })
          .where(eq(clips.id, job.clipId));
      } else if (job.exportId !== null) {
        await db
          .update(clipExports)
          .set({
            status: "failed",
            errorText: msg,
          })
          .where(eq(clipExports.id, job.exportId));
      }

      failedCount += 1;
      logger.error("clip_render_job_failed_stale", {
        jobId: job.id,
        clipId: job.clipId,
        exportId: job.exportId,
        attempts: job.attempts,
      });
    }
  }

  return { requeuedCount, failedCount };
}

/**
 * Runs the complete Phase 5 retention and recovery cycle:
 * 1. Expire 7-day-old high-quality HEVC exports from R2 + DB.
 * 2. Prune oldest public `720p60` MP4s if total R2 bucket usage exceeds 9.0 GB.
 * 3. Recover stale `running` render jobs whose heartbeat timed out (> 5 min).
 */
export async function runClipRetentionCycle(
  db: Database,
  options: ClipRetentionCycleOptions,
): Promise<ClipRetentionCycleResult> {
  const exports = await expireOldClipExports(db, {
    r2Uploader: options.r2Uploader,
    now: options.now,
    logger: options.logger,
  });

  const budget = await prunePublicClipsForR2Budget(db, {
    r2Uploader: options.r2Uploader,
    softLimitBytes: options.softLimitBytes,
    targetBytes: options.targetBytes,
    now: options.now,
    logger: options.logger,
  });

  const staleJobs = await recoverStaleRenderJobs(db, {
    staleTimeoutMs: options.staleTimeoutMs,
    maxAttempts: options.maxAttempts,
    now: options.now,
    logger: options.logger,
  });

  return { exports, budget, staleJobs };
}
