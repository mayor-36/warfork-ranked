import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  parseDemoEvents,
  type ClipExportTier,
} from "@warfork-ranked/shared";
import { eq } from "drizzle-orm";
import { matches, type Database } from "@warfork-ranked/db";
import { syncPersistentAssetsFromDb } from "./assets.js";
import { encodeCapturedClip, RENDER_TIER_SPECS } from "./encoder.js";
import type { ClipRendererEnv } from "./env.js";
import { defaultLogger, type Logger } from "./logger.js";
import {
  buildClipExportR2Key,
  buildClipThumbnailR2Key,
  buildPublicClipR2Key,
  type ClipR2Client,
} from "./r2.js";
import {
  updateJobProgress,
  type ClaimedRenderJob,
  type CompletedRenderArtifacts,
} from "./queue.js";
import { captureHeadlessClip } from "./warforkHeadless.js";

export interface RenderJobDeps {
  db: Database;
  r2Client: ClipR2Client;
  env: ClipRendererEnv;
  logger?: Logger;
}

/**
 * Executes a single claimed `clip_render_jobs` record end-to-end:
 * 1. Syncs persistent custom maps & HUD assets (downloads once permanently).
 * 2. Downloads `.wfdz22` demo into per-job scratch directory.
 * 3. Runs headless Warfork capture (`demoavi` + guaranteed audio).
 * 4. Encodes MP4 (`720p60 <= 19 MB` H.264 + WebP thumbnail, or HEVC `hvc1`).
 * 5. Uploads output(s) to Cloudflare R2.
 * 6. Always removes per-job scratch directory in `finally`.
 */
export async function executeRenderJob(
  job: ClaimedRenderJob,
  deps: RenderJobDeps,
): Promise<CompletedRenderArtifacts> {
  const logger = deps.logger ?? defaultLogger;
  const spec = RENDER_TIER_SPECS[job.tier];
  const deadlineMs = Date.now() + spec.timeoutMs;
  const jobScratchDir = join(
    deps.env.clipScratchDir,
    `job_${job.id}_${Date.now()}`,
  );

  await mkdir(jobScratchDir, { recursive: true });

  const safeUpdateProgress = async (pct: number, stage: string): Promise<void> => {
    try {
      await updateJobProgress(deps.db, job.id, pct, stage);
    } catch (err: unknown) {
      logger.warn("clip_render_progress_update_failed", {
        jobId: job.id,
        pct,
        stage,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  try {
    if (!job.match.demoR2Key) {
      throw new Error(
        `Match #${job.match.id} has no demoR2Key; cannot render clip #${job.clip.id}.`,
      );
    }

    await safeUpdateProgress(10, "preparing_assets");

    await syncPersistentAssetsFromDb(deps.db, deps.r2Client, {
      clientBasewfDir: join(deps.env.warforkClientDir, "basewf"),
      assetsBasewfDir: deps.env.clipAssetsDir,
      logger,
    });

    const freshKeyRows = await deps.db
      .select({ demoR2Key: matches.demoR2Key })
      .from(matches)
      .where(eq(matches.id, job.match.id))
      .limit(1)
      .catch(() => []);
    let activeDemoKey = freshKeyRows[0]?.demoR2Key ?? job.match.demoR2Key;
    let demoBytes: Buffer;
    try {
      demoBytes = await deps.r2Client.downloadObject(activeDemoKey);
    } catch (dlErr: unknown) {
      const e = dlErr as {
        name?: string;
        Code?: string;
        code?: string;
        $metadata?: { httpStatusCode?: number };
      };
      const isNotFound =
        e?.name === "NoSuchKey" ||
        e?.Code === "NoSuchKey" ||
        e?.code === "NoSuchKey" ||
        e?.$metadata?.httpStatusCode === 404;
      if (!isNotFound) throw dlErr;
      const retryRows = await deps.db
        .select({ demoR2Key: matches.demoR2Key })
        .from(matches)
        .where(eq(matches.id, job.match.id))
        .limit(1)
        .catch(() => []);
      const retryKey = retryRows[0]?.demoR2Key;
      if (!retryKey || retryKey === activeDemoKey) throw dlErr;
      activeDemoKey = retryKey;
      demoBytes = await deps.r2Client.downloadObject(activeDemoKey);
    }
    const localDemoPath = join(jobScratchDir, "source.wfdz22");
    await writeFile(localDemoPath, demoBytes);

    let povStepOffset = 0;
    try {
      const parsed = parseDemoEvents(demoBytes);
      // Filter to active combatants (players involved in kills/deaths/suicides)
      // so spectators in lower entity slots do not shift multipov weapnext offset.
      const combatEnts = new Set<number>();
      for (const ev of parsed.events) {
        if (ev.type !== "award") {
          if (ev.victimEnt > 0) combatEnts.add(ev.victimEnt);
          if (ev.attackerEnt > 0) combatEnts.add(ev.attackerEnt);
        }
      }
      const allPlayers = Object.values(parsed.players).sort(
        (a, b) => a.entNum - b.entNum,
      );
      const activePlayers =
        combatEnts.size >= 2
          ? allPlayers.filter((p) => combatEnts.has(p.entNum))
          : allPlayers;
      const idx = activePlayers.findIndex(
        (p) =>
          (p.steamId && p.steamId === job.clip.povSteamId) ||
          p.cleanName.toLowerCase() === job.clip.povNameClean.toLowerCase(),
      );
      if (idx >= 0) {
        povStepOffset = idx;
      }
    } catch (err: unknown) {
      logger.warn("clip_render_pov_offset_parse_failed", {
        jobId: job.id,
        clipId: job.clip.id,
        error: err instanceof Error ? err.message : String(err),
      });
      povStepOffset = 0;
    }

    const capture = await captureHeadlessClip({
      demoFilePath: localDemoPath,
      povCleanName: job.clip.povNameClean,
      povStepOffset,
      startSec: job.startSec,
      endSec: job.endSec,
      tier: job.tier,
      presetCfg: job.presetCfg,
      warforkClientDir: deps.env.warforkClientDir,
      clipAssetsDir: deps.env.clipAssetsDir,
      scratchDir: jobScratchDir,
      xvfbDisplay: deps.env.xvfbDisplay,
      ffmpegPath: deps.env.ffmpegPath,
      deadlineMs,
      logger,
      onProgress: safeUpdateProgress,
    });

    await safeUpdateProgress(75, "encoding");

    const isPublicPreview = job.jobKind === "public_preview";
    const outputVideoPath = join(jobScratchDir, "output.mp4");
    const outputThumbnailPath = isPublicPreview
      ? join(jobScratchDir, "poster.webp")
      : null;

    // Pick anchor kill timestamp relative to clip start only if it falls inside [startSec, endSec]
    const lastKill =
      job.clip.capturedKills[job.clip.capturedKills.length - 1];
    const hasInWindowKill =
      lastKill !== undefined &&
      lastKill.demoSec >= job.startSec &&
      lastKill.demoSec <= job.endSec;
    const thumbnailSeekSec = hasInWindowKill
      ? Math.max(0, lastKill.demoSec - job.startSec)
      : Math.max(0, (job.endSec - job.startSec) / 2);

    const encoded = await encodeCapturedClip({
      videoInputPattern: capture.videoInputPattern,
      inputFps: capture.captureFps,
      startNumber: capture.firstFrameNumber,
      audioPath: capture.audioPath,
      tier: job.tier,
      codec: job.codec,
      targetMaxBytes: job.targetMaxBytes,
      actualLeadInSec: capture.actualLeadInSec,
      audioLeadInSec: capture.audioLeadInSec,
      clipDurationSec: capture.clipDurationSec,
      outputVideoPath,
      outputThumbnailPath,
      thumbnailSeekSec,
      scratchDir: jobScratchDir,
      ffmpegPath: deps.env.ffmpegPath,
      ffprobePath: deps.env.ffprobePath,
      deadlineMs,
      logger,
    });

    await safeUpdateProgress(90, "uploading_r2");

    const now = new Date();
    if (isPublicPreview) {
      const nextTake = job.clip.takeNumber + 1;
      const videoKey = buildPublicClipR2Key(job.clip.id, nextTake, now);
      const uploadedVideo = await deps.r2Client.uploadFile(
        videoKey,
        encoded.outputVideoPath,
        {
          contentType: "video/mp4",
          cacheControl: "public, max-age=31536000, immutable",
        },
      );

      let thumbnailR2Key: string | null = null;
      if (encoded.outputThumbnailPath) {
        const thumbKey = buildClipThumbnailR2Key(job.clip.id, nextTake, now);
        const uploadedThumb = await deps.r2Client.uploadFile(
          thumbKey,
          encoded.outputThumbnailPath,
          {
            contentType: "image/webp",
            cacheControl: "public, max-age=31536000, immutable",
          },
        );
        thumbnailR2Key = uploadedThumb.key;
      }

      logger.info("clip_public_preview_rendered", {
        jobId: job.id,
        clipId: job.clip.id,
        takeNumber: nextTake,
        videoKey: uploadedVideo.key,
        videoSizeBytes: uploadedVideo.sizeBytes,
        thumbnailR2Key,
        audioStrategy: capture.audioStrategy,
      });

      return {
        videoR2Key: uploadedVideo.key,
        videoSizeBytes: uploadedVideo.sizeBytes,
        thumbnailR2Key,
        takeNumber: nextTake,
      };
    }

    if (job.exportId === null) {
      throw new Error(
        `High-quality export job #${job.id} is missing exportId.`,
      );
    }

    const exportKey = buildClipExportR2Key(
      job.exportId,
      job.tier as ClipExportTier,
      now,
    );
    const uploadedExport = await deps.r2Client.uploadFile(
      exportKey,
      encoded.outputVideoPath,
      {
        contentType: "video/mp4",
        contentDisposition: `attachment; filename="warfork_clip_${job.clip.id}_${job.tier}.mp4"`,
        cacheControl: "private, max-age=86400",
      },
    );

    logger.info("clip_export_rendered", {
      jobId: job.id,
      clipId: job.clip.id,
      exportId: job.exportId,
      tier: job.tier,
      exportKey: uploadedExport.key,
      videoSizeBytes: uploadedExport.sizeBytes,
      audioStrategy: capture.audioStrategy,
    });

    return {
      videoR2Key: uploadedExport.key,
      videoSizeBytes: uploadedExport.sizeBytes,
    };
  } finally {
    await rm(jobScratchDir, { recursive: true, force: true }).catch(() => {});
  }
}
