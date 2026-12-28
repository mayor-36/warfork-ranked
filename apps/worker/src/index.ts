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
  type SftpServerTarget,
} from "./sftp/poller.js";
import type { DemoStabilityObservation } from "./sftp/demoMatcher.js";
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
import {
  CUP_MATCH_RECONCILE_INTERVAL_MS,
  reconcilePendingCupMatches,
} from "./competitions/cupMatchMatcher.js";
import { reconcileCompletedCupXp } from "./ingest/xp.js";
import { createSteamCountrySyncController } from "./steam/countrySync.js";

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

export const DEFAULT_SFTP_SHUTDOWN_TIMEOUT_MS = 5_000;
export const DEFAULT_WORKER_SHUTDOWN_TIMEOUT_MS = 8_000;

interface NonOverlappingLoopHandle {
  stop: () => Promise<void>;
}

export interface IndependentSftpPollerHandle {
  stop: () => Promise<void>;
}

export interface IndependentSftpPollerOptions<
  TServer extends SftpServerTarget,
> {
  intervalMs: number;
  fetchServers: () => Promise<TServer[]>;
  pollServer: (server: TServer, signal: AbortSignal) => Promise<void>;
  logger: Logger;
  shutdownTimeoutMs?: number;
}

export function startIndependentSftpPoller<TServer extends SftpServerTarget>(
  options: IndependentSftpPollerOptions<TServer>,
): IndependentSftpPollerHandle {
  const shutdownTimeoutMs =
    options.shutdownTimeoutMs ?? DEFAULT_SFTP_SHUTDOWN_TIMEOUT_MS;
  let stopped = false;
  let discoveryInFlight: Promise<void> | null = null;
  const inFlightByServer = new Map<
    number,
    { serverSlug: string; promise: Promise<void>; controller: AbortController }
  >();

  const trigger = (): void => {
    if (stopped) {
      return;
    }
    if (discoveryInFlight !== null) {
      options.logger.warn("worker_loop_tick_skipped", {
        loop: "sftp_poller_discovery",
        reason: "previous_discovery_still_running",
      });
      return;
    }

    discoveryInFlight = (async () => {
      try {
        const sftpServers = await options.fetchServers();
        if (stopped) {
          return;
        }
        if (sftpServers.length === 0) {
          options.logger.info("sftp_no_active_servers");
          return;
        }

        for (const server of sftpServers) {
          if (stopped) {
            break;
          }
          if (inFlightByServer.has(server.id)) {
            options.logger.warn("sftp_server_poll_skipped", {
              serverId: server.id,
              serverSlug: server.slug,
              reason: "previous_poll_still_running",
            });
            continue;
          }

          const controller = new AbortController();
          const pollPromise = (async () => {
            try {
              await options.pollServer(server, controller.signal);
            } catch (err: unknown) {
              options.logger.error("sftp_server_poll_error", {
                serverSlug: server.slug,
                host: server.host,
                error: serializeError(err),
              });
            } finally {
              inFlightByServer.delete(server.id);
            }
          })();

          inFlightByServer.set(server.id, {
            serverSlug: server.slug,
            promise: pollPromise,
            controller,
          });
        }
      } catch (err: unknown) {
        options.logger.error("worker_loop_tick_failed", {
          loop: "sftp_poller",
          error: serializeError(err),
        });
      } finally {
        discoveryInFlight = null;
      }
    })();
  };

  const timer = setInterval(trigger, options.intervalMs);
  trigger();

  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);

      for (const entry of inFlightByServer.values()) {
        entry.controller.abort();
      }

      const pending: Promise<unknown>[] = [];
      if (discoveryInFlight !== null) {
        pending.push(discoveryInFlight);
      }
      for (const entry of inFlightByServer.values()) {
        pending.push(entry.promise);
      }

      if (pending.length === 0) {
        return;
      }

      let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise<void>((resolve) => {
            shutdownTimer = setTimeout(() => {
              options.logger.warn("sftp_poller_shutdown_timeout", {
                pendingServers: [...inFlightByServer.values()].map(
                  (entry) => entry.serverSlug,
                ),
                timeoutMs: shutdownTimeoutMs,
              });
              resolve();
            }, shutdownTimeoutMs);
            shutdownTimer.unref?.();
          }),
        ]);
      } finally {
        if (shutdownTimer !== undefined) {
          clearTimeout(shutdownTimer);
        }
      }
    },
  };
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
  const steamCountrySyncEnabled =
    !cliArgs.dryRun && Boolean(env.steamWebApiKey);

  logger.info("worker_starting", {
    dryRun: cliArgs.dryRun,
    udpPollIntervalMs: env.udpPollIntervalMs,
    sftpPollIntervalMs: env.sftpPollIntervalMs,
    sftpPollTimeoutMs: env.sftpPollTimeoutMs,
    sftpOperationTimeoutMs: env.sftpOperationTimeoutMs,
    sftpArchiveProcessed: env.sftpArchiveProcessed,
    r2Enabled: r2Uploader.enabled,
    internalApiEnabled: !cliArgs.dryRun && env.internalApiEnabled,
    internalApiPort: env.internalApiPort,
    steamCountrySyncEnabled,
  });

  const steamCountrySync = steamCountrySyncEnabled
    ? createSteamCountrySyncController({
        db,
        apiKey: env.steamWebApiKey!,
        intervalMs: env.steamCountrySyncIntervalMs,
        ttlHours: env.steamCountrySyncTtlHours,
        maxBatches: env.steamCountrySyncMaxBatches,
        logger,
      })
    : null;

  const onUnsyncedSteamPlayers = steamCountrySync
    ? () => steamCountrySync.trigger()
    : undefined;

  const internalApiServer =
    !cliArgs.dryRun && env.internalApiEnabled
      ? createInternalApiServer({
          db,
          logger,
          botInternalApiToken: env.botInternalApiToken,
          rconEncKey: env.adminRconEncKey,
          allowPublicRcon: env.allowPublicRcon,
          onUnsyncedSteamPlayers,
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

  const sftpFailureCountsByServer = new Map<number, Map<string, number>>();
  const sftpDemoObservationsByServer = new Map<
    number,
    Map<string, DemoStabilityObservation>
  >();
  const sftpTerminalDemoBackfillsByServer = new Map<number, Set<string>>();
  const MAX_TRACKED_FAILURES_PER_SERVER = 2_000;
  const MAX_TRACKED_DEMOS_PER_SERVER = 2_000;

  const sftpLoop = startIndependentSftpPoller({
    intervalMs: env.sftpPollIntervalMs,
    fetchServers: async () =>
      db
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
        ),
    pollServer: async (server, signal) => {
      const hasPinnedHostKey =
        Boolean(server.sftpHostKeyFingerprint?.trim()) ||
        Boolean(
          env.sftpHost &&
            env.sftpHostKeyFingerprint &&
            server.host.trim().toLowerCase() ===
              env.sftpHost.trim().toLowerCase(),
        );
      if (!hasPinnedHostKey) {
        logger.error("sftp_unpinned_host_key_skipping_poll", {
          serverSlug: server.slug,
          host: server.host,
        });
        return;
      }
      if (!hasSftpConfig(sftpAuth, server)) {
        logger.warn("sftp_unconfigured_skipping_poll", {
          serverSlug: server.slug,
          host: server.host,
        });
        return;
      }

      let failureCounts = sftpFailureCountsByServer.get(server.id);
      if (!failureCounts) {
        failureCounts = new Map<string, number>();
        sftpFailureCountsByServer.set(server.id, failureCounts);
      } else if (failureCounts.size > MAX_TRACKED_FAILURES_PER_SERVER) {
        failureCounts.clear();
      }

      let demoObservationCache = sftpDemoObservationsByServer.get(server.id);
      if (!demoObservationCache) {
        demoObservationCache = new Map<string, DemoStabilityObservation>();
        sftpDemoObservationsByServer.set(server.id, demoObservationCache);
      } else if (demoObservationCache.size > MAX_TRACKED_DEMOS_PER_SERVER) {
        demoObservationCache.clear();
      }

      let terminalDemoBackfillUuids =
        sftpTerminalDemoBackfillsByServer.get(server.id);
      if (!terminalDemoBackfillUuids) {
        terminalDemoBackfillUuids = new Set<string>();
        sftpTerminalDemoBackfillsByServer.set(
          server.id,
          terminalDemoBackfillUuids,
        );
      }

      const summary = await pollServerSftp(db, server, {
        dryRun: cliArgs.dryRun,
        archiveProcessed: env.sftpArchiveProcessed,
        r2Uploader,
        sftpConfig: sftpAuth,
        pollTimeoutMs: env.sftpPollTimeoutMs,
        operationTimeoutMs: env.sftpOperationTimeoutMs,
        failureCounts,
        demoObservationCache,
        terminalDemoBackfillUuids,
        signal,
        onDemoAttachedFn: cliArgs.dryRun
          ? undefined
          : async ({ matchId, demoBuffer }) => {
              await ingestClipsForMatchById(db, matchId, {
                r2Uploader,
                demoBuffer,
                logger,
              });
            },
        onUnsyncedSteamPlayers,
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
    },
    logger,
  });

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

  const cupMatchReconcileLoop = !cliArgs.dryRun
    ? startNonOverlappingLoop(
        "cup_match_reconciler",
        CUP_MATCH_RECONCILE_INTERVAL_MS,
        async () => {
          const res = await reconcilePendingCupMatches(db, { logger });
          if (res.attachedCount > 0 || res.errors > 0) {
            logger.info("cup_match_reconcile_complete", { ...res });
          }
          const xpRes = await reconcileCompletedCupXp(db, { logger });
          if (xpRes.eventsInserted > 0 || xpRes.errors > 0) {
            logger.info("cup_xp_reconcile_complete", { ...xpRes });
          }
        },
        logger,
      )
    : null;

  steamCountrySync?.start();

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    logger.info("worker_stopping", { signal });
    let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([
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
          cupMatchReconcileLoop
            ? cupMatchReconcileLoop.stop()
            : Promise.resolve(),
          steamCountrySync ? steamCountrySync.stop() : Promise.resolve(),
          internalApiServer
            ? stopInternalApiServer(internalApiServer)
            : Promise.resolve(),
        ]),
        new Promise<void>((resolve) => {
          shutdownTimer = setTimeout(() => {
            logger.warn("worker_shutdown_timeout", {
              signal,
              timeoutMs: DEFAULT_WORKER_SHUTDOWN_TIMEOUT_MS,
            });
            resolve();
          }, DEFAULT_WORKER_SHUTDOWN_TIMEOUT_MS);
          shutdownTimer.unref?.();
        }),
      ]);
    } finally {
      if (shutdownTimer !== undefined) {
        clearTimeout(shutdownTimer);
      }
    }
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
