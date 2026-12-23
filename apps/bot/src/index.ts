import { Client, Events, GatewayIntentBits } from "discord.js";
import { createDb } from "@warfork-ranked/db";
import { isMainModule, loadWorkspaceEnv, parseBotEnv } from "./env.js";
import type { BotRuntimeContext } from "./handlers/context.js";
import { handleInteraction } from "./handlers/interactions.js";
import { handleTextMessage } from "./handlers/textRouter.js";
import { defaultLogger, serializeError } from "./logger.js";
import { MatchIngestListener } from "./services/matchListener.js";
import { StickyPanelManager } from "./services/stickyPanel.js";
import { PickupSweeper } from "./services/sweeper.js";
import { createWebApiClient } from "./services/webClient.js";
import { createWorkerBotClient } from "./services/workerClient.js";

export async function startBot(): Promise<void> {
  loadWorkspaceEnv();
  const env = parseBotEnv();

  if (!env.discordBotToken) {
    throw new Error("DISCORD_BOT_TOKEN is required to start @warfork-ranked/bot.");
  }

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
  });

  const stickyPanels = new StickyPanelManager(
    dbConn.db,
    client,
    env.stickyDebounceMs,
    defaultLogger,
  );

  const sweeper = new PickupSweeper(
    dbConn.db,
    client,
    stickyPanels,
    env.sweeperIntervalMs,
    defaultLogger,
  );

  const matchListener = new MatchIngestListener(
    dbConn.db,
    client,
    stickyPanels,
    env,
    defaultLogger,
  );

  const ctx: BotRuntimeContext = {
    db: dbConn.db,
    client,
    env,
    webClient,
    workerClient,
    stickyPanels,
    logger: defaultLogger,
  };

  client.once(Events.ClientReady, (readyClient) => {
    defaultLogger.info("discord_bot_ready", {
      userTag: readyClient.user.tag,
      guildCount: readyClient.guilds.cache.size,
    });
    sweeper.start();
    matchListener.start();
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
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    defaultLogger.info("discord_bot_shutting_down", { signal });
    sweeper.stop();
    await matchListener.stop().catch(() => {});
    stickyPanels.shutdown();
    client.destroy();
    await dbConn.close().catch(() => {});
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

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
