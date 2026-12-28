import { eq } from "drizzle-orm";
import { Client as PgClient } from "pg";
import type { Client as DiscordClient, TextBasedChannel } from "discord.js";
import {
  matches,
  PICKUP_QUEUE_CHANGED_NOTIFY_CHANNEL,
  type Database,
} from "@warfork-ranked/db";
import { COMPETITION_EVENT_NOTIFY_CHANNEL } from "@warfork-ranked/shared";
import type { BotEnv } from "../env.js";
import { defaultLogger, serializeError, type Logger } from "../logger.js";
import {
  parseCompetitionEventPayload,
  type CompetitionCoordinator,
} from "./competitionCoordinator.js";
import { buildMatchEndedEdit, buildMatchResultEmbed } from "./embeds.js";
import {
  claimFeedChannelsForMatch,
  correlateMatchToPickup,
  findPendingPickupResultForMatch,
  findRecentUnprocessedMatchIds,
  loadMatchResultView,
  markFeedChannelDelivered,
  markPickupResultDelivered,
  MATCH_INGESTED_NOTIFY_CHANNEL,
} from "./matchCorrelation.js";
import type { StickyPanelManager } from "./stickyPanel.js";
import { updateOriginMessages } from "./sweeper.js";

const INITIAL_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;
const PERMANENT_DISCORD_ERROR_CODES = new Set([10003, 50001, 50013]);

function isPermanentDiscordError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  return typeof code === "number" && PERMANENT_DISCORD_ERROR_CODES.has(code);
}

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

export function parsePickupQueueChangedPayload(
  rawPayload: string | undefined,
): { scopes: string[] } | null {
  if (!rawPayload) {
    return null;
  }
  try {
    const parsed = JSON.parse(rawPayload) as Record<string, unknown>;
    if (!Array.isArray(parsed.scopes)) {
      return null;
    }
    const scopes = Array.from(
      new Set(
        parsed.scopes
          .filter((s): s is string => typeof s === "string")
          .map((s) => s.trim())
          .filter((s) => s.length > 0),
      ),
    );
    if (scopes.length === 0) {
      return null;
    }
    return { scopes };
  } catch {
    return null;
  }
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
  private readonly deliveredPickupChannels = new Set<string>();

  constructor(
    private readonly db: Database,
    private readonly discordClient: DiscordClient,
    private readonly stickyPanels: StickyPanelManager,
    private readonly env: Pick<
      BotEnv,
      "databaseUrl" | "publicSiteUrl" | "r2PublicBaseUrl" | "sweeperIntervalMs"
    >,
    private readonly logger: Logger = defaultLogger,
    private readonly competitionCoordinator?: Pick<
      CompetitionCoordinator,
      "handleEvent" | "sweepPendingEvents"
    >,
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

    const client = new PgClient({
      connectionString,
      keepAlive: true,
      keepAliveInitialDelayMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      query_timeout: 10_000,
    });
    this.pgClient = client;

    client.on("notification", (msg) => {
      if (msg.channel === PICKUP_QUEUE_CHANGED_NOTIFY_CHANNEL) {
        const parsedQueue = parsePickupQueueChangedPayload(msg.payload);
        if (parsedQueue) {
          void this.stickyPanels
            .scheduleRefreshForScopes(parsedQueue.scopes)
            .catch((err: unknown) => {
              this.logger.warn("pickup_queue_changed_refresh_failed", {
                scopes: parsedQueue.scopes,
                error: serializeError(err),
              });
            });
        }
        return;
      }
      if (msg.channel === COMPETITION_EVENT_NOTIFY_CHANNEL) {
        const parsedComp = parseCompetitionEventPayload(msg.payload);
        if (parsedComp && this.competitionCoordinator) {
          void this.competitionCoordinator
            .handleEvent(parsedComp)
            .catch((err: unknown) => {
              this.logger.warn("competition_event_dispatch_failed", {
                event: parsedComp,
                error: serializeError(err),
              });
            });
        }
        if (
          parsedComp &&
          (parsedComp.eventType === "check_in_opened" ||
            parsedComp.eventType === "competition_completed")
        ) {
          void this.stickyPanels.scheduleRefreshAll().catch((err: unknown) => {
            this.logger.warn("competition_event_panel_refresh_failed", {
              event: parsedComp,
              error: serializeError(err),
            });
          });
        }
        return;
      }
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
      if (this.stopped) {
        if (this.pgClient === client) {
          this.pgClient = null;
        }
        await client.end().catch(() => {});
        return;
      }
      await client.query(`LISTEN ${MATCH_INGESTED_NOTIFY_CHANNEL}`);
      await client.query(`LISTEN ${PICKUP_QUEUE_CHANGED_NOTIFY_CHANNEL}`);
      await client.query(`LISTEN ${COMPETITION_EVENT_NOTIFY_CHANNEL}`);
      if (this.stopped) {
        if (this.pgClient === client) {
          this.pgClient = null;
        }
        await client.end().catch(() => {});
        return;
      }
      this.reconnectDelayMs = INITIAL_RECONNECT_MS;
      this.logger.info("match_listener_connected", {
        channels: [
          MATCH_INGESTED_NOTIFY_CHANNEL,
          PICKUP_QUEUE_CHANGED_NOTIFY_CHANNEL,
          COMPETITION_EVENT_NOTIFY_CHANNEL,
        ],
      });
      // Catch up any matches or competition events emitted while disconnected
      void this.sweepRecentMatches();
      if (this.competitionCoordinator) {
        void this.competitionCoordinator
          .sweepPendingEvents()
          .catch((err: unknown) => {
            this.logger.warn("competition_catchup_sweep_failed", {
              error: serializeError(err),
            });
          });
      }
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
      // Cheap pre-check before loading full regional leaderboard
      const matchMetaRows = await this.db
        .select({
          region: matches.region,
          gametype: matches.gametype,
          isHidden: matches.isHidden,
          unrankedReason: matches.unrankedReason,
        })
        .from(matches)
        .where(eq(matches.id, matchId))
        .limit(1);

      const meta = matchMetaRows[0];
      if (
        !meta ||
        meta.isHidden ||
        meta.gametype !== "duel" ||
        meta.unrankedReason === "bot_present"
      ) {
        return;
      }

      const correlation = await correlateMatchToPickup(this.db, matchId);
      const pickupToDeliver = correlation.matched
        ? correlation.pickup
        : await findPendingPickupResultForMatch(this.db, matchId);

      const claimedFeedChannels = await claimFeedChannelsForMatch(
        this.db,
        matchId,
        meta.region,
      );

      if (!pickupToDeliver && claimedFeedChannels.length === 0) {
        return;
      }

      const view = await loadMatchResultView(this.db, matchId, this.env);
      if (!view) {
        return;
      }

      if (pickupToDeliver) {
        // Disable active buttons on original match-started message(s)
        await updateOriginMessages(
          this.discordClient,
          pickupToDeliver.originChannelsJson,
          buildMatchEndedEdit({
            pickup: pickupToDeliver,
            headline: "Completed",
            detail: `Match #${view.matchId} finished — see result below.`,
          }),
        );

        // Post rich Match Result embed to every unique originating pickup channel
        const resultMsg = buildMatchResultEmbed({
          result: view,
          pickup: pickupToDeliver,
        });
        const uniqueChannelIds = Array.from(
          new Set(pickupToDeliver.originChannelsJson.map((o) => o.channelId)),
        );
        let allHandled = true;
        for (const channelId of uniqueChannelIds) {
          const deliveryKey = `${pickupToDeliver.id}:${channelId}`;
          if (this.deliveredPickupChannels.has(deliveryKey)) {
            continue;
          }
          try {
            const channel = await this.discordClient.channels.fetch(channelId);
            if (isSendableChannel(channel)) {
              await channel.send(resultMsg);
            }
            this.deliveredPickupChannels.add(deliveryKey);
            if (this.deliveredPickupChannels.size > 2_000) {
              const oldest = this.deliveredPickupChannels.values().next().value;
              if (oldest !== undefined) {
                this.deliveredPickupChannels.delete(oldest);
              }
            }
          } catch (err: unknown) {
            if (!isPermanentDiscordError(err)) {
              allHandled = false;
            } else {
              this.deliveredPickupChannels.add(deliveryKey);
            }
            this.logger.warn("pickup_result_post_failed", {
              pickupId: pickupToDeliver.id,
              matchId,
              channelId,
              permanent: isPermanentDiscordError(err),
              error: serializeError(err),
            });
          }
        }

        if (allHandled) {
          await markPickupResultDelivered(this.db, pickupToDeliver.id);
        }

        await this.stickyPanels.scheduleRefreshForScopes([
          pickupToDeliver.poolScope,
        ]);
        this.logger.info("pickup_match_completed", {
          pickupId: pickupToDeliver.id,
          matchId,
          region: view.region,
          channelsNotified: uniqueChannelIds.length,
          delivered: allHandled,
        });
      }

      // Deliver to claimed Ranked Match Feed channels (retried on transient failure)
      if (claimedFeedChannels.length > 0) {
        const feedMsg = buildMatchResultEmbed({
          result: view,
          pickup: null,
        });
        let deliveredCount = 0;
        for (const channelId of claimedFeedChannels) {
          try {
            const channel = await this.discordClient.channels.fetch(channelId);
            if (isSendableChannel(channel)) {
              await channel.send(feedMsg);
            }
            await markFeedChannelDelivered(this.db, channelId, matchId);
            deliveredCount += 1;
          } catch (err: unknown) {
            if (isPermanentDiscordError(err)) {
              await markFeedChannelDelivered(this.db, channelId, matchId);
            }
            this.logger.warn("match_feed_post_failed", {
              matchId,
              channelId,
              permanent: isPermanentDiscordError(err),
              error: serializeError(err),
            });
          }
        }
        this.logger.info("match_feed_delivered", {
          matchId,
          region: view.region,
          channelCount: deliveredCount,
          claimedCount: claimedFeedChannels.length,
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
