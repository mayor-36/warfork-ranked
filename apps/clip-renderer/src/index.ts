import { createDb } from "@warfork-ranked/db";
import {
  isMainModule,
  loadWorkspaceEnv,
  parseClipRendererEnv,
} from "./env.js";
import { createJsonLogger, serializeError } from "./logger.js";
import {
  claimNextRenderJob,
  completeRenderJob,
  failRenderJob,
  touchJobHeartbeat,
} from "./queue.js";
import { createClipR2Client } from "./r2.js";
import { executeRenderJob } from "./renderer.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function startClipRendererDaemon(): Promise<void> {
  loadWorkspaceEnv();
  const env = parseClipRendererEnv();
  const logger = createJsonLogger({ service: "warfork-clip-renderer" });
  const { db, close } = createDb(env.databaseUrl);
  const r2Client = createClipR2Client(env, { logger });

  logger.info("clip_renderer_starting", {
    warforkClientDir: env.warforkClientDir,
    clipAssetsDir: env.clipAssetsDir,
    clipScratchDir: env.clipScratchDir,
    pollIntervalMs: env.clipPollIntervalMs,
    heartbeatIntervalMs: env.clipHeartbeatIntervalMs,
    r2Enabled: r2Client.enabled,
  });

  let shuttingDown = false;
  const onSignal = (signal: string): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info("clip_renderer_shutdown_requested", { signal });
  };
  process.once("SIGINT", () => onSignal("SIGINT"));
  process.once("SIGTERM", () => onSignal("SIGTERM"));

  try {
    while (!shuttingDown) {
      try {
        const job = await claimNextRenderJob(db);
        if (!job) {
          await delay(env.clipPollIntervalMs);
          continue;
        }

        logger.info("clip_render_job_claimed", {
          jobId: job.id,
          jobKind: job.jobKind,
          clipId: job.clipId,
          exportId: job.exportId,
          tier: job.tier,
          codec: job.codec,
          priority: job.priority,
          attempts: job.attempts,
        });

        const heartbeatTimer = setInterval(() => {
          void touchJobHeartbeat(db, job.id).catch((err) => {
            logger.warn("clip_render_heartbeat_failed", {
              jobId: job.id,
              error: serializeError(err),
            });
          });
        }, env.clipHeartbeatIntervalMs);
        heartbeatTimer.unref?.();

        try {
          const artifacts = await executeRenderJob(job, {
            db,
            r2Client,
            env,
            logger,
          });
          await completeRenderJob(db, job, artifacts);
          logger.info("clip_render_job_completed", {
            jobId: job.id,
            clipId: job.clipId,
            exportId: job.exportId,
            videoR2Key: artifacts.videoR2Key,
            videoSizeBytes: artifacts.videoSizeBytes,
          });
        } catch (err: unknown) {
          const serialized = serializeError(err);
          logger.error("clip_render_job_failed", {
            jobId: job.id,
            clipId: job.clipId,
            exportId: job.exportId,
            error: serialized,
          });
          await failRenderJob(db, job, serialized.message);
        } finally {
          clearInterval(heartbeatTimer);
        }
      } catch (loopErr: unknown) {
        logger.error("clip_renderer_poll_error", {
          error: serializeError(loopErr),
        });
        await delay(env.clipPollIntervalMs);
      }
    }
  } finally {
    await close();
    logger.info("clip_renderer_stopped");
  }
}

if (isMainModule(import.meta.url)) {
  startClipRendererDaemon().catch((err: unknown) => {
    const logger = createJsonLogger({ service: "warfork-clip-renderer" });
    logger.error("clip_renderer_fatal_error", { error: serializeError(err) });
    process.exit(1);
  });
}
