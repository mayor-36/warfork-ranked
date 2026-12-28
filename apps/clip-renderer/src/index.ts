import { existsSync } from "node:fs";
import { readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createDb } from "@warfork-ranked/db";
import {
  isMainModule,
  loadWorkspaceEnv,
  parseClipRendererEnv,
} from "./env.js";
import { createJsonLogger, serializeError } from "./logger.js";
import {
  claimNextWorkItem,
  completeCupVodJob,
  computeCupVodWatchdogTimeoutMs,
  CUP_VOD_HEARTBEAT_INTERVAL_MS,
  failCupVodJob,
  touchCupVodHeartbeat,
} from "./cupVodQueue.js";
import { executeCupVodJob } from "./cupVodRenderer.js";
import {
  completeRenderJob,
  failRenderJob,
  touchJobHeartbeat,
} from "./queue.js";
import { createClipR2Client } from "./r2.js";
import { executeRenderJob } from "./renderer.js";

const CLIP_HEALTH_FILE_PATH = "/tmp/clip-renderer-healthy";
const SCRATCH_STALE_AGE_MS = 10 * 60 * 1000;

async function touchClipHealthFile(): Promise<void> {
  await writeFile(CLIP_HEALTH_FILE_PATH, `${Date.now()}\n`, "utf8").catch(
    () => {},
  );
}

async function sweepOrphanedScratch(
  clipScratchDir: string,
  clipAssetsDir: string,
  logger: ReturnType<typeof createJsonLogger>,
): Promise<void> {
  const staleCutoffMs = Date.now() - SCRATCH_STALE_AGE_MS;
  if (existsSync(clipScratchDir)) {
    try {
      const entries = await readdir(clipScratchDir, { withFileTypes: true });
      for (const entry of entries) {
        if (
          entry.name.startsWith("job_") ||
          entry.name.startsWith("cup_vod_") ||
          entry.name.startsWith("doctor_live_")
        ) {
          const fullPath = join(clipScratchDir, entry.name);
          const info = await stat(fullPath).catch(() => null);
          if (info && info.mtimeMs >= staleCutoffMs) {
            continue;
          }
          await rm(fullPath, {
            recursive: true,
            force: true,
          }).catch(() => {});
          logger.info("clip_startup_scratch_swept", { entry: entry.name });
        }
      }
    } catch {
      // ignore startup sweep error
    }
  }
  for (const dir of [clipAssetsDir, join(clipAssetsDir, "huds")]) {
    if (!existsSync(dir)) continue;
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.includes(".tmp_")) {
          await rm(join(dir, entry.name), { force: true }).catch(() => {});
        }
      }
    } catch {
      // ignore
    }
  }
}

export async function startClipRendererDaemon(): Promise<void> {
  loadWorkspaceEnv();
  const env = parseClipRendererEnv();
  const logger = createJsonLogger({ service: "warfork-clip-renderer" });
  const { db, close } = createDb(env.databaseUrl);
  const r2Client = createClipR2Client(env, { logger });

  await sweepOrphanedScratch(env.clipScratchDir, env.clipAssetsDir, logger);

  logger.info("clip_renderer_starting", {
    warforkClientDir: env.warforkClientDir,
    clipAssetsDir: env.clipAssetsDir,
    clipScratchDir: env.clipScratchDir,
    pollIntervalMs: env.clipPollIntervalMs,
    heartbeatIntervalMs: env.clipHeartbeatIntervalMs,
    r2Enabled: r2Client.enabled,
  });

  let shuttingDown = false;
  let cancelSleep: (() => void) | null = null;
  const interruptibleDelay = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (shuttingDown) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        cancelSleep = null;
        resolve();
      }, ms);
      cancelSleep = () => {
        clearTimeout(timer);
        cancelSleep = null;
        resolve();
      };
    });

  const onSignal = (signal: string): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info("clip_renderer_shutdown_requested", { signal });
    cancelSleep?.();
  };
  process.once("SIGINT", () => onSignal("SIGINT"));
  process.once("SIGTERM", () => onSignal("SIGTERM"));

  try {
    await touchClipHealthFile();
    while (!shuttingDown) {
      try {
        await touchClipHealthFile();
        const work = await claimNextWorkItem(db);
        if (!work) {
          await interruptibleDelay(env.clipPollIntervalMs);
          continue;
        }

        if (work.kind === "clip") {
          const { job } = work;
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

          let heartbeatInFlight = false;
          const heartbeatTimer = setInterval(() => {
            if (heartbeatInFlight) return;
            heartbeatInFlight = true;
            void touchClipHealthFile();
            void touchJobHeartbeat(db, job.id, new Date(), job.attempts)
              .then((stillOwned) => {
                if (!stillOwned) {
                  logger.warn("clip_render_heartbeat_ownership_lost", {
                    jobId: job.id,
                    attempts: job.attempts,
                  });
                }
              })
              .catch((err) => {
                logger.warn("clip_render_heartbeat_failed", {
                  jobId: job.id,
                  error: serializeError(err),
                });
              })
              .finally(() => {
                heartbeatInFlight = false;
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
            const completed = await completeRenderJob(db, job, artifacts);
            if (!completed) {
              logger.warn("clip_render_complete_rejected_ownership_lost", {
                jobId: job.id,
                attempts: job.attempts,
                videoR2Key: artifacts.videoR2Key,
              });
              await r2Client.deleteObject?.(artifacts.videoR2Key).catch(() => {});
              if (artifacts.thumbnailR2Key) {
                await r2Client
                  .deleteObject?.(artifacts.thumbnailR2Key)
                  .catch(() => {});
              }
            } else {
              logger.info("clip_render_job_completed", {
                jobId: job.id,
                clipId: job.clipId,
                exportId: job.exportId,
                videoR2Key: artifacts.videoR2Key,
                videoSizeBytes: artifacts.videoSizeBytes,
              });
            }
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
          continue;
        }

        const { vod } = work;
        const watchdogMs = computeCupVodWatchdogTimeoutMs(
          vod.sourceMatchIds.length,
        );
        const deadlineMs = Date.now() + watchdogMs;

        logger.info("cup_vod_job_claimed", {
          vodId: vod.id,
          competitionId: vod.competitionId,
          cupMatchId: vod.cupMatchId,
          povMode: vod.povMode,
          tier: vod.tier,
          codec: vod.codec,
          sourceMatchCount: vod.sourceMatchIds.length,
          includeTitleCards: vod.includeTitleCards,
          watchdogMs,
          attempts: vod.attempts,
        });

        let vodHeartbeatInFlight = false;
        const heartbeatTimer = setInterval(() => {
          if (vodHeartbeatInFlight) return;
          vodHeartbeatInFlight = true;
          void touchClipHealthFile();
          void touchCupVodHeartbeat(db, vod.id, new Date(), vod.attempts)
            .then((stillOwned) => {
              if (!stillOwned) {
                logger.warn("cup_vod_heartbeat_ownership_lost", {
                  vodId: vod.id,
                  attempts: vod.attempts,
                });
              }
            })
            .catch((err) => {
              logger.warn("cup_vod_heartbeat_failed", {
                vodId: vod.id,
                error: serializeError(err),
              });
            })
            .finally(() => {
              vodHeartbeatInFlight = false;
            });
        }, CUP_VOD_HEARTBEAT_INTERVAL_MS);
        heartbeatTimer.unref?.();

        try {
          const artifacts = await executeCupVodJob(vod, {
            db,
            r2Client,
            env,
            deadlineMs,
            logger,
          });
          const completed = await completeCupVodJob(
            db,
            vod.id,
            artifacts,
            new Date(),
            vod.attempts,
          );
          if (!completed) {
            logger.warn("cup_vod_complete_rejected_ownership_lost", {
              vodId: vod.id,
              attempts: vod.attempts,
              r2Key: artifacts.r2Key,
            });
            await r2Client.deleteObject?.(artifacts.r2Key).catch(() => {});
          } else {
            logger.info("cup_vod_job_completed", {
              vodId: vod.id,
              competitionId: vod.competitionId,
              cupMatchId: vod.cupMatchId,
              r2Key: artifacts.r2Key,
              fileSizeBytes: artifacts.fileSizeBytes,
              durationSec: artifacts.durationSec,
              chapterCount: artifacts.chapters.length,
            });
          }
        } catch (err: unknown) {
          const serialized = serializeError(err);
          logger.error("cup_vod_job_failed", {
            vodId: vod.id,
            competitionId: vod.competitionId,
            cupMatchId: vod.cupMatchId,
            error: serialized,
          });
          await failCupVodJob(
            db,
            vod.id,
            serialized.message,
            new Date(),
            vod.attempts,
          );
        } finally {
          clearInterval(heartbeatTimer);
        }
      } catch (loopErr: unknown) {
        logger.error("clip_renderer_poll_error", {
          error: serializeError(loopErr),
        });
        await interruptibleDelay(env.clipPollIntervalMs);
      }
    }
  } finally {
    await unlink(CLIP_HEALTH_FILE_PATH).catch(() => {});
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
