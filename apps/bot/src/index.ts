import { unlink, writeFile } from "node:fs/promises";
import { Client, Events, GatewayIntentBits } from "discord.js";
import { createDb } from "@warfork-ranked/db";
import { isMainModule, loadWorkspaceEnv, parseBotEnv } from "./env.js";
import type { BotRuntimeContext } from "./handlers/context.js";
import { handleInteraction } from "./handlers/interactions.js";
import { announceRepoppedPickup } from "./handlers/pickupCommands.js";
import { handleTextMessage } from "./handlers/textRouter.js";
import { defaultLogger, serializeError } from "./logger.js";
import {
  CompetitionCoordinator,
  provisionCeremonialDmAndNotify,
  provisionCupMatchAndNotify,
} from "./services/competitionCoordinator.js";
import { MatchIngestListener } from "./services/matchListener.js";
import { StickyPanelManager } from "./services/stickyPanel.js";
import { PickupSweeper } from "./services/sweeper.js";
import { createWebApiClient } from "./services/webClient.js";
import { createWorkerBotClient } from "./services/workerClient.js";

const HEALTH_HEARTBEAT_INTERVAL_MS = 15_000;

export async function startBot(): Promise<void> {
  loadWorkspaceEnv();
  const env = parseBotEnv();

  if (!env.discordBotToken) {
    throw new Error("DISCORD_BOT_TOKEN is required to start @warfork-ranked/bot.");
  }
  if (!env.databaseUrl) {
    throw new Error("DATABASE_URL is required to start @warfork-ranked/bot.");
  }

  process.on("unhandledRejection", (reason) => {
    defaultLogger.error("unhandled_rejection", {
      error: serializeError(reason),
    });
  });

  const dbConn = createDb(env.databaseUrl);
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
  });

  const webClient = createWebApiClient({
    baseUrl: env.webInternalBaseUrl,
  });

  const workerClient = createWorkerBotClient({
    baseUrl: env.workerInternalBaseUrl,
    token: env.botInternalApiToken,
    logger: defaultLogger,
  });

  const stickyPanels = new StickyPanelManager(
    dbConn.db,
    client,
    env.stickyDebounceMs,
    defaultLogger,
  );

  const competitionCoordinator = new CompetitionCoordinator(
    dbConn.db,
    client,
    workerClient,
    env,
    defaultLogger,
  );

  const matchListener = new MatchIngestListener(
    dbConn.db,
    client,
    stickyPanels,
    env,
    defaultLogger,
    competitionCoordinator,
  );

  const ctx: BotRuntimeContext = {
    db: dbConn.db,
    client,
    env,
    webClient,
    workerClient,
    stickyPanels,
    competitionCoordinator: {
      handleEvent: (event) => competitionCoordinator.handleEvent(event),
      sweepPendingEvents: () => competitionCoordinator.sweepPendingEvents(),
      provisionMatchAndNotify: (competitionId, cupMatchId, options) =>
        provisionCupMatchAndNotify(
          {
            db: dbConn.db,
            discordClient: client,
            workerClient,
            env,
            logger: defaultLogger,
          },
          competitionId,
          cupMatchId,
          options,
        ),
      provisionCeremonialDmAndNotify: (competitionId) =>
        provisionCeremonialDmAndNotify(
          {
            db: dbConn.db,
            discordClient: client,
            workerClient,
            env,
            logger: defaultLogger,
          },
          competitionId,
        ),
    },
    logger: defaultLogger,
  };

  const sweeper = new PickupSweeper(
    dbConn.db,
    client,
    stickyPanels,
    env.sweeperIntervalMs,
    defaultLogger,
    (repopped) => announceRepoppedPickup(ctx, repopped),
    () => competitionCoordinator.sweepPendingEvents(),
  );

  const touchHealthFile = async () => {
    if (!client.isReady()) {
      return;
    }
    try {
      await writeFile(env.healthFilePath, `${Date.now()}\n`, "utf8");
    } catch {
      // Non-fatal on environments without writable /tmp
    }
  };

  const removeHealthFile = async () => {
    await unlink(env.healthFilePath).catch(() => {});
  };

  let healthTimer: ReturnType<typeof setInterval> | null = null;

  client.once(Events.ClientReady, (readyClient) => {
    defaultLogger.info("discord_bot_ready", {
      userTag: readyClient.user.tag,
      guildCount: readyClient.guilds.cache.size,
    });
    void touchHealthFile();
    healthTimer = setInterval(() => {
      void touchHealthFile();
    }, HEALTH_HEARTBEAT_INTERVAL_MS);
    sweeper.start();
    matchListener.start();
  });

  client.on(Events.ShardDisconnect, () => {
    void removeHealthFile();
  });

  client.on(Events.ShardResume, () => {
    void touchHealthFile();
  });

  client.on(Events.InteractionCreate, (interaction) => {
    void handleInteraction(interaction, ctx);
  });

  client.on(Events.MessageCreate, (message) => {
    void handleTextMessage(message, ctx);
  });

  client.on(Events.Error, (err) => {
    defaultLogger.error("discord_client_error", {
      error: serializeError(err),
    });
  });

  let shuttingDown = false;
  const shutdown = async (signal: string, exitCode = 0) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    defaultLogger.info("discord_bot_shutting_down", { signal, exitCode });
    const forceExitTimer = setTimeout(() => {
      process.exit(exitCode || 1);
    }, 5_000);
    forceExitTimer.unref?.();
    if (healthTimer) {
      clearInterval(healthTimer);
      healthTimer = null;
    }
    await removeHealthFile();
    sweeper.stop();
    await matchListener.stop().catch(() => {});
    stickyPanels.shutdown();
    client.destroy();
    await dbConn.close().catch(() => {});
    process.exit(exitCode);
  };

  process.on("uncaughtException", (err) => {
    defaultLogger.error("uncaught_exception", {
      error: serializeError(err),
    });
    void shutdown("uncaughtException", 1);
  });

  process.on("SIGINT", () => void shutdown("SIGINT", 0));
  process.on("SIGTERM", () => void shutdown("SIGTERM", 0));

  await client.login(env.discordBotToken);
}

if (isMainModule(import.meta.url)) {
  startBot().catch((err: unknown) => {
    defaultLogger.error("discord_bot_startup_failed", {
      error: serializeError(err),
    });
    process.exit(1);
  });
}
