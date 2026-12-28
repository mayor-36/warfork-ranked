import { and, eq, sql } from "drizzle-orm";
import {
  DEFAULT_CLIP_RENDER_PRESET_CFG,
  type ClipCodec,
  type ClipRenderJobKind,
  type ClipRenderTier,
} from "@warfork-ranked/shared";
import {
  clipExports,
  clipRenderJobs,
  clipRenderPresets,
  clips,
  matches,
  type Database,
} from "@warfork-ranked/db";

export const EXPORT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface ClaimedRenderJob {
  id: number;
  jobKind: ClipRenderJobKind;
  clipId: number;
  exportId: number | null;
  presetId: number | null;
  tier: ClipRenderTier;
  codec: ClipCodec;
  targetMaxBytes: number | null;
  startSec: number;
  endSec: number;
  priority: number;
  attempts: number;
  clip: {
    id: number;
    matchId: number;
    povSteamId: string;
    povNameClean: string;
    mapName: string;
    takeNumber: number;
    markerSec: number;
    capturedKills: Array<{ demoSec: number }>;
  };
  match: {
    id: number;
    demoR2Key: string | null;
    demoFilename: string | null;
  };
  presetCfg: string;
}

export interface CompletedRenderArtifacts {
  videoR2Key: string;
  videoSizeBytes: number;
  thumbnailR2Key?: string | null;
  takeNumber?: number;
}

export function computeExportExpiresAt(completedAt: Date): Date {
  return new Date(completedAt.getTime() + EXPORT_TTL_MS);
}

/**
 * Claims strictly ONE queued render job in priority order
 * (`priority DESC, created_at ASC`) using `FOR UPDATE SKIP LOCKED`,
 * increments `attempts`, marks it `running` with initial heartbeat/stage,
 * marks its parent clip/export `rendering`, and hydrates match & preset data.
 */
export async function claimNextRenderJob(
  db: Database,
  now: Date = new Date(),
): Promise<ClaimedRenderJob | null> {
  const claimedId = await db.transaction(async (tx) => {
    const res = await tx.execute(sql`
      SELECT id
      FROM clip_render_jobs
      WHERE status = 'queued'
      ORDER BY priority DESC, created_at ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    `);

    const rows = Array.isArray(res)
      ? res
      : ((res as { rows?: Array<{ id?: number }> }).rows ?? []);
    const first = rows[0] as { id?: number } | undefined;
    if (!first || typeof first.id !== "number") {
      return null;
    }

    const jobRows = await tx
      .update(clipRenderJobs)
      .set({
        status: "running",
        attempts: sql`${clipRenderJobs.attempts} + 1`,
        startedAt: now,
        workerHeartbeatAt: now,
        progressPct: 5,
        stageText: "preparing_assets",
        errorText: null,
      })
      .where(eq(clipRenderJobs.id, first.id))
      .returning();

    const job = jobRows[0];
    if (!job) {
      return null;
    }

    if (job.jobKind === "public_preview") {
      await tx
        .update(clips)
        .set({ previewStatus: "rendering", lastError: null, updatedAt: now })
        .where(eq(clips.id, job.clipId));
    } else if (job.exportId !== null) {
      await tx
        .update(clipExports)
        .set({ status: "rendering", errorText: null })
        .where(eq(clipExports.id, job.exportId));
    }

    return job;
  });

  if (!claimedId) {
    return null;
  }

  try {
    const clipRows = await db
      .select({
        id: clips.id,
        matchId: clips.matchId,
        povSteamId: clips.povSteamId,
        povNameClean: clips.povNameClean,
        mapName: clips.mapName,
        takeNumber: clips.takeNumber,
        markerSec: clips.markerSec,
        capturedKillsJson: clips.capturedKillsJson,
      })
      .from(clips)
      .where(eq(clips.id, claimedId.clipId))
      .limit(1);

    const clip = clipRows[0];
    if (!clip) {
      throw new Error(
        `Claimed render job #${claimedId.id} references missing clip #${claimedId.clipId}.`,
      );
    }

    const matchRows = await db
      .select({
        id: matches.id,
        demoR2Key: matches.demoR2Key,
        demoFilename: matches.demoFilename,
      })
      .from(matches)
      .where(eq(matches.id, clip.matchId))
      .limit(1);

    const match = matchRows[0];
    if (!match) {
      throw new Error(
        `Clip #${clip.id} references missing match #${clip.matchId}.`,
      );
    }

    let presetCfg = DEFAULT_CLIP_RENDER_PRESET_CFG;
    if (claimedId.presetId !== null) {
      const presetRows = await db
        .select({ cfgContent: clipRenderPresets.cfgContent })
        .from(clipRenderPresets)
        .where(eq(clipRenderPresets.id, claimedId.presetId))
        .limit(1);
      if (presetRows[0]?.cfgContent) {
        presetCfg = presetRows[0].cfgContent;
      }
    }

    return {
      id: claimedId.id,
      jobKind: claimedId.jobKind as ClipRenderJobKind,
      clipId: claimedId.clipId,
      exportId: claimedId.exportId,
      presetId: claimedId.presetId,
      tier: claimedId.tier as ClipRenderTier,
      codec: claimedId.codec as ClipCodec,
      targetMaxBytes: claimedId.targetMaxBytes,
      startSec: claimedId.startSec,
      endSec: claimedId.endSec,
      priority: claimedId.priority,
      attempts: claimedId.attempts,
      clip: {
        id: clip.id,
        matchId: clip.matchId,
        povSteamId: clip.povSteamId,
        povNameClean: clip.povNameClean,
        mapName: clip.mapName,
        takeNumber: clip.takeNumber,
        markerSec: clip.markerSec,
        capturedKills: Array.isArray(clip.capturedKillsJson)
          ? clip.capturedKillsJson
          : [],
      },
      match,
      presetCfg,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    await failRenderJob(
      db,
      {
        id: claimedId.id,
        jobKind: claimedId.jobKind as ClipRenderJobKind,
        clipId: claimedId.clipId,
        exportId: claimedId.exportId,
      },
      msg,
      now,
    ).catch(() => {});
    throw err;
  }
}

export async function updateJobProgress(
  db: Database,
  jobId: number,
  progressPct: number,
  stageText: string,
  now: Date = new Date(),
): Promise<void> {
  const clamped = Math.max(0, Math.min(100, Math.round(progressPct)));
  await db
    .update(clipRenderJobs)
    .set({
      progressPct: clamped,
      stageText,
      workerHeartbeatAt: now,
    })
    .where(and(eq(clipRenderJobs.id, jobId), eq(clipRenderJobs.status, "running")));
}

export async function touchJobHeartbeat(
  db: Database,
  jobId: number,
  now: Date = new Date(),
  expectedAttempts?: number,
): Promise<boolean> {
  const whereClause =
    expectedAttempts !== undefined
      ? and(
          eq(clipRenderJobs.id, jobId),
          eq(clipRenderJobs.status, "running"),
          eq(clipRenderJobs.attempts, expectedAttempts),
        )
      : and(eq(clipRenderJobs.id, jobId), eq(clipRenderJobs.status, "running"));

  const updated = await db
    .update(clipRenderJobs)
    .set({ workerHeartbeatAt: now })
    .where(whereClause)
    .returning({ id: clipRenderJobs.id });
  return updated.length > 0;
}

export async function completeRenderJob(
  db: Database,
  job: Pick<ClaimedRenderJob, "id" | "jobKind" | "clipId" | "exportId"> & {
    attempts?: number;
  },
  artifacts: CompletedRenderArtifacts,
  now: Date = new Date(),
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const whereClause =
      job.attempts !== undefined
        ? and(
            eq(clipRenderJobs.id, job.id),
            eq(clipRenderJobs.status, "running"),
            eq(clipRenderJobs.attempts, job.attempts),
          )
        : and(
            eq(clipRenderJobs.id, job.id),
            eq(clipRenderJobs.status, "running"),
          );

    const updated = await tx
      .update(clipRenderJobs)
      .set({
        status: "completed",
        progressPct: 100,
        stageText: "completed",
        errorText: null,
        workerHeartbeatAt: now,
        finishedAt: now,
      })
      .where(whereClause)
      .returning({ id: clipRenderJobs.id });

    if (updated.length === 0) {
      return false;
    }

    if (job.jobKind === "public_preview") {
      await tx
        .update(clips)
        .set({
          previewStatus: "ready",
          previewR2Key: artifacts.videoR2Key,
          previewSizeBytes: artifacts.videoSizeBytes,
          ...(artifacts.thumbnailR2Key !== undefined
            ? { thumbnailR2Key: artifacts.thumbnailR2Key }
            : {}),
          ...(artifacts.takeNumber !== undefined
            ? { takeNumber: artifacts.takeNumber }
            : {}),
          lastError: null,
          updatedAt: now,
        })
        .where(eq(clips.id, job.clipId));
    } else if (job.exportId !== null) {
      await tx
        .update(clipExports)
        .set({
          status: "ready",
          r2Key: artifacts.videoR2Key,
          fileSizeBytes: artifacts.videoSizeBytes,
          errorText: null,
          completedAt: now,
          expiresAt: computeExportExpiresAt(now),
        })
        .where(eq(clipExports.id, job.exportId));
    }
    return true;
  });
}

export async function failRenderJob(
  db: Database,
  job: Pick<ClaimedRenderJob, "id" | "jobKind" | "clipId" | "exportId"> & {
    attempts?: number;
  },
  errorMessage: string,
  now: Date = new Date(),
): Promise<boolean> {
  const truncated = errorMessage.slice(0, 2000);
  return db.transaction(async (tx) => {
    const whereClause =
      job.attempts !== undefined
        ? and(
            eq(clipRenderJobs.id, job.id),
            eq(clipRenderJobs.status, "running"),
            eq(clipRenderJobs.attempts, job.attempts),
          )
        : and(
            eq(clipRenderJobs.id, job.id),
            eq(clipRenderJobs.status, "running"),
          );

    const updated = await tx
      .update(clipRenderJobs)
      .set({
        status: "failed",
        stageText: "failed",
        errorText: truncated,
        workerHeartbeatAt: now,
        finishedAt: now,
      })
      .where(whereClause)
      .returning({ id: clipRenderJobs.id });

    if (updated.length === 0) {
      return false;
    }

    if (job.jobKind === "public_preview") {
      await tx
        .update(clips)
        .set({
          previewStatus: "failed",
          lastError: truncated,
          updatedAt: now,
        })
        .where(
          and(eq(clips.id, job.clipId), eq(clips.previewStatus, "rendering")),
        );
    } else if (job.exportId !== null) {
      await tx
        .update(clipExports)
        .set({
          status: "failed",
          errorText: truncated,
        })
        .where(
          and(
            eq(clipExports.id, job.exportId),
            eq(clipExports.status, "rendering"),
          ),
        );
    }
    return true;
  });
}
