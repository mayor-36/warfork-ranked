import { Client as PgClient } from "pg";
import type { Client as DiscordClient, TextBasedChannel } from "discord.js";
import type { Database } from "@warfork-ranked/db";
import type { BotEnv } from "../env.js";
import { defaultLogger, serializeError, type Logger } from "../logger.js";
import { buildMatchEndedEdit, buildMatchResultEmbed } from "./embeds.js";
import {
  claimFeedChannelsForMatch,
  correlateMatchToPickup,
  findRecentUnprocessedMatchIds,
  loadMatchResultView,
  MATCH_INGESTED_NOTIFY_CHANNEL,
} from "./matchCorrelation.js";
import type { StickyPanelManager } from "./stickyPanel.js";
import { updateOriginMessages } from "./sweeper.js";

const INITIAL_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;

function isSendableChannel(
  channel: unknown,
): channel is TextBasedChannel & {
  send: (options: unknown) => Promise<unknown>;
} {
  if (!channel || typeof channel !== "object") {
    return false;
  }
  return typeof (channel as Record<string, unknown>).send === "function";
}

export function parseMatchIngestedPayload(
  rawPayload: string | undefined,
): { matchId: number; region?: string; gametype?: string } | null {
  if (!rawPayload) {
    return null;
  }
  try {
    const parsed = JSON.parse(rawPayload) as Record<string, unknown>;
    const matchId = parsed.matchId;
    if (
      typeof matchId !== "number" ||
      !Number.isSafeInteger(matchId) ||
      matchId <= 0
    ) {
      return null;
    }
    return {
      matchId,
      region: typeof parsed.region === "string" ? parsed.region : undefined,
      gametype:
        typeof parsed.gametype === "string" ? parsed.gametype : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Listens for transactional `pg_notify('warfork_match_ingested', ...)` events
 * over a dedicated `pg.Client` (with exponential-backoff reconnect) and runs a
 * 15-second fallback DB sweep to correlate active pickups and deliver Ranked
 * Match Feed embeds.
 */
export class MatchIngestListener {
  private pgClient: PgClient | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectDelayMs = INITIAL_RECONNECT_MS;
  private stopped = true;
  private sweepInFlight = false;
  private readonly inFlightMatches = new Set<number>();

  constructor(
    private readonly db: Database,
    private readonly discordClient: DiscordClient,
    private readonly stickyPanels: StickyPanelManager,
    private readonly env: Pick<
      BotEnv,
      "databaseUrl" | "publicSiteUrl" | "r2PublicBaseUrl" | "sweeperIntervalMs"
    >,
    private readonly logger: Logger = defaultLogger,
  ) {}

  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;

    void this.connectListener();

    this.sweepTimer = setInterval(() => {
      void this.sweepRecentMatches();
    }, this.env.sweeperIntervalMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    const client = this.pgClient;
    this.pgClient = null;
    if (client) {
      await client.end().catch(() => {});
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) {
      return;
    }
    const jitter = Math.floor(Math.random() * 500);
    const delay = this.reconnectDelayMs + jitter;
    this.reconnectDelayMs = Math.min(
      MAX_RECONNECT_MS,
      this.reconnectDelayMs * 2,
    );

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectListener();
    }, delay);
  }

  private async connectListener(): Promise<void> {
    if (this.stopped) {
      return;
    }
    const connectionString = this.env.databaseUrl ?? process.env.DATABASE_URL;
    if (!connectionString) {
      this.logger.warn("match_listener_missing_database_url");
      return;
    }

    const client = new PgClient({ connectionString });
    this.pgClient = client;

    client.on("notification", (msg) => {
      if (msg.channel !== MATCH_INGESTED_NOTIFY_CHANNEL) {
        return;
      }
      const parsed = parseMatchIngestedPayload(msg.payload);
      if (!parsed) {
        return;
      }
      if (parsed.gametype && parsed.gametype !== "duel") {
        return;
      }
      void this.processMatch(parsed.matchId);
    });

    client.on("error", (err) => {
      this.logger.warn("match_listener_pg_error", {
        error: serializeError(err),
      });
      if (this.pgClient === client) {
        this.pgClient = null;
        void client.end().catch(() => {});
        this.scheduleReconnect();
      }
    });

    client.on("end", () => {
      if (this.pgClient === client) {
        this.pgClient = null;
        this.scheduleReconnect();
      }
    });

    try {
      await client.connect();
      await client.query(`LISTEN ${MATCH_INGESTED_NOTIFY_CHANNEL}`);
      this.reconnectDelayMs = INITIAL_RECONNECT_MS;
      this.logger.info("match_listener_connected", {
        channel: MATCH_INGESTED_NOTIFY_CHANNEL,
      });
      // Catch up any matches ingested while disconnected
      void this.sweepRecentMatches();
    } catch (err: unknown) {
      this.logger.warn("match_listener_connect_failed", {
        error: serializeError(err),
      });
      if (this.pgClient === client) {
        this.pgClient = null;
      }
      await client.end().catch(() => {});
      this.scheduleReconnect();
    }
  }

  async sweepRecentMatches(): Promise<void> {
    if (this.stopped || this.sweepInFlight) {
      return;
    }
    this.sweepInFlight = true;
    try {
      const matchIds = await findRecentUnprocessedMatchIds(this.db);
      for (const matchId of matchIds) {
        if (this.stopped) {
          break;
        }
        await this.processMatch(matchId);
      }
    } catch (err: unknown) {
      this.logger.error("match_listener_sweep_error", {
        error: serializeError(err),
      });
    } finally {
      this.sweepInFlight = false;
    }
  }

  async processMatch(matchId: number): Promise<void> {
    if (this.inFlightMatches.has(matchId)) {
      return;
    }
    this.inFlightMatches.add(matchId);
    try {
      const correlation = await correlateMatchToPickup(this.db, matchId);
      const view = await loadMatchResultView(this.db, matchId, this.env);
      if (!view) {
        return;
      }

      if (correlation.matched) {
        const pickup = correlation.pickup;
        // Disable active buttons on original match-started message(s)
        await updateOriginMessages(
          this.discordClient,
          pickup.originChannelsJson,
          buildMatchEndedEdit({
            pickup,
            headline: "Completed",
            detail: `Match #${view.matchId} finished — see result below.`,
          }),
        );

        // Post rich Match Result embed to every unique originating pickup channel
        const resultMsg = buildMatchResultEmbed({
          result: view,
          pickup,
        });
        const uniqueChannelIds = Array.from(
          new Set(pickup.originChannelsJson.map((o) => o.channelId)),
        );
        for (const channelId of uniqueChannelIds) {
          try {
            const channel = await this.discordClient.channels
              .fetch(channelId)
              .catch(() => null);
            if (isSendableChannel(channel)) {
              await channel.send(resultMsg);
            }
          } catch (err: unknown) {
            this.logger.warn("pickup_result_post_failed", {
              pickupId: pickup.id,
              matchId,
              channelId,
              error: serializeError(err),
            });
          }
        }

        await this.stickyPanels.scheduleRefreshForScopes([pickup.poolScope]);
        this.logger.info("pickup_match_completed", {
          pickupId: pickup.id,
          matchId,
          region: view.region,
          channelsNotified: uniqueChannelIds.length,
        });
      }

      // Deliver to subscribed Ranked Match Feed channels (idempotent & deduplicated)
      const claimedFeedChannels = await claimFeedChannelsForMatch(
        this.db,
        matchId,
        view.region,
      );
      if (claimedFeedChannels.length > 0) {
        const feedMsg = buildMatchResultEmbed({
          result: view,
          pickup: null,
        });
        for (const channelId of claimedFeedChannels) {
          try {
            const channel = await this.discordClient.channels
              .fetch(channelId)
              .catch(() => null);
            if (isSendableChannel(channel)) {
              await channel.send(feedMsg);
            }
          } catch (err: unknown) {
            this.logger.warn("match_feed_post_failed", {
              matchId,
              channelId,
              error: serializeError(err),
            });
          }
        }
        this.logger.info("match_feed_delivered", {
          matchId,
          region: view.region,
          channelCount: claimedFeedChannels.length,
        });
      }
    } catch (err: unknown) {
      this.logger.error("match_processing_error", {
        matchId,
        error: serializeError(err),
      });
    } finally {
      this.inFlightMatches.delete(matchId);
    }
  }
}
