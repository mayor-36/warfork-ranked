import { and, eq, isNull } from "drizzle-orm";
import {
  createDb,
  servers,
  sweepExpiredDiscordLinkTokens,
} from "@warfork-ranked/db";
import { isMainModule, loadWorkspaceEnv, parseWorkerEnv } from "./env.js";
import {
  createInternalApiServer,
  startInternalApiServer,
  stopInternalApiServer,
} from "./http/server.js";
import { createJsonLogger, serializeError, type Logger } from "./logger.js";
import {
  hasSftpConfig,
  pollServerSftp,
  sftpAuthFromEnv,
} from "./sftp/poller.js";
import { createR2Uploader } from "./storage/r2.js";
import { pollActiveServersUdp } from "./udp/query.js";
import {
  processPendingAdminJobs,
  reapStaleAdminJobsAndUploads,
} from "./admin/jobRunner.js";
import { syncDemoKeysWithModeration } from "./cli/migrateDemoKeys.js";
import {
  ingestClipsForMatchById,
  sweepPendingMatchClips,
} from "./clips/clipIngestor.js";
import { runClipRetentionCycle } from "./clips/retention.js";

export interface WorkerCliArgs {
  dryRun: boolean;
}

export function parseWorkerArgs(argv: readonly string[]): WorkerCliArgs {
  let dryRun = false;

  for (const arg of argv) {
    if (arg === "--dry-run") {
      dryRun = true;
    }
  }

  return { dryRun };
}

interface NonOverlappingLoopHandle {
  stop: () => Promise<void>;
}

function startNonOverlappingLoop(
  name: string,
  intervalMs: number,
  task: () => Promise<void>,
  logger: Logger,
): NonOverlappingLoopHandle {
  let stopped = false;
  let inFlight: Promise<void> | null = null;

  const trigger = (): void => {
    if (stopped) {
      return;
    }
    if (inFlight !== null) {
      logger.warn("worker_loop_tick_skipped", {
        loop: name,
        reason: "previous_tick_still_running",
      });
      return;
    }

    inFlight = (async () => {
      try {
        await task();
      } catch (err: unknown) {
        logger.error("worker_loop_tick_failed", {
          loop: name,
          error: serializeError(err),
        });
      } finally {
        inFlight = null;
      }
    })();
  };

  const timer = setInterval(trigger, intervalMs);
  trigger();

  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      if (inFlight !== null) {
        await inFlight;
      }
    },
  };
}

export async function startWorkerDaemon(
  cliArgs: WorkerCliArgs = parseWorkerArgs(process.argv.slice(2)),
): Promise<void> {
  loadWorkspaceEnv();
  const env = parseWorkerEnv();
  const logger = createJsonLogger({ service: "warfork-ranked-worker" });
  const { db, close } = createDb(env.databaseUrl);

  const r2Uploader = createR2Uploader(env, { logger });
  const sftpAuth = sftpAuthFromEnv(env);

  logger.info("worker_starting", {
    dryRun: cliArgs.dryRun,
    udpPollIntervalMs: env.udpPollIntervalMs,
    sftpPollIntervalMs: env.sftpPollIntervalMs,
    sftpArchiveProcessed: env.sftpArchiveProcessed,
    r2Enabled: r2Uploader.enabled,
    internalApiEnabled: !cliArgs.dryRun && env.internalApiEnabled,
    internalApiPort: env.internalApiPort,
  });

  const internalApiServer =
    !cliArgs.dryRun && env.internalApiEnabled
      ? createInternalApiServer({
          db,
          logger,
          botInternalApiToken: env.botInternalApiToken,
          rconEncKey: env.adminRconEncKey,
          allowPublicRcon: env.allowPublicRcon,
        })
      : null;

  if (internalApiServer) {
    const boundPort = await startInternalApiServer(
      internalApiServer,
      env.internalApiHost,
      env.internalApiPort,
    );
    logger.info("internal_api_listening", {
      host: env.internalApiHost,
      port: boundPort,
    });
  }

  const udpLoop = startNonOverlappingLoop(
    "udp_poller",
    env.udpPollIntervalMs,
    async () => {
      await pollActiveServersUdp(db, {
        dryRun: cliArgs.dryRun,
        logger,
      });
    },
    logger,
  );

  const sftpLoop = startNonOverlappingLoop(
    "sftp_poller",
    env.sftpPollIntervalMs,
    async () => {
          const sftpServers = await db
            .select({
              id: servers.id,
              slug: servers.slug,
              host: servers.host,
              sftpPort: servers.sftpPort,
              sftpUsername: servers.sftpUsername,
              sftpBasePath: servers.sftpBasePath,
              sftpHostKeyFingerprint: servers.sftpHostKeyFingerprint,
            })
            .from(servers)
            .where(
              and(
                eq(servers.isActive, true),
                eq(servers.sftpEnabled, true),
                isNull(servers.archivedAt),
              ),
            );

      if (sftpServers.length === 0) {
        logger.info("sftp_no_active_servers");
        return;
      }

      for (const server of sftpServers) {
        const hasPinnedHostKey =
          Boolean(server.sftpHostKeyFingerprint?.trim()) ||
          Boolean(
            env.sftpHost &&
              env.sftpHostKeyFingerprint &&
              server.host.trim().toLowerCase() ===
                env.sftpHost.trim().toLowerCase(),
          );
        if (!hasPinnedHostKey) {
          logger.warn("sftp_unpinned_host_key_skipping_poll", {
            serverSlug: server.slug,
            host: server.host,
          });
          continue;
        }
        if (!hasSftpConfig(sftpAuth, server)) {
          logger.warn("sftp_unconfigured_skipping_poll", {
            serverSlug: server.slug,
            host: server.host,
          });
          continue;
        }

        try {
          const summary = await pollServerSftp(db, server, {
            dryRun: cliArgs.dryRun,
            archiveProcessed: env.sftpArchiveProcessed,
            r2Uploader,
            sftpConfig: sftpAuth,
            onDemoAttachedFn: cliArgs.dryRun
              ? undefined
              : async ({ matchId, demoBuffer }) => {
                  await ingestClipsForMatchById(db, matchId, {
                    r2Uploader,
                    demoBuffer,
                    logger,
                  });
                },
            logger,
          });

          logger.info("sftp_server_poll_complete", {
            serverSlug: summary.serverSlug,
            dryRun: summary.dryRun,
            demosFound: summary.demosFound,
            matchlogsDirExists: summary.matchlogsDirExists,
            totalJsonFiles: summary.totalJsonFiles,
            ingested: summary.ingested,
            skippedDuplicates: summary.skippedDuplicates,
            skippedBots: summary.skippedBots,
            invalid: summary.invalid,
            deferred: summary.deferred,
            archived: summary.archived,
            demosUploaded: summary.demosUploaded,
            errors: summary.errors,
          });
        } catch (err: unknown) {
          logger.error("sftp_server_poll_error", {
            serverSlug: server.slug,
            host: server.host,
            error: serializeError(err),
          });
        }
      }
    },
    logger,
  );

  const adminJobsLoop = !cliArgs.dryRun
    ? startNonOverlappingLoop(
        "admin_jobs",
        env.adminJobPollIntervalMs,
        async () => {
          await processPendingAdminJobs(db, {
            env,
            r2Uploader,
            sftpAuth,
            logger,
          });
        },
        logger,
      )
    : null;

  const adminJobReaperLoop = !cliArgs.dryRun
    ? startNonOverlappingLoop(
        "admin_job_reaper",
        600_000,
        async () => {
          await reapStaleAdminJobsAndUploads(db, {
            uploadDir: env.adminUploadDir,
            logger,
          });
        },
        logger,
      )
    : null;

  const demoPrivacySyncLoop =
    !cliArgs.dryRun && r2Uploader.enabled
      ? startNonOverlappingLoop(
          "demo_privacy_sync",
          300_000,
          async () => {
            const res = await syncDemoKeysWithModeration(db, r2Uploader, {
              logger,
            });
            if (res.migratedToNeutral > 0 || res.restoredToNormal > 0) {
              logger.info("demo_privacy_sync_complete", { ...res });
            }
          },
          logger,
        )
      : null;

  const clipIngestLoop = !cliArgs.dryRun
    ? startNonOverlappingLoop(
        "clip_ingestor",
        env.clipIngestIntervalMs,
        async () => {
          await sweepPendingMatchClips(db, {
            r2Uploader,
            logger,
          });
        },
        logger,
      )
    : null;

  const clipRetentionLoop = !cliArgs.dryRun
    ? startNonOverlappingLoop(
        "clip_retention",
        env.clipRetentionIntervalMs,
        async () => {
          await runClipRetentionCycle(db, {
            r2Uploader,
            softLimitBytes: env.r2BucketSoftLimitBytes,
            targetBytes: env.r2BucketTargetBytes,
            staleTimeoutMs: env.clipStaleJobTimeoutMs,
            logger,
          });
        },
        logger,
      )
    : null;

  const discordTokenCleanupLoop = !cliArgs.dryRun
    ? startNonOverlappingLoop(
        "discord_token_cleanup",
        3_600_000,
        async () => {
          const deleted = await sweepExpiredDiscordLinkTokens(db);
          if (deleted > 0) {
            logger.info("discord_link_tokens_swept", { deleted });
          }
        },
        logger,
      )
    : null;

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    logger.info("worker_stopping", { signal });
    await Promise.all([
      udpLoop.stop(),
      sftpLoop.stop(),
      adminJobsLoop ? adminJobsLoop.stop() : Promise.resolve(),
      adminJobReaperLoop ? adminJobReaperLoop.stop() : Promise.resolve(),
      demoPrivacySyncLoop ? demoPrivacySyncLoop.stop() : Promise.resolve(),
      clipIngestLoop ? clipIngestLoop.stop() : Promise.resolve(),
      clipRetentionLoop ? clipRetentionLoop.stop() : Promise.resolve(),
      discordTokenCleanupLoop
        ? discordTokenCleanupLoop.stop()
        : Promise.resolve(),
      internalApiServer
        ? stopInternalApiServer(internalApiServer)
        : Promise.resolve(),
    ]);
    await close();
    logger.info("worker_stopped", { signal });
    process.exit(0);
  };

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

if (isMainModule(import.meta.url)) {
  startWorkerDaemon().catch((err: unknown) => {
    const logger = createJsonLogger({ service: "warfork-ranked-worker" });
    logger.error("worker_fatal_error", { error: serializeError(err) });
    process.exit(1);
  });
}
