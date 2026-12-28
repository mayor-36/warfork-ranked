import { and, asc, eq, isNotNull, lte, sql } from "drizzle-orm";
import {
  clipExports,
  clipRenderJobs,
  clips,
  cupVods,
  r2UsageSnapshots,
  type Database,
} from "@warfork-ranked/db";
import {
  DEFAULT_CLIP_STALE_JOB_TIMEOUT_MS,
  DEFAULT_R2_BUCKET_SOFT_LIMIT_BYTES,
  DEFAULT_R2_BUCKET_TARGET_BYTES,
} from "../env.js";
import { defaultLogger, serializeError, type Logger } from "../logger.js";
import type { R2FullUploader, R2ObjectSummary } from "../storage/r2.js";

export const DEFAULT_MAX_RENDER_JOB_ATTEMPTS = 2;
export const DEFAULT_MAX_CUP_VOD_ATTEMPTS = 2;
export const DEFAULT_CUP_VOD_STALE_JOB_TIMEOUT_MS = 10 * 60 * 1000;
export const COMPETITION_VOD_R2_PREFIX = "competitions/vods/";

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
  prelistedObjects?: readonly R2ObjectSummary[];
  softLimitBytes?: number;
  targetBytes?: number;
  now?: () => Date;
  logger?: Logger;
}

export interface PruneR2BudgetResult {
  skipped: boolean;
  totalBytesBefore: number;
  totalBytesAfter: number;
  objectCount: number;
  breakdownBytes: Record<string, number>;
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
  cupVodStaleTimeoutMs?: number;
  maxAttempts?: number;
  now?: () => Date;
  logger?: Logger;
}

export interface ClipRetentionCycleResult {
  exports: ExpireExportsResult;
  cupVods: ExpireExportsResult;
  budget: PruneR2BudgetResult;
  orphans: SweepOrphansResult;
  staleJobs: RecoverStaleJobsResult;
  staleCupVods: RecoverStaleJobsResult;
}

export interface SweepOrphansOptions {
  r2Uploader: Pick<R2FullUploader, "enabled" | "listObjects" | "deleteObject">;
  prelistedObjects?: readonly R2ObjectSummary[];
  minAgeMs?: number;
  now?: () => Date;
  logger?: Logger;
}

export interface SweepOrphansResult {
  deletedCount: number;
  deletedBytes: number;
  deletedKeys?: string[];
  errors: number;
}

export const R2_USAGE_SNAPSHOT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Maps an R2 object key to a coarse usage category for the admin budget meter. */
export function categorizeR2Key(key: string): string {
  if (key.startsWith("demos/")) return "demos";
  if (key.startsWith("basewf/")) return "maps";
  if (key.startsWith("maps/")) return "map_images";
  if (key.startsWith("clips/public/")) return "public_clips";
  if (key.startsWith("clips/thumbs/")) return "clip_thumbnails";
  if (key.startsWith("clips/exports/")) return "exports";
  if (key.startsWith(COMPETITION_VOD_R2_PREFIX)) return "competition_vods";
  if (key.startsWith("assets/huds/")) return "huds";
  return "other";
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
      if (row.r2Key) {
        if (!row.r2Key.startsWith("clips/exports/")) {
          errors += 1;
          logger.error("clip_export_expiry_unexpected_key_prefix", {
            exportId: row.id,
            r2Key: row.r2Key,
          });
          continue;
        }
        if (!options.r2Uploader.enabled) {
          continue;
        }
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
 * Deletes expired stitched competition VODs (`status = 'ready' AND expires_at <= NOW()`)
 * under `competitions/vods/` from Cloudflare R2 and marks their rows `expired`.
 */
export async function expireOldCupVods(
  db: Database,
  options: ExpireExportsOptions,
): Promise<ExpireExportsResult> {
  const logger = options.logger ?? defaultLogger;
  const now = (options.now ?? (() => new Date()))();

  const expiredRows = await db
    .select({
      id: cupVods.id,
      r2Key: cupVods.r2Key,
      fileSizeBytes: cupVods.fileSizeBytes,
    })
    .from(cupVods)
    .where(
      and(
        eq(cupVods.status, "ready"),
        isNotNull(cupVods.expiresAt),
        lte(cupVods.expiresAt, now),
      ),
    );

  let expiredCount = 0;
  let deletedBytes = 0;
  let errors = 0;

  for (const row of expiredRows) {
    try {
      if (row.r2Key) {
        if (!row.r2Key.startsWith(COMPETITION_VOD_R2_PREFIX)) {
          errors += 1;
          logger.error("cup_vod_expiry_unexpected_key_prefix", {
            vodId: row.id,
            r2Key: row.r2Key,
          });
          continue;
        }
        if (!options.r2Uploader.enabled) {
          continue;
        }
        try {
          await options.r2Uploader.deleteObject(row.r2Key);
        } catch (err: unknown) {
          if (!isS3NotFoundError(err)) {
            throw err;
          }
        }
      }

      await db
        .update(cupVods)
        .set({
          status: "expired",
          r2Key: null,
          fileSizeBytes: null,
        })
        .where(eq(cupVods.id, row.id));

      expiredCount += 1;
      deletedBytes += row.fileSizeBytes ?? 0;
    } catch (err: unknown) {
      errors += 1;
      logger.error("cup_vod_expiry_error", {
        vodId: row.id,
        r2Key: row.r2Key,
        error: serializeError(err),
      });
    }
  }

  if (expiredCount > 0) {
    logger.info("cup_vods_expired", {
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
      objectCount: 0,
      breakdownBytes: {},
      prunedCount: 0,
      reclaimedBytes: 0,
      errors: 0,
    };
  }

  const allObjects =
    options.prelistedObjects ?? (await options.r2Uploader.listObjects(""));
  const sizeByKey = new Map<string, number>();
  const breakdownBytes: Record<string, number> = {};
  let totalBytesBefore = 0;
  for (const obj of allObjects) {
    const size = Math.max(0, obj.size);
    sizeByKey.set(obj.key, size);
    totalBytesBefore += size;
    const category = categorizeR2Key(obj.key);
    breakdownBytes[category] = (breakdownBytes[category] ?? 0) + size;
  }
  let objectCount = allObjects.length;

  if (totalBytesBefore <= softLimitBytes) {
    return {
      skipped: false,
      totalBytesBefore,
      totalBytesAfter: totalBytesBefore,
      objectCount,
      breakdownBytes,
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
    .orderBy(asc(clips.createdAt), asc(clips.id))
    .limit(200);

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
    if (!key.startsWith("clips/public/")) {
      errors += 1;
      logger.error("clip_r2_budget_prune_unexpected_key_prefix", {
        clipId: clip.id,
        previewR2Key: key,
      });
      continue;
    }

    try {
      const updated = await db
        .update(clips)
        .set({
          previewStatus: "pruned",
          previewR2Key: null,
          previewSizeBytes: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(clips.id, clip.id),
            eq(clips.previewR2Key, key),
            eq(clips.previewStatus, "ready"),
          ),
        )
        .returning({ id: clips.id });

      if (updated.length === 0) {
        continue;
      }

      try {
        await options.r2Uploader.deleteObject(key);
      } catch (err: unknown) {
        if (!isS3NotFoundError(err)) {
          throw err;
        }
      }

      const existedInListing = sizeByKey.has(key);
      const objectSize = sizeByKey.get(key) ?? 0;

      prunedCount += 1;
      if (existedInListing) {
        currentBytes = Math.max(0, currentBytes - objectSize);
        breakdownBytes.public_clips = Math.max(
          0,
          (breakdownBytes.public_clips ?? 0) - objectSize,
        );
        reclaimedBytes += objectSize;
        objectCount = Math.max(0, objectCount - 1);
      }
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
    objectCount,
    breakdownBytes,
    prunedCount,
    reclaimedBytes,
    errors,
  };
}

/**
 * Deletes clip objects (`clips/public/`, `clips/thumbs/`, `clips/exports/`) in R2
 * that are no longer referenced by any `clips`/`clip_exports` row (superseded
 * re-render takes, deleted clips) and are older than `minAgeMs` (default 1 hour,
 * so freshly uploaded-but-not-yet-committed renders are never removed).
 */
export async function sweepOrphanClipObjects(
  db: Database,
  options: SweepOrphansOptions,
): Promise<SweepOrphansResult> {
  const logger = options.logger ?? defaultLogger;
  const minAgeMs = options.minAgeMs ?? 3_600_000;
  const now = (options.now ?? (() => new Date()))();
  const result: SweepOrphansResult = {
    deletedCount: 0,
    deletedBytes: 0,
    deletedKeys: [],
    errors: 0,
  };

  if (!options.r2Uploader.enabled) {
    return result;
  }

  const orphanPrefixes = [
    "clips/public/",
    "clips/thumbs/",
    "clips/exports/",
    COMPETITION_VOD_R2_PREFIX,
  ];
  let listed: R2ObjectSummary[];
  if (options.prelistedObjects) {
    listed = options.prelistedObjects.filter((obj) =>
      orphanPrefixes.some((p) => obj.key.startsWith(p)),
    );
  } else {
    listed = [];
    for (const prefix of orphanPrefixes) {
      listed.push(...(await options.r2Uploader.listObjects(prefix)));
    }
  }
  if (listed.length === 0) {
    return result;
  }

  const referenced = new Set<string>();
  const clipRows = await db
    .select({
      previewR2Key: clips.previewR2Key,
      thumbnailR2Key: clips.thumbnailR2Key,
    })
    .from(clips);
  for (const row of clipRows) {
    if (row.previewR2Key) referenced.add(row.previewR2Key);
    if (row.thumbnailR2Key) referenced.add(row.thumbnailR2Key);
  }
  const exportRows = await db
    .select({ r2Key: clipExports.r2Key })
    .from(clipExports)
    .where(isNotNull(clipExports.r2Key));
  for (const row of exportRows) {
    if (row.r2Key) referenced.add(row.r2Key);
  }
  const vodRows = await db
    .select({ r2Key: cupVods.r2Key })
    .from(cupVods)
    .where(isNotNull(cupVods.r2Key));
  for (const row of vodRows) {
    if (row.r2Key) referenced.add(row.r2Key);
  }

  for (const obj of listed) {
    if (referenced.has(obj.key) || !obj.lastModified) {
      continue;
    }
    if (now.getTime() - obj.lastModified.getTime() < minAgeMs) {
      continue;
    }
    try {
      try {
        await options.r2Uploader.deleteObject(obj.key);
      } catch (err: unknown) {
        if (!isS3NotFoundError(err)) {
          throw err;
        }
      }
      result.deletedCount += 1;
      result.deletedBytes += Math.max(0, obj.size);
      result.deletedKeys?.push(obj.key);
    } catch (err: unknown) {
      result.errors += 1;
      logger.error("clip_orphan_sweep_error", {
        key: obj.key,
        error: serializeError(err),
      });
    }
  }

  if (result.deletedCount > 0) {
    logger.info("clip_orphans_swept", { ...result });
  }
  return result;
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
      const requeued = await db.transaction(async (tx) => {
        const updated = await tx
          .update(clipRenderJobs)
          .set({
            status: "queued",
            workerHeartbeatAt: null,
            startedAt: null,
            progressPct: 0,
            stageText: "requeued_after_stale_heartbeat",
            errorText: msg,
          })
          .where(
            and(
              eq(clipRenderJobs.id, job.id),
              eq(clipRenderJobs.status, "running"),
              sql`COALESCE(${clipRenderJobs.workerHeartbeatAt}, ${clipRenderJobs.startedAt}, ${clipRenderJobs.createdAt}) < ${cutoff}`,
            ),
          )
          .returning({ id: clipRenderJobs.id });

        if (updated.length === 0) {
          return false;
        }

        if (job.jobKind === "public_preview") {
          await tx
            .update(clips)
            .set({ previewStatus: "queued", updatedAt: now })
            .where(
              and(eq(clips.id, job.clipId), eq(clips.previewStatus, "rendering")),
            );
        } else if (job.exportId !== null) {
          await tx
            .update(clipExports)
            .set({ status: "queued" })
            .where(
              and(
                eq(clipExports.id, job.exportId),
                eq(clipExports.status, "rendering"),
              ),
            );
        }
        return true;
      });

      if (!requeued) {
        continue;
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
      const updated = await db
        .update(clipRenderJobs)
        .set({
          status: "failed",
          finishedAt: now,
          stageText: "failed_stale_timeout",
          errorText: msg,
        })
        .where(
          and(
            eq(clipRenderJobs.id, job.id),
            eq(clipRenderJobs.status, "running"),
            sql`COALESCE(${clipRenderJobs.workerHeartbeatAt}, ${clipRenderJobs.startedAt}, ${clipRenderJobs.createdAt}) < ${cutoff}`,
          ),
        )
        .returning({ id: clipRenderJobs.id });

      if (updated.length === 0) {
        continue;
      }

      if (job.jobKind === "public_preview") {
        await db
          .update(clips)
          .set({
            previewStatus: "failed",
            lastError: msg,
            updatedAt: now,
          })
          .where(
            and(eq(clips.id, job.clipId), eq(clips.previewStatus, "rendering")),
          );
      } else if (job.exportId !== null) {
        await db
          .update(clipExports)
          .set({
            status: "failed",
            errorText: msg,
          })
          .where(
            and(
              eq(clipExports.id, job.exportId),
              eq(clipExports.status, "rendering"),
            ),
          );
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
 * Recovers `cup_vods` stuck in `rendering` whose heartbeat is older than
 * `staleTimeoutMs` (default 10 minutes): requeues if `attempts < maxAttempts`
 * (default `2`), otherwise marks `failed`.
 */
export async function recoverStaleCupVodJobs(
  db: Database,
  options: RecoverStaleJobsOptions = {},
): Promise<RecoverStaleJobsResult> {
  const logger = options.logger ?? defaultLogger;
  const staleTimeoutMs =
    options.staleTimeoutMs ?? DEFAULT_CUP_VOD_STALE_JOB_TIMEOUT_MS;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_CUP_VOD_ATTEMPTS;
  const now = (options.now ?? (() => new Date()))();
  const cutoff = new Date(now.getTime() - staleTimeoutMs);

  const staleJobs = await db
    .select({
      id: cupVods.id,
      attempts: cupVods.attempts,
    })
    .from(cupVods)
    .where(
      and(
        eq(cupVods.status, "rendering"),
        sql`COALESCE(${cupVods.workerHeartbeatAt}, ${cupVods.startedAt}, ${cupVods.createdAt}) < ${cutoff}`,
      ),
    );

  let requeuedCount = 0;
  let failedCount = 0;

  for (const job of staleJobs) {
    if (job.attempts < maxAttempts) {
      const msg = "Worker heartbeat timed out; requeued automatically.";
      const updated = await db
        .update(cupVods)
        .set({
          status: "queued",
          workerHeartbeatAt: null,
          startedAt: null,
          progressPct: 0,
          stageText: "requeued_after_stale_heartbeat",
          errorText: msg,
        })
        .where(
          and(
            eq(cupVods.id, job.id),
            eq(cupVods.status, "rendering"),
            sql`COALESCE(${cupVods.workerHeartbeatAt}, ${cupVods.startedAt}, ${cupVods.createdAt}) < ${cutoff}`,
          ),
        )
        .returning({ id: cupVods.id });

      if (updated.length === 0) {
        continue;
      }

      requeuedCount += 1;
      logger.warn("cup_vod_job_requeued_stale", {
        vodId: job.id,
        attempts: job.attempts,
      });
    } else {
      const msg = "VOD render job timed out after maximum retry attempts.";
      const updated = await db
        .update(cupVods)
        .set({
          status: "failed",
          completedAt: now,
          stageText: "failed_stale_timeout",
          errorText: msg,
        })
        .where(
          and(
            eq(cupVods.id, job.id),
            eq(cupVods.status, "rendering"),
            sql`COALESCE(${cupVods.workerHeartbeatAt}, ${cupVods.startedAt}, ${cupVods.createdAt}) < ${cutoff}`,
          ),
        )
        .returning({ id: cupVods.id });

      if (updated.length === 0) {
        continue;
      }

      failedCount += 1;
      logger.error("cup_vod_job_failed_stale", {
        vodId: job.id,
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
  const logger = options.logger ?? defaultLogger;
  const nowDate = (options.now ?? (() => new Date()))();

  let exportsResult: ExpireExportsResult = {
    expiredCount: 0,
    deletedBytes: 0,
    errors: 0,
  };
  try {
    exportsResult = await expireOldClipExports(db, {
      r2Uploader: options.r2Uploader,
      now: options.now,
      logger,
    });
  } catch (err: unknown) {
    exportsResult.errors += 1;
    logger.error("clip_export_expiry_cycle_error", {
      error: serializeError(err),
    });
  }

  let cupVodsResult: ExpireExportsResult = {
    expiredCount: 0,
    deletedBytes: 0,
    errors: 0,
  };
  try {
    cupVodsResult = await expireOldCupVods(db, {
      r2Uploader: options.r2Uploader,
      now: options.now,
      logger,
    });
  } catch (err: unknown) {
    cupVodsResult.errors += 1;
    logger.error("cup_vod_expiry_cycle_error", {
      error: serializeError(err),
    });
  }

  let orphans: SweepOrphansResult = {
    deletedCount: 0,
    deletedBytes: 0,
    deletedKeys: [],
    errors: 0,
  };
  let budget: PruneR2BudgetResult = {
    skipped: !options.r2Uploader.enabled,
    totalBytesBefore: 0,
    totalBytesAfter: 0,
    objectCount: 0,
    breakdownBytes: {},
    prunedCount: 0,
    reclaimedBytes: 0,
    errors: 0,
  };

  if (options.r2Uploader.enabled) {
    try {
      const allObjects = await options.r2Uploader.listObjects("");

      try {
        orphans = await sweepOrphanClipObjects(db, {
          r2Uploader: options.r2Uploader,
          prelistedObjects: allObjects,
          now: options.now,
          logger,
        });
      } catch (err: unknown) {
        orphans.errors += 1;
        logger.error("clip_orphan_sweep_failed", {
          error: serializeError(err),
        });
      }

      const deletedOrphanKeys = new Set(orphans.deletedKeys ?? []);
      const remainingObjects =
        deletedOrphanKeys.size > 0
          ? allObjects.filter((obj) => !deletedOrphanKeys.has(obj.key))
          : allObjects;

      budget = await prunePublicClipsForR2Budget(db, {
        r2Uploader: options.r2Uploader,
        prelistedObjects: remainingObjects,
        softLimitBytes: options.softLimitBytes,
        targetBytes: options.targetBytes,
        now: options.now,
        logger,
      });

      if (!budget.skipped) {
        try {
          await db.insert(r2UsageSnapshots).values({
            measuredAt: nowDate,
            totalBytes: budget.totalBytesAfter,
            objectCount: budget.objectCount,
            breakdownJson: budget.breakdownBytes,
          });
          await db
            .delete(r2UsageSnapshots)
            .where(
              lte(
                r2UsageSnapshots.measuredAt,
                new Date(nowDate.getTime() - R2_USAGE_SNAPSHOT_RETENTION_MS),
              ),
            );
        } catch (err: unknown) {
          logger.error("r2_usage_snapshot_error", {
            error: serializeError(err),
          });
        }
      }
    } catch (err: unknown) {
      budget.skipped = true;
      budget.errors += 1;
      logger.error("clip_r2_budget_cycle_error", {
        error: serializeError(err),
      });
    }
  }

  let staleJobs: RecoverStaleJobsResult = {
    requeuedCount: 0,
    failedCount: 0,
  };
  try {
    staleJobs = await recoverStaleRenderJobs(db, {
      staleTimeoutMs: options.staleTimeoutMs,
      maxAttempts: options.maxAttempts,
      now: options.now,
      logger,
    });
  } catch (err: unknown) {
    logger.error("clip_stale_job_recovery_error", {
      error: serializeError(err),
    });
  }

  let staleCupVods: RecoverStaleJobsResult = {
    requeuedCount: 0,
    failedCount: 0,
  };
  try {
    staleCupVods = await recoverStaleCupVodJobs(db, {
      staleTimeoutMs: options.cupVodStaleTimeoutMs,
      maxAttempts: options.maxAttempts,
      now: options.now,
      logger,
    });
  } catch (err: unknown) {
    logger.error("cup_vod_stale_job_recovery_error", {
      error: serializeError(err),
    });
  }

  return {
    exports: exportsResult,
    cupVods: cupVodsResult,
    budget,
    orphans,
    staleJobs,
    staleCupVods,
  };
}
