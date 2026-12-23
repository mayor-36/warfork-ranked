import { and, asc, eq, gt, inArray } from "drizzle-orm";
import type { Client, TextBasedChannel } from "discord.js";
import {
  discordChannelConfigs,
  discordLinks,
  pickupMappools,
  pickupMatches,
  pickupMatchPlayers,
  pickupQueueEntries,
  servers,
  type Database,
  type DiscordChannelConfig,
} from "@warfork-ranked/db";
import { defaultLogger, serializeError, type Logger } from "../logger.js";
import {
  buildStickyPanelMessage,
  type StickyActiveMatchView,
  type StickyQueueBucketView,
} from "./embeds.js";
import { computePoolScope } from "./pickupEngine.js";
import { resolvePlayerContexts } from "./playerContext.js";

function isSendableChannel(
  channel: unknown,
): channel is TextBasedChannel & {
  send: (options: unknown) => Promise<{ id: string }>;
  messages: {
    fetch: (id: string) => Promise<{
      edit: (options: unknown) => Promise<unknown>;
      delete: () => Promise<unknown>;
    }>;
  };
} {
  if (!channel || typeof channel !== "object") {
    return false;
  }
  const c = channel as Record<string, unknown>;
  return (
    typeof c.send === "function" &&
    typeof c.messages === "object" &&
    c.messages !== null
  );
}

function isUnknownMessageError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  return code === 10008;
}

export async function loadScopeSnapshot(
  db: Database,
  params: {
    poolScope: string;
    regionFilter?: string | null;
    allowedRegions?: readonly string[] | null;
    now?: Date;
  },
): Promise<{
  buckets: StickyQueueBucketView[];
  activeMatches: StickyActiveMatchView[];
  activeMappools: Array<{ slug: string; displayName: string }>;
}> {
  const now = params.now ?? new Date();

  const [queueRows, matchRows, mappoolRows] = await Promise.all([
    db
      .select()
      .from(pickupQueueEntries)
      .where(
        and(
          eq(pickupQueueEntries.poolScope, params.poolScope),
          eq(pickupQueueEntries.gametype, "duel"),
          gt(pickupQueueEntries.expiresAt, now),
        ),
      )
      .orderBy(asc(pickupQueueEntries.region), asc(pickupQueueEntries.joinedAt)),
    db
      .select()
      .from(pickupMatches)
      .where(
        and(
          eq(pickupMatches.poolScope, params.poolScope),
          inArray(pickupMatches.status, ["check_in", "active"]),
        ),
      )
      .orderBy(asc(pickupMatches.createdAt)),
    db
      .select({
        slug: pickupMappools.slug,
        displayName: pickupMappools.displayName,
      })
      .from(pickupMappools)
      .where(
        and(
          eq(pickupMappools.gametype, "duel"),
          eq(pickupMappools.isActive, true),
        ),
      )
      .orderBy(asc(pickupMappools.slug)),
  ]);

  const allowedSet =
    params.allowedRegions && params.allowedRegions.length > 0
      ? new Set(params.allowedRegions)
      : null;

  const filteredQueues = queueRows.filter((row) => {
    if (params.regionFilter && row.region !== params.regionFilter) {
      return false;
    }
    if (allowedSet && !allowedSet.has(row.region)) {
      return false;
    }
    return true;
  });

  const filteredMatches = matchRows.filter((row) => {
    if (params.regionFilter && row.region !== params.regionFilter) {
      return false;
    }
    if (allowedSet && !allowedSet.has(row.region)) {
      return false;
    }
    return true;
  });

  const matchIds = filteredMatches.map((m) => m.id);
  const serverIds = filteredMatches
    .map((m) => m.serverId)
    .filter((id): id is number => typeof id === "number");

  const [matchPlayerRows, serverRows] = await Promise.all([
    matchIds.length > 0
      ? db
          .select()
          .from(pickupMatchPlayers)
          .where(inArray(pickupMatchPlayers.pickupMatchId, matchIds))
          .orderBy(asc(pickupMatchPlayers.teamIndex))
      : Promise.resolve([]),
    serverIds.length > 0
      ? db
          .select({ id: servers.id, name: servers.name })
          .from(servers)
          .where(inArray(servers.id, serverIds))
      : Promise.resolve([]),
  ]);

  const allSteamIds = Array.from(
    new Set([
      ...filteredQueues.map((q) => q.steamId),
      ...matchPlayerRows.map((p) => p.steamId),
    ]),
  );

  const linkRows =
    allSteamIds.length > 0
      ? await db
          .select({
            steamId: discordLinks.steamId,
            discordUsername: discordLinks.discordUsername,
          })
          .from(discordLinks)
          .where(inArray(discordLinks.steamId, allSteamIds))
      : [];
  const discordUsernames = new Map(
    linkRows.map((row) => [row.steamId, row.discordUsername]),
  );

  // Resolve player contexts per region so regional ratings match each queue
  const regionsPresent = Array.from(
    new Set([
      ...filteredQueues.map((q) => q.region),
      ...filteredMatches.map((m) => m.region),
    ]),
  );
  const contextsByRegion = new Map<
    string,
    Awaited<ReturnType<typeof resolvePlayerContexts>>
  >();
  await Promise.all(
    regionsPresent.map(async (region) => {
      const regionSteamIds = Array.from(
        new Set([
          ...filteredQueues
            .filter((q) => q.region === region)
            .map((q) => q.steamId),
          ...filteredMatches
            .filter((m) => m.region === region)
            .flatMap((m) =>
              matchPlayerRows
                .filter((p) => p.pickupMatchId === m.id)
                .map((p) => p.steamId),
            ),
        ]),
      );
      contextsByRegion.set(
        region,
        await resolvePlayerContexts(db, regionSteamIds, {
          region,
          discordUsernames,
        }),
      );
    }),
  );

  const bucketMap = new Map<string, StickyQueueBucketView>();
  for (const row of filteredQueues) {
    const key = `${row.region}|${row.mappoolSlug ?? ""}`;
    let bucket = bucketMap.get(key);
    if (!bucket) {
      bucket = {
        region: row.region,
        mappoolSlug: row.mappoolSlug,
        players: [],
      };
      bucketMap.set(key, bucket);
    }
    const ctx = contextsByRegion.get(row.region)?.get(row.steamId);
    bucket.players.push({
      discordUserId: row.discordUserId,
      escapedDisplayName: ctx?.escapedDisplayName ?? "Player",
      regionalBadge: ctx?.regionalBadge ?? "Unranked",
      expiresAt: row.expiresAt,
    });
  }

  const serverNameById = new Map(serverRows.map((s) => [s.id, s.name]));
  const activeMatches: StickyActiveMatchView[] = filteredMatches.map((m) => {
    const pRows = matchPlayerRows.filter((p) => p.pickupMatchId === m.id);
    const regionCtx = contextsByRegion.get(m.region);
    return {
      pickupId: m.id,
      region: m.region,
      mappoolSlug: m.mappoolSlug,
      status: m.status,
      pickedMapSlug: m.pickedMapSlug,
      serverName: m.serverId ? (serverNameById.get(m.serverId) ?? null) : null,
      playerNames: pRows.map(
        (p) => regionCtx?.get(p.steamId)?.escapedDisplayName ?? "Player",
      ),
    };
  });

  return {
    buckets: Array.from(bucketMap.values()),
    activeMatches,
    activeMappools: mappoolRows,
  };
}

export class StickyPanelManager {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly db: Database,
    private readonly client: Client,
    private readonly debounceMs: number = 2_000,
    private readonly logger: Logger = defaultLogger,
  ) {}

  scheduleChannelRefresh(channelId: string): void {
    const existing = this.timers.get(channelId);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.timers.delete(channelId);
      void this.refreshChannelPanel(channelId).catch((err: unknown) => {
        this.logger.warn("sticky_panel_refresh_failed", {
          channelId,
          error: serializeError(err),
        });
      });
    }, this.debounceMs);
    this.timers.set(channelId, timer);
  }

  async scheduleRefreshForScopes(scopes: Iterable<string>): Promise<void> {
    const scopeList = Array.from(new Set(scopes));
    if (scopeList.length === 0) {
      return;
    }

    const channels = await this.db
      .select()
      .from(discordChannelConfigs)
      .where(
        and(
          eq(discordChannelConfigs.stickyPanelEnabled, true),
          inArray(discordChannelConfigs.mode, ["pickup", "both"]),
        ),
      );

    for (const cfg of channels) {
      const cfgScope = computePoolScope(cfg.queueScope, cfg.discordServerId);
      if (scopeList.includes(cfgScope)) {
        this.scheduleChannelRefresh(cfg.channelId);
      }
    }
  }

  async refreshChannelPanel(
    channelId: string,
    options: { forceRepost?: boolean } = {},
  ): Promise<{ ok: boolean; messageId?: string; error?: string }> {
    if (this.inFlight.has(channelId) && !options.forceRepost) {
      return { ok: true };
    }
    this.inFlight.add(channelId);
    try {
      const rows = await this.db
        .select()
        .from(discordChannelConfigs)
        .where(eq(discordChannelConfigs.channelId, channelId))
        .limit(1);

      const cfg: DiscordChannelConfig | undefined = rows[0];
      if (
        !cfg ||
        !cfg.stickyPanelEnabled ||
        (cfg.mode !== "pickup" && cfg.mode !== "both")
      ) {
        return {
          ok: false,
          error: "Sticky panel is not enabled for this channel.",
        };
      }

      const channel = await this.client.channels.fetch(channelId).catch(() => null);
      if (!isSendableChannel(channel)) {
        return {
          ok: false,
          error: "Could not access Discord text channel for sticky panel.",
        };
      }

      const scopeLabel: "global" | "private" =
        cfg.queueScope === "private" ? "private" : "global";
      const poolScope = computePoolScope(scopeLabel, cfg.discordServerId);
      const snapshot = await loadScopeSnapshot(this.db, {
        poolScope,
        allowedRegions: cfg.allowedRegions,
      });

      const payload = buildStickyPanelMessage({
        scopeLabel,
        allowedRegions: cfg.allowedRegions,
        activeMappools: snapshot.activeMappools,
        buckets: snapshot.buckets,
        activeMatches: snapshot.activeMatches,
      });

      if (cfg.stickyMessageId && !options.forceRepost) {
        try {
          const existingMsg = await channel.messages.fetch(cfg.stickyMessageId);
          await existingMsg.edit({
            embeds: payload.embeds,
            components: payload.components,
            allowedMentions: payload.allowedMentions,
          });
          return { ok: true, messageId: cfg.stickyMessageId };
        } catch (err: unknown) {
          if (!isUnknownMessageError(err)) {
            throw err;
          }
          // Fall through to repost if message was deleted
        }
      } else if (cfg.stickyMessageId && options.forceRepost) {
        try {
          const oldMsg = await channel.messages.fetch(cfg.stickyMessageId);
          await oldMsg.delete();
        } catch {
          // Ignore already deleted or missing permissions
        }
      }

      const sent = await channel.send(payload);
      await this.db
        .update(discordChannelConfigs)
        .set({
          stickyMessageId: sent.id,
          updatedAt: new Date(),
        })
        .where(eq(discordChannelConfigs.channelId, channelId));

      return { ok: true, messageId: sent.id };
    } finally {
      this.inFlight.delete(channelId);
    }
  }

  shutdown(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }
}
