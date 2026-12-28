import { and, asc, eq } from "drizzle-orm";
import {
  MessageFlags,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type GuildMember,
  type MessageEditOptions,
  type TextBasedChannel,
} from "discord.js";
import {
  discordLinks,
  maps,
  pickupCommunityServers,
  pickupMatches,
  pickupMatchPlayers,
  servers,
  type GameMap,
  type PickupMatch,
  type PickupMatchPlayer,
} from "@warfork-ranked/db";
import {
  escapeDiscordMarkdown,
  isSupportedPickupGametype,
  isUnrankedGametype,
  normalizeRegionSlug,
  parseQueueSpec,
  queueInputNeedsDefaultRegion,
  sanitizeEchoInput,
  type PickupGametype,
  type UnrankedPickupGametype,
} from "@warfork-ranked/shared";
import { serializeError } from "../logger.js";

const pickupServerLocks = new Map<number, Promise<void>>();

async function withPickupServerLock<T>(
  pickupId: number,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = pickupServerLocks.get(pickupId) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  pickupServerLocks.set(pickupId, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (pickupServerLocks.get(pickupId) === chained) {
      pickupServerLocks.delete(pickupId);
    }
  }
}
import {
  buildCheckInMessage,
  buildMatchEndedEdit,
  buildMatchStartedMessage,
  buildUnrankedPoppedMessage,
  buildWhoEmbed,
  formatQueueLabel,
  NO_MENTIONS,
} from "../services/embeds.js";
import {
  applyChannelMappoolLock,
  cancelCheckIn,
  confirmCheckInReady,
  joinQueue,
  loadCandidateDuelMaps,
  MAX_REROLLS,
  mergeOriginChannelMessageIds,
  provisionAndAssignServer,
  removeFromQueue,
  resolveChannelContext,
  toggleMapRerollVote,
  updateUserAutoReady,
  updateUserExpireMinutes,
  voteCancelPickup,
  type RepoppedPickup,
} from "../services/pickupEngine.js";
import {
  BANNED_PLAYER_NOTICE,
  captureDiscordDisplayName,
  loadSlurContext,
  resolvePlayerContexts,
  resolvePlayerRegionPreferences,
  resolveSanitizedDiscordDisplayName,
  sanitizeDiscordDisplayNameSync,
  type ResolvedPlayerContext,
} from "../services/playerContext.js";
import { loadScopeSnapshot } from "../services/stickyPanel.js";
import { updateOriginMessages } from "../services/sweeper.js";
import type {
  ProbedCommunityServerInfo,
  ProvisionedServerInfo,
} from "../services/workerClient.js";
import type { BotRuntimeContext } from "./context.js";
import { sendDeferredInteractionReply } from "./replyHelpers.js";

export interface QueueActionResult {
  ok: boolean;
  ephemeral: boolean;
  replyText: string;
}

export interface DiscordUserNameInput {
  username: string;
  globalName?: string | null;
  memberDisplayName?: string | null;
}

export const UNRANKED_REFRESH_COOLDOWN_MS = 15_000;
const unrankedRefreshLastAt = new Map<number, number>();

export function resetUnrankedRefreshCooldownsForTests(): void {
  unrankedRefreshLastAt.clear();
}

function pruneExpiredRefreshCooldowns(nowMs: number): void {
  if (unrankedRefreshLastAt.size <= 500) {
    return;
  }
  for (const [id, ts] of unrankedRefreshLastAt.entries()) {
    if (nowMs - ts >= UNRANKED_REFRESH_COOLDOWN_MS) {
      unrankedRefreshLastAt.delete(id);
    }
  }
  if (unrankedRefreshLastAt.size > 2_000) {
    const oldestKey = unrankedRefreshLastAt.keys().next().value;
    if (oldestKey !== undefined) {
      unrankedRefreshLastAt.delete(oldestKey);
    }
  }
}

function extractInteractionUserNameInput(
  interaction: Pick<ChatInputCommandInteraction | ButtonInteraction, "user" | "member">,
): DiscordUserNameInput {
  const member = interaction.member as GuildMember | { displayName?: string; nick?: string | null } | null;
  const memberDisplayName =
    member && typeof member === "object"
      ? ("displayName" in member && typeof member.displayName === "string"
          ? member.displayName
          : "nick" in member && typeof member.nick === "string"
            ? member.nick
            : null)
      : null;
  return {
    username: interaction.user.username,
    globalName: interaction.user.globalName ?? null,
    memberDisplayName,
  };
}

export async function loadAndProbeCommunityServers(
  ctx: BotRuntimeContext,
  gametype: UnrankedPickupGametype,
): Promise<{
  servers: ProbedCommunityServerInfo[];
  statusUnavailable: boolean;
}> {
  if (ctx.workerClient?.probeCommunityServers) {
    try {
      const probed = await ctx.workerClient.probeCommunityServers({ gametype });
      if (probed.ok) {
        return { servers: probed.servers, statusUnavailable: false };
      }
    } catch (err: unknown) {
      ctx.logger.warn("community_server_probe_client_failed", {
        gametype,
        error: serializeError(err),
      });
    }
  }

  // Graceful static fallback directly from PostgreSQL
  const rows = await ctx.db
    .select()
    .from(pickupCommunityServers)
    .where(
      and(
        eq(pickupCommunityServers.gametype, gametype),
        eq(pickupCommunityServers.isActive, true),
      ),
    )
    .orderBy(
      asc(pickupCommunityServers.sortOrder),
      asc(pickupCommunityServers.id),
    );

  const fallbackServers: ProbedCommunityServerInfo[] = rows.map((row) => ({
    id: row.id,
    gametype,
    host: row.host,
    udpPort: row.udpPort,
    connectAddress: `${row.host}:${row.udpPort}`,
    locationLabel: row.locationLabel,
    password: row.password ?? null,
    isOnline: false,
    hostname: null,
    mapName: null,
    clients: null,
    maxPlayers: null,
    activePlayers: null,
    latencyMs: null,
  }));

  return {
    servers: fallbackServers,
    statusUnavailable: fallbackServers.length > 0,
  };
}

async function resolveUnrankedDisplayNameMap(
  ctx: BotRuntimeContext,
  players: readonly Pick<PickupMatchPlayer, "discordUserId" | "discordDisplayName">[],
): Promise<Map<string, string>> {
  const slurCtx = await loadSlurContext(ctx.db);
  const map = new Map<string, string>();
  for (const p of players) {
    const sanitized = sanitizeDiscordDisplayNameSync(
      p.discordDisplayName,
      slurCtx,
    );
    map.set(p.discordUserId, sanitized.escapedDisplayName);
  }
  return map;
}

function isSendableChannel(
  channel: unknown,
): channel is TextBasedChannel & {
  send: (options: unknown) => Promise<{ id: string }>;
  messages: {
    fetch: (id: string) => Promise<{
      edit: (options: unknown) => Promise<unknown>;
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

async function loadServerInfoById(
  ctx: BotRuntimeContext,
  serverId: number | null,
): Promise<ProvisionedServerInfo | null> {
  if (!serverId) {
    return null;
  }
  const rows = await ctx.db
    .select({
      id: servers.id,
      slug: servers.slug,
      name: servers.name,
      host: servers.host,
      udpPort: servers.udpPort,
    })
    .from(servers)
    .where(eq(servers.id, serverId))
    .limit(1);
  const srv = rows[0];
  if (!srv) {
    return null;
  }
  return {
    ...srv,
    connectAddress: `${srv.host}:${srv.udpPort}`,
  };
}

export async function postCheckInMessages(
  ctx: BotRuntimeContext,
  pickup: PickupMatch,
  players: readonly PickupMatchPlayer[],
): Promise<{
  playerContexts: Map<string, ResolvedPlayerContext>;
  displayNamesByDiscordId: Map<string, string>;
}> {
  const isUnranked = isUnrankedGametype(pickup.gametype);
  let playerContexts = new Map<string, ResolvedPlayerContext>();
  let displayNamesByDiscordId = new Map<string, string>();

  if (isUnranked) {
    displayNamesByDiscordId = await resolveUnrankedDisplayNameMap(ctx, players);
  } else {
    const steamIds = players
      .map((p) => p.steamId)
      .filter((s): s is string => typeof s === "string" && s.length > 0);
    playerContexts = await resolvePlayerContexts(ctx.db, steamIds, {
      region: pickup.region,
    });
  }

  const payload = buildCheckInMessage({
    pickup,
    players,
    playerContexts,
    displayNamesByDiscordId,
  });

  await Promise.allSettled(
    pickup.originChannelsJson.map(async (origin) => {
      try {
        const channel = await ctx.client.channels
          .fetch(origin.channelId)
          .catch(() => null);
        if (isSendableChannel(channel)) {
          const sent = await channel.send(payload);
          // Merge each messageId immediately under FOR UPDATE so a fast Ready click cannot overwrite it
          await mergeOriginChannelMessageIds(
            ctx.db,
            pickup.id,
            [{ channelId: origin.channelId, messageId: sent.id }],
            { expectedStatuses: ["check_in"] },
          );
        }
      } catch (err: unknown) {
        ctx.logger.warn("checkin_post_failed", {
          pickupId: pickup.id,
          channelId: origin.channelId,
          error: serializeError(err),
        });
      }
    }),
  );

  return { playerContexts, displayNamesByDiscordId };
}

export async function editCheckInMessages(
  ctx: BotRuntimeContext,
  pickup: PickupMatch,
  players: readonly PickupMatchPlayer[],
): Promise<void> {
  const isUnranked = isUnrankedGametype(pickup.gametype);
  const playerContexts = isUnranked
    ? new Map<string, ResolvedPlayerContext>()
    : await resolvePlayerContexts(
        ctx.db,
        players
          .map((p) => p.steamId)
          .filter((s): s is string => typeof s === "string" && s.length > 0),
        { region: pickup.region },
      );
  const displayNamesByDiscordId = isUnranked
    ? await resolveUnrankedDisplayNameMap(ctx, players)
    : new Map<string, string>();

  const payload = buildCheckInMessage({
    pickup,
    players,
    playerContexts,
    displayNamesByDiscordId,
  });

  const latestRows = await ctx.db
    .select({ originChannelsJson: pickupMatches.originChannelsJson })
    .from(pickupMatches)
    .where(eq(pickupMatches.id, pickup.id))
    .limit(1);
  const originChannels =
    latestRows[0]?.originChannelsJson ?? pickup.originChannelsJson;

  await Promise.allSettled(
    originChannels.map(async (origin) => {
      if (!origin.messageId) {
        return;
      }
      try {
        const channel = await ctx.client.channels
          .fetch(origin.channelId)
          .catch(() => null);
        if (isSendableChannel(channel)) {
          const msg = await channel.messages.fetch(origin.messageId);
          await msg.edit({
            content: payload.content ?? "",
            embeds: payload.embeds,
            components: payload.components,
            allowedMentions: NO_MENTIONS,
          });
        }
      } catch {
        // Ignore deleted messages
      }
    }),
  );
}

export async function announceUnrankedPop(
  ctx: BotRuntimeContext,
  pickup: PickupMatch,
  players: readonly PickupMatchPlayer[],
): Promise<Map<string, string>> {
  const gametype: UnrankedPickupGametype =
    pickup.gametype === "unranked-bomb" ? "unranked-bomb" : "unranked-duel";
  const [{ servers: probedServers, statusUnavailable }, displayNamesByDiscordId] =
    await Promise.all([
      loadAndProbeCommunityServers(ctx, gametype),
      resolveUnrankedDisplayNameMap(ctx, players),
    ]);

  const latestRows = await ctx.db
    .select({ originChannelsJson: pickupMatches.originChannelsJson })
    .from(pickupMatches)
    .where(eq(pickupMatches.id, pickup.id))
    .limit(1);
  const originChannels =
    latestRows[0]?.originChannelsJson ?? pickup.originChannelsJson;

  const payload = buildUnrankedPoppedMessage({
    pickup: { ...pickup, originChannelsJson: originChannels },
    players,
    displayNamesByDiscordId,
    servers: probedServers,
    statusUnavailable,
    includePings: true,
  });

  const sentUpdates: Array<{ channelId: string; messageId: string }> = [];
  await Promise.allSettled(
    originChannels.map(async (origin) => {
      try {
        const channel = await ctx.client.channels
          .fetch(origin.channelId)
          .catch(() => null);
        if (isSendableChannel(channel)) {
          if (origin.messageId) {
            try {
              const oldMsg = await channel.messages.fetch(origin.messageId);
              await oldMsg.edit({
                content: "",
                embeds: payload.embeds,
                components: payload.components,
                allowedMentions: NO_MENTIONS,
              });
              await channel.send({
                content: payload.content,
                allowedMentions: payload.allowedMentions,
              });
              sentUpdates.push({
                channelId: origin.channelId,
                messageId: origin.messageId,
              });
              return;
            } catch {
              // Fall through to send fresh pop message
            }
          }
          const sent = await channel.send(payload);
          sentUpdates.push({
            channelId: origin.channelId,
            messageId: sent.id,
          });
        }
      } catch (err: unknown) {
        ctx.logger.warn("unranked_pop_post_failed", {
          pickupId: pickup.id,
          channelId: origin.channelId,
          error: serializeError(err),
        });
      }
    }),
  );

  if (sentUpdates.length > 0) {
    await mergeOriginChannelMessageIds(ctx.db, pickup.id, sentUpdates);
  }

  return displayNamesByDiscordId;
}

export async function provisionAndAnnounceMatchStart(
  ctx: BotRuntimeContext,
  params: {
    pickup: PickupMatch;
    players: readonly PickupMatchPlayer[];
    pickedMap: GameMap;
    candidateMapCount: number;
  },
): Promise<Map<string, ResolvedPlayerContext>> {
  const steamIds = params.players
    .map((p) => p.steamId)
    .filter((s): s is string => typeof s === "string" && s.length > 0);
  const playerContexts = await resolvePlayerContexts(ctx.db, steamIds, {
    region: params.pickup.region,
    mapSlug: params.pickedMap.slug,
  });

  const p0 = params.players[0]!;
  const p1 = params.players[1]!;
  const rconNames: [string, string] = [
    (p0.steamId ? playerContexts.get(p0.steamId)?.rconName : undefined) ??
      "Player 1",
    (p1.steamId ? playerContexts.get(p1.steamId)?.rconName : undefined) ??
      "Player 2",
  ];

  let provisionRes: Awaited<ReturnType<typeof provisionAndAssignServer>>;
  try {
    provisionRes = await provisionAndAssignServer(
      ctx.db,
      ctx.workerClient,
      {
        pickupId: params.pickup.id,
        region: params.pickup.region,
        mapSlug: params.pickedMap.slug,
        playerNames: rconNames,
      },
    );
  } catch (err: unknown) {
    ctx.logger.error("match_start_provision_threw", {
      pickupId: params.pickup.id,
      error: serializeError(err),
    });
    provisionRes = {
      ok: false,
      server: null,
      mapSwitched: false,
      warning: "Server assignment failed temporarily. Use Retry Server Assign shortly.",
    };
  }

  const maxRerolls = Math.min(
    MAX_REROLLS,
    Math.max(0, params.candidateMapCount - 1),
  );

  // Re-read latest origin_channels_json so any messageId written concurrently by
  // postCheckInMessages is seen and edited in place
  const latestRows = await ctx.db
    .select({ originChannelsJson: pickupMatches.originChannelsJson })
    .from(pickupMatches)
    .where(eq(pickupMatches.id, params.pickup.id))
    .limit(1);
  const originChannels =
    latestRows[0]?.originChannelsJson ?? params.pickup.originChannelsJson;

  const payload = buildMatchStartedMessage({
    pickup: {
      ...params.pickup,
      serverId: provisionRes.server?.id ?? params.pickup.serverId,
      originChannelsJson: originChannels,
    },
    players: params.players,
    playerContexts,
    pickedMap: params.pickedMap,
    maxRerolls,
    server: provisionRes.server,
    serverWarning: provisionRes.warning ?? null,
    env: ctx.env,
    includePings: true,
  });

  const sentUpdates: Array<{ channelId: string; messageId: string }> = [];
  await Promise.allSettled(
    originChannels.map(async (origin) => {
      try {
        const channel = await ctx.client.channels
          .fetch(origin.channelId)
          .catch(() => null);
        if (isSendableChannel(channel)) {
          // Clear old check-in message buttons and ping text if we transitioned from check_in
          if (origin.messageId) {
            try {
              const oldMsg = await channel.messages.fetch(origin.messageId);
              await oldMsg.edit({
                content: "",
                embeds: payload.embeds,
                components: payload.components,
                allowedMentions: { parse: [] },
              });
              // Send a fresh ping so players get notified of match start
              await channel.send({
                content: payload.content,
                allowedMentions: payload.allowedMentions,
              });
              sentUpdates.push({
                channelId: origin.channelId,
                messageId: origin.messageId,
              });
              return;
            } catch {
              // Fall through and send a fresh match embed
            }
          }
          const sent = await channel.send(payload);
          sentUpdates.push({
            channelId: origin.channelId,
            messageId: sent.id,
          });
        }
      } catch (err: unknown) {
        ctx.logger.warn("match_start_post_failed", {
          pickupId: params.pickup.id,
          channelId: origin.channelId,
          error: serializeError(err),
        });
      }
    }),
  );

  if (sentUpdates.length > 0) {
    await mergeOriginChannelMessageIds(ctx.db, params.pickup.id, sentUpdates);
  }

  return playerContexts;
}

export async function announceRepoppedPickup(
  ctx: BotRuntimeContext,
  repopped: RepoppedPickup,
): Promise<void> {
  if (repopped.outcome === "check_in") {
    await postCheckInMessages(ctx, repopped.pickup, repopped.players);
  } else if (repopped.outcome === "unranked_popped") {
    await announceUnrankedPop(ctx, repopped.pickup, repopped.players);
  } else {
    await provisionAndAnnounceMatchStart(ctx, {
      pickup: repopped.pickup,
      players: repopped.players,
      pickedMap: repopped.pickedMap,
      candidateMapCount: repopped.candidateMapCount,
    });
  }
}

async function editActiveMatchEmbeds(
  ctx: BotRuntimeContext,
  params: {
    pickup: PickupMatch;
    players: readonly PickupMatchPlayer[];
    pickedMap: Pick<GameMap, "slug" | "displayName" | "thumbnailR2Key">;
    maxRerolls: number;
    server: ProvisionedServerInfo | null;
    serverWarning?: string | null;
  },
): Promise<void> {
  const steamIds = params.players
    .map((p) => p.steamId)
    .filter((s): s is string => typeof s === "string" && s.length > 0);
  const playerContexts = await resolvePlayerContexts(ctx.db, steamIds, {
    region: params.pickup.region,
    mapSlug: params.pickedMap.slug,
  });

  const payload = buildMatchStartedMessage({
    pickup: params.pickup,
    players: params.players,
    playerContexts,
    pickedMap: params.pickedMap,
    maxRerolls: params.maxRerolls,
    server: params.server,
    serverWarning: params.serverWarning,
    env: ctx.env,
    includePings: false,
  });

  const editPayload: MessageEditOptions = {
    embeds: payload.embeds,
    components: payload.components,
    allowedMentions: { parse: [] },
  };

  await Promise.allSettled(
    params.pickup.originChannelsJson.map(async (origin) => {
      if (!origin.messageId) {
        return;
      }
      try {
        const channel = await ctx.client.channels
          .fetch(origin.channelId)
          .catch(() => null);
        if (isSendableChannel(channel)) {
          const msg = await channel.messages.fetch(origin.messageId);
          await msg.edit(editPayload);
        }
      } catch {
        // Ignore deleted messages
      }
    }),
  );
}

function hasExplicitDefaultPoolToken(rawInput: string): boolean {
  const tokens = rawInput
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  return tokens.length > 0 && tokens[tokens.length - 1] === "default";
}

export async function executeJoinQueueAction(
  ctx: BotRuntimeContext,
  params: {
    discordUserId: string;
    guildId: string;
    channelId: string;
    rawQueueInput: string;
    discordDisplayName?: string | null;
    discordUser?: DiscordUserNameInput;
  },
): Promise<QueueActionResult> {
  const [chCtx, linkRows] = await Promise.all([
    resolveChannelContext(ctx.db, params.guildId, params.channelId),
    ctx.db
      .select({
        steamId: discordLinks.steamId,
        discordUsername: discordLinks.discordUsername,
      })
      .from(discordLinks)
      .where(eq(discordLinks.discordUserId, params.discordUserId))
      .limit(1),
  ]);

  if (chCtx.mode === "feed") {
    return {
      ok: false,
      ephemeral: true,
      replyText:
        "This channel is configured as a Ranked Match Feed only. Join queues in a pickup channel.",
    };
  }

  const link = linkRows[0];
  const rawDisplayName =
    params.discordDisplayName ??
    (params.discordUser
      ? captureDiscordDisplayName({
          scopeLabel: chCtx.scopeLabel,
          ...params.discordUser,
        })
      : null);

  const regionPrefs =
    link &&
    queueInputNeedsDefaultRegion(params.rawQueueInput, chCtx.allowedGametypes)
      ? await resolvePlayerRegionPreferences(ctx.db, link.steamId, {
          allowedRegions: chCtx.allowedRegions,
        })
      : { playerDefaultRegion: null, playerMostPlayedRegions: [] };

  const parsed = parseQueueSpec(params.rawQueueInput, {
    playerDefaultRegion: regionPrefs.playerDefaultRegion,
    playerMostPlayedRegions: regionPrefs.playerMostPlayedRegions,
    serverDefaultRegion: chCtx.serverConfig?.defaultRegion ?? null,
    allowedRegions: chCtx.allowedRegions,
    allowedGametypes: chCtx.allowedGametypes,
  });

  if (!parsed.ok) {
    return { ok: false, ephemeral: true, replyText: parsed.error };
  }

  const gametype = parsed.spec.gametype;
  const isUnranked = isUnrankedGametype(gametype);

  if (!isUnranked && !link) {
    return {
      ok: false,
      ephemeral: true,
      replyText: [
        "Link your Warfork Ranked Steam account before joining a Ranked Duel pickup queue:",
        `1. Sign in at ${ctx.env.publicSiteUrl}/profile`,
        "2. Copy your verification code (`WFR-XXXX-XXXX`)",
        "3. Run `/link code:<WFR-XXXX-XXXX>`",
      ].join("\n"),
    };
  }

  let targetMappoolSlug: string | null = null;
  if (!isUnranked) {
    const lockRes = applyChannelMappoolLock({
      parsedMappoolSlug: parsed.spec.mappoolSlug,
      explicitDefaultPool: hasExplicitDefaultPoolToken(params.rawQueueInput),
      effectiveLockedMappool: chCtx.effectiveLockedMappool,
    });
    if (!lockRes.ok) {
      return { ok: false, ephemeral: true, replyText: lockRes.error };
    }
    targetMappoolSlug = lockRes.mappoolSlug;
  }

  const joinRes = await joinQueue(ctx.db, {
    discordUserId: params.discordUserId,
    guildId: params.guildId,
    channelId: params.channelId,
    poolScope: chCtx.poolScope,
    gametype,
    region: parsed.spec.region,
    mappoolSlug: targetMappoolSlug,
    discordDisplayName: rawDisplayName,
  });

  if (!joinRes.ok) {
    const errors: Record<typeof joinRes.code, string> = {
      not_linked: `Link your Steam account at ${ctx.env.publicSiteUrl}/profile and run \`/link\` first.`,
      banned: BANNED_PLAYER_NOTICE,
      already_in_match: `You are already in Pickup **#${joinRes.pickupId}**. Finish or \`/cancel\` it before queueing again.`,
      invalid_mappool: `Mappool \`${targetMappoolSlug}\` was not found or is inactive.`,
      no_active_maps: "No active Duel maps are currently configured for this queue.",
    };
    return { ok: false, ephemeral: true, replyText: errors[joinRes.code] };
  }

  const queueLabel = formatQueueLabel(
    parsed.spec.region,
    targetMappoolSlug,
    gametype,
  );
  const escapedQueueLabel = escapeDiscordMarkdown(queueLabel);

  if (joinRes.outcome === "queued" || joinRes.outcome === "already_queued") {
    const expUnix = Math.floor(joinRes.expiresAt.getTime() / 1000);
    await ctx.stickyPanels.scheduleRefreshForScopes(joinRes.affectedScopes);

    if (isUnranked) {
      const sanitized = await resolveSanitizedDiscordDisplayName(
        ctx.db,
        rawDisplayName,
      );
      if (joinRes.outcome === "already_queued") {
        return {
          ok: true,
          ephemeral: true,
          replyText: `🔄 You're already in **${escapedQueueLabel}** — refreshed your spot (expires <t:${expUnix}:R>).`,
        };
      }
      return {
        ok: true,
        ephemeral: false,
        replyText: `✅ **${sanitized.escapedDisplayName}** joined **${escapedQueueLabel}** (${joinRes.queueSize}/${joinRes.requiredPlayers}) · Expires <t:${expUnix}:R>.`,
      };
    }

    const steamId = joinRes.steamId!;
    const contexts = await resolvePlayerContexts(ctx.db, [steamId], {
      region: joinRes.region,
      discordUsernames: new Map([[steamId, link?.discordUsername ?? null]]),
    });
    const pCtx = contexts.get(steamId);
    const playerName = pCtx?.escapedDisplayName ?? "Player";
    const badge = pCtx?.regionalBadge ?? "Unranked";

    if (joinRes.outcome === "already_queued") {
      return {
        ok: true,
        ephemeral: true,
        replyText: `🔄 You're already in **${escapedQueueLabel}** — refreshed your spot (${badge}, expires <t:${expUnix}:R>).`,
      };
    }

    return {
      ok: true,
      ephemeral: false,
      replyText: `✅ **${playerName}** joined **${escapedQueueLabel}** (${joinRes.queueSize}/${joinRes.requiredPlayers}) — Rating: **${badge}** · Expires <t:${expUnix}:R>.`,
    };
  }

  if (joinRes.outcome === "check_in") {
    const { playerContexts, displayNamesByDiscordId } =
      await postCheckInMessages(ctx, joinRes.pickup, joinRes.players);
    await ctx.stickyPanels.scheduleRefreshForScopes(joinRes.affectedScopes);
    const playerName = isUnranked
      ? (displayNamesByDiscordId.get(params.discordUserId) ?? "Player")
      : ((link ? playerContexts.get(link.steamId)?.escapedDisplayName : null) ??
        "Player");
    return {
      ok: true,
      ephemeral: false,
      replyText: `🔔 **${playerName}** joined **${escapedQueueLabel}** (${joinRes.players.length}/${joinRes.players.length}) — waiting for check-in on Pickup **#${joinRes.pickup.id}**.`,
    };
  }

  if (joinRes.outcome === "unranked_popped") {
    const displayNamesByDiscordId = await announceUnrankedPop(
      ctx,
      joinRes.pickup,
      joinRes.players,
    );
    await ctx.stickyPanels.scheduleRefreshForScopes(joinRes.affectedScopes);
    const playerName =
      displayNamesByDiscordId.get(params.discordUserId) ?? "Player";
    return {
      ok: true,
      ephemeral: false,
      replyText: `🎮 **${playerName}** joined **${escapedQueueLabel}** (${joinRes.players.length}/${joinRes.players.length}) — Pickup **#${joinRes.pickup.id}** is ready!`,
    };
  }

  if (joinRes.outcome === "started") {
    const contexts = await provisionAndAnnounceMatchStart(ctx, {
      pickup: joinRes.pickup,
      players: joinRes.players,
      pickedMap: joinRes.pickedMap,
      candidateMapCount: joinRes.candidateMapCount,
    });
    await ctx.stickyPanels.scheduleRefreshForScopes(joinRes.affectedScopes);
    const playerName =
      (link ? contexts.get(link.steamId)?.escapedDisplayName : null) ?? "Player";

    return {
      ok: true,
      ephemeral: false,
      replyText: `🎮 **${playerName}** joined **${escapedQueueLabel}** (2/2) — Pickup **#${joinRes.pickup.id}** started on **${escapeDiscordMarkdown(joinRes.pickedMap.displayName)}**!`,
    };
  }

  return { ok: false, ephemeral: true, replyText: "Unexpected queue state." };
}

export async function executeRemoveQueueAction(
  ctx: BotRuntimeContext,
  params: {
    discordUserId: string;
    guildId: string;
    channelId: string;
    rawQueueInput: string;
    discordDisplayName?: string | null;
    discordUser?: DiscordUserNameInput;
  },
): Promise<QueueActionResult> {
  const trimmed = params.rawQueueInput.trim();
  let gametype: PickupGametype | undefined;
  let region: string | undefined;
  let mappoolSlug: string | null | undefined;
  let matchMappoolExactly = false;
  let poolScope: string | undefined;
  let scopeLabel: "global" | "private" = "global";

  if (trimmed.length > 0) {
    const chCtx = await resolveChannelContext(
      ctx.db,
      params.guildId,
      params.channelId,
    );
    scopeLabel = chCtx.scopeLabel;
    const needsDefault = queueInputNeedsDefaultRegion(
      trimmed,
      chCtx.allowedGametypes,
    );
    const linkRows = needsDefault
      ? await ctx.db
          .select({ steamId: discordLinks.steamId })
          .from(discordLinks)
          .where(eq(discordLinks.discordUserId, params.discordUserId))
          .limit(1)
      : [];

    const regionPrefs =
      needsDefault && linkRows[0]
        ? await resolvePlayerRegionPreferences(ctx.db, linkRows[0].steamId, {
            allowedRegions: chCtx.allowedRegions,
          })
        : { playerDefaultRegion: null, playerMostPlayedRegions: [] };

    const parsed = parseQueueSpec(trimmed, {
      playerDefaultRegion: regionPrefs.playerDefaultRegion,
      playerMostPlayedRegions: regionPrefs.playerMostPlayedRegions,
      serverDefaultRegion: chCtx.serverConfig?.defaultRegion ?? null,
      allowedRegions: chCtx.allowedRegions,
      allowedGametypes: chCtx.allowedGametypes,
    });
    if (!parsed.ok) {
      return { ok: false, ephemeral: true, replyText: parsed.error };
    }

    poolScope = chCtx.poolScope;
    gametype = parsed.spec.gametype;
    region = parsed.spec.region;

    if (!isUnrankedGametype(parsed.spec.gametype)) {
      const explicitDefaultPool = hasExplicitDefaultPoolToken(trimmed);
      const lockRes = applyChannelMappoolLock({
        parsedMappoolSlug: parsed.spec.mappoolSlug,
        explicitDefaultPool,
        effectiveLockedMappool: chCtx.effectiveLockedMappool,
      });
      if (!lockRes.ok) {
        return { ok: false, ephemeral: true, replyText: lockRes.error };
      }

      mappoolSlug = lockRes.mappoolSlug;
      matchMappoolExactly =
        lockRes.mappoolSlug !== null ||
        explicitDefaultPool ||
        Boolean(chCtx.effectiveLockedMappool);
    }
  }

  const res = await removeFromQueue(ctx.db, {
    discordUserId: params.discordUserId,
    poolScope,
    gametype,
    region,
    mappoolSlug,
    matchMappoolExactly,
  });

  if (res.affectedScopes.length > 0) {
    await ctx.stickyPanels.scheduleRefreshForScopes(res.affectedScopes);
  }

  if (res.removedCount === 0) {
    return {
      ok: true,
      ephemeral: true,
      replyText: "You are not currently in any matching pickup queue.",
    };
  }

  const allUnranked =
    res.removedQueues.length > 0 &&
    res.removedQueues.every((q) => isUnrankedGametype(q.gametype));

  let playerName: string;
  if (!allUnranked && res.steamId) {
    const contexts = await resolvePlayerContexts(ctx.db, [res.steamId]);
    playerName = contexts.get(res.steamId)?.escapedDisplayName ?? "Player";
  } else {
    const fallbackRaw =
      params.discordDisplayName ??
      res.discordDisplayName ??
      (params.discordUser
        ? captureDiscordDisplayName({
            scopeLabel,
            ...params.discordUser,
          })
        : "Player");
    const sanitized = await resolveSanitizedDiscordDisplayName(
      ctx.db,
      fallbackRaw,
    );
    playerName = sanitized.escapedDisplayName;
  }

  const queueLabels =
    res.removedQueues.length > 0
      ? res.removedQueues
          .map(
            (q) =>
              `**${escapeDiscordMarkdown(formatQueueLabel(q.region, q.mappoolSlug, q.gametype))}**`,
          )
          .join(", ")
      : `${res.removedCount} pickup queue(s)`;

  return {
    ok: true,
    ephemeral: false,
    replyText: `👋 **${playerName}** left ${queueLabels}.`,
  };
}

export async function handleAddCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  if (!interaction.guildId) {
    await interaction.reply({
      content: "`/add` can only be used inside a Discord server.",
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  await interaction.deferReply();

  const gametypeOpt = interaction.options.getString("gametype")?.trim() ?? "";
  const regionOpt = interaction.options.getString("region")?.trim() ?? "";
  const poolOpt = interaction.options.getString("pool")?.trim() ?? "";
  const rawQueueInput = [gametypeOpt, regionOpt, poolOpt]
    .filter(Boolean)
    .join(" ");

  const res = await executeJoinQueueAction(ctx, {
    discordUserId: interaction.user.id,
    guildId: interaction.guildId,
    channelId: interaction.channelId,
    rawQueueInput,
    discordUser: extractInteractionUserNameInput(interaction),
  });

  await sendDeferredInteractionReply(interaction, {
    content: res.replyText,
    ephemeral: res.ephemeral,
    allowedMentions: NO_MENTIONS,
  });
}

export async function handleRemoveCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  if (!interaction.guildId) {
    await interaction.reply({
      content: "`/remove` can only be used inside a Discord server.",
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  await interaction.deferReply();

  const gametypeOpt = interaction.options.getString("gametype")?.trim() ?? "";
  const regionOpt = interaction.options.getString("region")?.trim() ?? "";
  const poolOpt = interaction.options.getString("pool")?.trim() ?? "";
  const rawQueueInput = [gametypeOpt, regionOpt, poolOpt]
    .filter(Boolean)
    .join(" ");

  const res = await executeRemoveQueueAction(ctx, {
    discordUserId: interaction.user.id,
    guildId: interaction.guildId,
    channelId: interaction.channelId,
    rawQueueInput,
    discordUser: extractInteractionUserNameInput(interaction),
  });

  await sendDeferredInteractionReply(interaction, {
    content: res.replyText,
    ephemeral: res.ephemeral,
    allowedMentions: NO_MENTIONS,
  });
}

export async function handleWhoCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  if (!interaction.guildId) {
    await interaction.reply({
      content: "`/who` can only be used inside a Discord server.",
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const rawGametype = interaction.options.getString("gametype");
  const gametypeFilter: PickupGametype | null =
    rawGametype && isSupportedPickupGametype(rawGametype) ? rawGametype : null;

  const rawRegion = interaction.options.getString("region");
  const regionFilter = rawRegion ? normalizeRegionSlug(rawRegion) : null;
  if (rawRegion && !regionFilter) {
    await interaction.reply({
      content: `Unrecognized region "${sanitizeEchoInput(rawRegion, 32)}".`,
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  if (gametypeFilter && isUnrankedGametype(gametypeFilter) && regionFilter) {
    await interaction.reply({
      content: `**${formatQueueLabel("any", null, gametypeFilter)}** is region-agnostic — omit the \`region\` filter.`,
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  await interaction.deferReply();

  const chCtx = await resolveChannelContext(
    ctx.db,
    interaction.guildId,
    interaction.channelId,
  );

  const snapshot = await loadScopeSnapshot(ctx.db, {
    poolScope: chCtx.poolScope,
    allowedGametypes: chCtx.allowedGametypes,
    gametypeFilter,
    regionFilter,
    allowedRegions: chCtx.allowedRegions,
    lockedMappool: chCtx.effectiveLockedMappool,
  });

  const showDuelMappoolLock = gametypeFilter
    ? gametypeFilter === "duel"
    : chCtx.allowedGametypes.includes("duel");

  const embed = buildWhoEmbed({
    scopeLabel: chCtx.scopeLabel,
    gametypeFilter,
    regionFilter,
    buckets: snapshot.buckets,
    activeMatches: snapshot.activeMatches,
    ...(showDuelMappoolLock
      ? {
          lockedMappool: chCtx.effectiveLockedMappool,
          lockedMappoolDisplayName: chCtx.lockedMappoolDisplayName,
          configuredLockedMappool: chCtx.configuredLockedMappool,
          lockedMappoolFallback: chCtx.lockedMappoolFallback,
        }
      : {}),
  });

  await interaction.editReply({
    embeds: [embed],
    allowedMentions: NO_MENTIONS,
  });
}

export async function handleExpireCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const minutes = interaction.options.getInteger("minutes", true);
  const res = await updateUserExpireMinutes(
    ctx.db,
    interaction.user.id,
    minutes,
  );

  await interaction.editReply({
    content: `✅ Set your queue auto-expiry to **${res.expireMinutes} minutes**${
      res.updatedQueues > 0
        ? ` and updated ${res.updatedQueues} active queue entry(s).`
        : "."
    }`,
    allowedMentions: NO_MENTIONS,
  });
}

export async function handleAutoReadyCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const enabled = interaction.options.getBoolean("enabled", true);
  await updateUserAutoReady(ctx.db, interaction.user.id, enabled);

  await interaction.editReply({
    content: enabled
      ? "✅ **Auto-ready enabled.** Your pickups will start immediately even if you have been waiting longer than 2 minutes."
      : "✅ **Auto-ready disabled.** You will receive a 60-second check-in prompt if a pickup pops after 2+ minutes of waiting.",
    allowedMentions: NO_MENTIONS,
  });
}

export async function executeCancelAction(
  ctx: BotRuntimeContext,
  params: {
    discordUserId: string;
    pickupId?: number;
    mode: "toggle" | "set";
  },
): Promise<{ ok: boolean; replyText: string }> {
  const res = await voteCancelPickup(ctx.db, {
    discordUserId: params.discordUserId,
    pickupId: params.pickupId,
    mode: params.mode,
  });

  if (!res.ok) {
    const errors: Record<typeof res.code, string> = {
      not_found: "You are not currently in an active pickup match.",
      not_active: "That pickup match is no longer active.",
      not_participant: "Only match participants can vote to cancel this pickup.",
    };
    return { ok: false, replyText: errors[res.code] };
  }

  if (res.cancelled) {
    const label = formatQueueLabel(
      res.pickup.region,
      res.pickup.mappoolSlug,
      res.pickup.gametype,
    );
    const detail =
      res.reason === "check_in_declined"
        ? `<@${params.discordUserId}> declined check-in (no cooldown).${
            res.restoredPlayers && res.restoredPlayers.length > 0
              ? ` ${res.restoredPlayers.map((p) => `<@${p.discordUserId}>`).join(", ")} returned to **${escapeDiscordMarkdown(label)}**.`
              : ""
          }`
        : "Both players mutually agreed to cancel this pickup match.";

    await updateOriginMessages(
      ctx.client,
      res.pickup.originChannelsJson,
      buildMatchEndedEdit({
        pickup: res.pickup,
        headline:
          res.reason === "check_in_declined"
            ? "Check-In Declined"
            : "Cancelled",
        detail,
      }),
      `❌ **Pickup #${res.pickup.id}** cancelled. ${detail}`,
      res.players.map((p) => p.discordUserId),
    );
    for (const repopped of res.repoppedPickups ?? []) {
      await announceRepoppedPickup(ctx, repopped);
    }
    await ctx.stickyPanels.scheduleRefreshForScopes(
      res.affectedScopes ?? [res.pickup.poolScope],
    );

    return {
      ok: true,
      replyText: `✅ Pickup **#${res.pickup.id}** has been cancelled.`,
    };
  }

  // Update Cancel Match (x/2) button on active embeds
  if (res.pickup.pickedMapSlug) {
    const [mapRows, candidateInfo, serverInfo] = await Promise.all([
      ctx.db
        .select()
        .from(maps)
        .where(eq(maps.slug, res.pickup.pickedMapSlug))
        .limit(1),
      loadCandidateDuelMaps(ctx.db, res.pickup.mappoolSlug),
      loadServerInfoById(ctx, res.pickup.serverId),
    ]);
    const pickedMap = mapRows[0];
    if (pickedMap) {
      const maxRerolls = Math.min(
        MAX_REROLLS,
        Math.max(0, candidateInfo.maps.length - 1),
      );
      await editActiveMatchEmbeds(ctx, {
        pickup: res.pickup,
        players: res.players,
        pickedMap,
        maxRerolls,
        server: serverInfo,
      });
    }
  }

  return {
    ok: true,
    replyText: res.voted
      ? `🗳️ Cancel vote recorded (${res.votes}/2) for Pickup **#${res.pickup.id}**. Waiting for the other player to confirm.`
      : `🗳️ Removed your cancel vote (${res.votes}/2) for Pickup **#${res.pickup.id}**.`,
  };
}

export async function handleCancelCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const res = await executeCancelAction(ctx, {
    discordUserId: interaction.user.id,
    mode: "set",
  });
  await interaction.editReply({
    content: res.replyText,
    allowedMentions: NO_MENTIONS,
  });
}

export async function handlePickupButtonInteraction(
  interaction: ButtonInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  const parts = interaction.customId.split(":");
  if (parts[0] !== "wfr") {
    return;
  }

  // Sticky panel buttons: wfr:panel:join:<region>:<pool|_> | wfr:panel:join_unranked:<gametype> | wfr:panel:leave
  if (parts[1] === "panel") {
    if (!interaction.guildId) {
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const discordUser = extractInteractionUserNameInput(interaction);

    if (parts[2] === "leave") {
      const res = await executeRemoveQueueAction(ctx, {
        discordUserId: interaction.user.id,
        guildId: interaction.guildId,
        channelId: interaction.channelId,
        rawQueueInput: "",
        discordUser,
      });
      await interaction.editReply({
        content: res.replyText,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (parts[2] === "join_unranked" && parts[3] && isUnrankedGametype(parts[3])) {
      const res = await executeJoinQueueAction(ctx, {
        discordUserId: interaction.user.id,
        guildId: interaction.guildId,
        channelId: interaction.channelId,
        rawQueueInput: parts[3],
        discordUser,
      });
      await interaction.editReply({
        content: res.replyText,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (parts[2] === "join" && parts[3]) {
      const region = parts[3];
      const pool = parts[4] && parts[4] !== "_" ? parts[4] : "";
      const rawQueueInput = ["duel", region, pool].filter(Boolean).join(" ");
      const res = await executeJoinQueueAction(ctx, {
        discordUserId: interaction.user.id,
        guildId: interaction.guildId,
        channelId: interaction.channelId,
        rawQueueInput,
        discordUser,
      });
      await interaction.editReply({
        content: res.replyText,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }
    return;
  }

  // Unranked pop refresh button: wfr:unranked:refresh_servers:<pickupId>
  if (parts[1] === "unranked" && parts[2] === "refresh_servers" && parts[3]) {
    const pickupId = Number.parseInt(parts[3], 10);
    if (!Number.isSafeInteger(pickupId) || pickupId <= 0) {
      return;
    }

    const nowMs = Date.now();
    pruneExpiredRefreshCooldowns(nowMs);
    const previousLastAt = unrankedRefreshLastAt.get(pickupId);
    if (
      previousLastAt !== undefined &&
      nowMs - previousLastAt < UNRANKED_REFRESH_COOLDOWN_MS
    ) {
      const remainingSec = Math.max(
        1,
        Math.ceil(
          (UNRANKED_REFRESH_COOLDOWN_MS - (nowMs - previousLastAt)) / 1000,
        ),
      );
      await interaction.reply({
        content: `⏳ Server status was just refreshed. Try again in **${remainingSec}s**.`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    // Claim cooldown synchronously before any await to prevent concurrent-click stampedes
    unrankedRefreshLastAt.set(pickupId, nowMs);
    const rollbackCooldown = () => {
      if (unrankedRefreshLastAt.get(pickupId) !== nowMs) {
        return;
      }
      if (previousLastAt === undefined) {
        unrankedRefreshLastAt.delete(pickupId);
      } else {
        unrankedRefreshLastAt.set(pickupId, previousLastAt);
      }
    };

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const pickupRows = await ctx.db
      .select()
      .from(pickupMatches)
      .where(eq(pickupMatches.id, pickupId))
      .limit(1);
    const pickup = pickupRows[0];
    if (!pickup || !isUnrankedGametype(pickup.gametype)) {
      rollbackCooldown();
      await interaction.editReply({
        content: `Unranked Pickup #${pickupId} was not found.`,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (
      pickup.originChannelsJson.length > 0 &&
      !pickup.originChannelsJson.some(
        (o) => o.channelId === interaction.channelId,
      )
    ) {
      rollbackCooldown();
      await interaction.editReply({
        content: "This refresh button does not belong to this channel.",
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const playerRows = await ctx.db
      .select()
      .from(pickupMatchPlayers)
      .where(eq(pickupMatchPlayers.pickupMatchId, pickupId))
      .orderBy(
        asc(pickupMatchPlayers.teamIndex),
        asc(pickupMatchPlayers.queueJoinedAt),
        asc(pickupMatchPlayers.discordUserId),
      );

    const [{ servers: probedServers, statusUnavailable }, displayNamesByDiscordId] =
      await Promise.all([
        loadAndProbeCommunityServers(ctx, pickup.gametype),
        resolveUnrankedDisplayNameMap(ctx, playerRows),
      ]);

    const payload = buildUnrankedPoppedMessage({
      pickup,
      players: playerRows,
      displayNamesByDiscordId,
      servers: probedServers,
      statusUnavailable,
      includePings: false,
    });

    let editSucceeded = true;
    try {
      await interaction.message.edit({
        embeds: payload.embeds,
        components: payload.components,
        allowedMentions: NO_MENTIONS,
      });
    } catch (err: unknown) {
      editSucceeded = false;
      ctx.logger.warn("unranked_refresh_edit_failed", {
        pickupId,
        error: serializeError(err),
      });
    }

    await interaction.editReply({
      content: !editSucceeded
        ? "⚠️ Live server status was probed, but the message could not be updated."
        : statusUnavailable
          ? "⚠️ Live server status is temporarily unavailable — showing configured addresses."
          : "✅ Refreshed live community server status.",
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  // Check-in buttons: wfr:checkin:ready:<pickupId> | wfr:checkin:decline:<pickupId>
  if (parts[1] === "checkin" && parts[3]) {
    const pickupId = Number.parseInt(parts[3], 10);
    if (!Number.isSafeInteger(pickupId) || pickupId <= 0) {
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    if (parts[2] === "ready") {
      const res = await confirmCheckInReady(
        ctx.db,
        pickupId,
        interaction.user.id,
      );
      if (!res.ok) {
        const msgs: Record<typeof res.code, string> = {
          not_found: `Pickup #${pickupId} was not found.`,
          not_in_check_in: `Pickup #${pickupId} is no longer in check-in.`,
          check_in_expired: `Check-in for Pickup #${pickupId} has expired.`,
          not_participant: "Only matched players can click Ready.",
          already_ready: "You are already marked Ready!",
          no_active_maps: "No active Duel maps are configured.",
        };
        await interaction.editReply({
          content: msgs[res.code],
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      if (res.outcome === "unranked_popped") {
        await announceUnrankedPop(ctx, res.pickup, res.players);
        await ctx.stickyPanels.scheduleRefreshForScopes([res.pickup.poolScope]);
        const label = formatQueueLabel(
          res.pickup.region,
          res.pickup.mappoolSlug,
          res.pickup.gametype,
        );
        await interaction.editReply({
          content: `✅ Ready confirmed! **${escapeDiscordMarkdown(label)}** Pickup **#${res.pickup.id}** is live!`,
          allowedMentions: NO_MENTIONS,
        });
      } else if (res.outcome === "started") {
        await provisionAndAnnounceMatchStart(ctx, {
          pickup: res.pickup,
          players: res.players,
          pickedMap: res.pickedMap,
          candidateMapCount: res.candidateMapCount,
        });
        await ctx.stickyPanels.scheduleRefreshForScopes([res.pickup.poolScope]);
        await interaction.editReply({
          content: `✅ Ready confirmed! Pickup **#${res.pickup.id}** started on **${escapeDiscordMarkdown(res.pickedMap.displayName)}**.`,
          allowedMentions: NO_MENTIONS,
        });
      } else {
        await editCheckInMessages(ctx, res.pickup, res.players);
        const readyCount = res.players.filter((p) => p.isReady).length;
        await interaction.editReply({
          content: `✅ Marked Ready! (${readyCount}/${res.players.length} ready — waiting for remaining player(s).)`,
          allowedMentions: NO_MENTIONS,
        });
      }
      return;
    }

    if (parts[2] === "decline") {
      const res = await cancelCheckIn(ctx.db, pickupId, {
        reason: "check_in_declined",
        decliningDiscordUserId: interaction.user.id,
      });
      if (!res.ok) {
        await interaction.editReply({
          content:
            res.code === "not_participant"
              ? "Only matched players can decline this check-in."
              : `Pickup #${pickupId} is no longer in check-in.`,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      const label = formatQueueLabel(
        res.pickup.region,
        res.pickup.mappoolSlug,
        res.pickup.gametype,
      );
      const restored = res.restoredPlayers
        .map((p) => `<@${p.discordUserId}>`)
        .join(", ");
      const detail = `<@${interaction.user.id}> declined check-in (no cooldown).${
        restored ? ` ${restored} returned to **${escapeDiscordMarkdown(label)}**.` : ""
      }`;

      await updateOriginMessages(
        ctx.client,
        res.pickup.originChannelsJson,
        buildMatchEndedEdit({
          pickup: res.pickup,
          headline: "Check-In Declined",
          detail,
        }),
        `❌ **Pickup #${res.pickup.id}** check-in declined. ${detail}`,
        res.restoredPlayers.map((p) => p.discordUserId),
      );
      for (const repopped of res.repoppedPickups) {
        await announceRepoppedPickup(ctx, repopped);
      }
      await ctx.stickyPanels.scheduleRefreshForScopes(res.affectedScopes);

      await interaction.editReply({
        content: "✅ Declined check-in and left the queue (no cooldown).",
        allowedMentions: NO_MENTIONS,
      });
      return;
    }
    return;
  }

  // Active match buttons: wfr:match:reroll:<id> | wfr:match:cancel:<id> | wfr:match:retry_server:<id>
  if (parts[1] === "match" && parts[3]) {
    const pickupId = Number.parseInt(parts[3], 10);
    if (!Number.isSafeInteger(pickupId) || pickupId <= 0) {
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    if (parts[2] === "cancel") {
      const res = await executeCancelAction(ctx, {
        discordUserId: interaction.user.id,
        pickupId,
        mode: "toggle",
      });
      await interaction.editReply({
        content: res.replyText,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (parts[2] === "reroll") {
      const res = await toggleMapRerollVote(
        ctx.db,
        pickupId,
        interaction.user.id,
      );
      if (!res.ok) {
        const msgs: Record<typeof res.code, string> = {
          not_found: `Pickup #${pickupId} was not found.`,
          not_active: `Pickup #${pickupId} is no longer active.`,
          not_participant: "Only match participants can vote to reroll the map.",
          reroll_limit_reached: `Maximum map rerolls (${res.maxRerolls ?? MAX_REROLLS}) reached for this pickup.`,
          no_maps_remaining: "No other maps remain in this queue's mappool.",
        };
        await interaction.editReply({
          content: msgs[res.code],
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      if (!res.rerolled) {
        if (res.pickup.pickedMapSlug) {
          const [mapRows, serverInfo] = await Promise.all([
            ctx.db
              .select()
              .from(maps)
              .where(eq(maps.slug, res.pickup.pickedMapSlug))
              .limit(1),
            loadServerInfoById(ctx, res.pickup.serverId),
          ]);
          if (mapRows[0]) {
            await editActiveMatchEmbeds(ctx, {
              pickup: res.pickup,
              players: res.players,
              pickedMap: mapRows[0],
              maxRerolls: res.maxRerolls,
              server: serverInfo,
            });
          }
        }
        await interaction.editReply({
          content: res.voted
            ? `🎲 Map reroll vote recorded (${res.votes}/2). Waiting for the other player.`
            : `🎲 Removed your map reroll vote (${res.votes}/2).`,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      // Mutual reroll succeeded! Serialize RCON + embed updates per pickupId (S7-06).
      let serverWarning: string | null = null;
      await withPickupServerLock(res.pickup.id, async () => {
        const freshRows = await ctx.db
          .select()
          .from(pickupMatches)
          .where(eq(pickupMatches.id, res.pickup.id))
          .limit(1);
        const latestPickup = freshRows[0] ?? res.pickup;
        if (latestPickup.pickedMapSlug !== res.newMap.slug) {
          // A newer reroll already superseded this map; skip stale RCON/embed overwrite.
          return;
        }
        let serverInfo = await loadServerInfoById(ctx, latestPickup.serverId);
        if (latestPickup.serverId !== null) {
          const steamIds = res.players
            .map((p) => p.steamId)
            .filter((s): s is string => typeof s === "string" && s.length > 0);
          const playerContexts = await resolvePlayerContexts(ctx.db, steamIds, {
            region: latestPickup.region,
          });
          const p0 = res.players[0]!;
          const p1 = res.players[1]!;
          const rerollRes = await ctx.workerClient.rerollServer({
            pickupId: latestPickup.id,
            serverId: latestPickup.serverId,
            mapSlug: res.newMap.slug,
            playerNames: [
              (p0.steamId ? playerContexts.get(p0.steamId)?.rconName : undefined) ??
                "Player 1",
              (p1.steamId ? playerContexts.get(p1.steamId)?.rconName : undefined) ??
                "Player 2",
            ],
          });
          if (rerollRes.server) {
            serverInfo = rerollRes.server;
          }
          if (rerollRes.warning) {
            serverWarning = rerollRes.warning;
          }
        }

        await editActiveMatchEmbeds(ctx, {
          pickup: latestPickup,
          players: res.players,
          pickedMap: res.newMap,
          maxRerolls: res.maxRerolls,
          server: serverInfo,
          serverWarning,
        });
      });

      for (const origin of res.pickup.originChannelsJson) {
        try {
          const channel = await ctx.client.channels
            .fetch(origin.channelId)
            .catch(() => null);
          if (isSendableChannel(channel)) {
            await channel.send({
              content: `🎲 **Pickup #${res.pickup.id}** map rerolled (${res.rerollCount}/${res.maxRerolls}) to **${escapeDiscordMarkdown(res.newMap.displayName)}** (\`${res.newMap.slug}\`)${
                serverWarning
                  ? ` — ⚠️ ${escapeDiscordMarkdown(serverWarning)}`
                  : ""
              }.`,
              allowedMentions: NO_MENTIONS,
            });
          }
        } catch {
          // Best-effort notice
        }
      }

      await ctx.stickyPanels.scheduleRefreshForScopes([res.pickup.poolScope]);

      await interaction.editReply({
        content: `🎲 Map rerolled to **${escapeDiscordMarkdown(res.newMap.displayName)}** (\`${res.newMap.slug}\`)!`,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (parts[2] === "retry_server") {
      const pickupRows = await ctx.db
        .select()
        .from(pickupMatches)
        .where(eq(pickupMatches.id, pickupId))
        .limit(1);
      const pickup = pickupRows[0];
      if (!pickup || pickup.status !== "active") {
        await interaction.editReply({
          content: `Pickup #${pickupId} is no longer active.`,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      const playerRows = await ctx.db
        .select()
        .from(pickupMatchPlayers)
        .where(eq(pickupMatchPlayers.pickupMatchId, pickupId))
        .orderBy(
          asc(pickupMatchPlayers.teamIndex),
          asc(pickupMatchPlayers.queueJoinedAt),
          asc(pickupMatchPlayers.discordUserId),
        );

      if (!playerRows.some((p) => p.discordUserId === interaction.user.id)) {
        await interaction.editReply({
          content: "Only match participants can retry server assignment.",
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      if (pickup.serverId !== null) {
        await interaction.editReply({
          content: "A server is already assigned to this pickup.",
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      if (!pickup.pickedMapSlug) {
        await interaction.editReply({
          content: "Cannot assign a server before a map is picked.",
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      const steamIds = playerRows
        .map((p) => p.steamId)
        .filter((s): s is string => typeof s === "string" && s.length > 0);
      const playerContexts = await resolvePlayerContexts(ctx.db, steamIds, {
        region: pickup.region,
        mapSlug: pickup.pickedMapSlug,
      });

      const p0 = playerRows[0]!;
      const p1 = playerRows[1]!;
      const provisionRes = await provisionAndAssignServer(
        ctx.db,
        ctx.workerClient,
        {
          pickupId: pickup.id,
          region: pickup.region,
          mapSlug: pickup.pickedMapSlug,
          playerNames: [
            (p0.steamId ? playerContexts.get(p0.steamId)?.rconName : undefined) ??
              "Player 1",
            (p1.steamId ? playerContexts.get(p1.steamId)?.rconName : undefined) ??
              "Player 2",
          ],
        },
      );

      if (provisionRes.alreadyInProgress) {
        await interaction.editReply({
          content:
            "⏳ Server assignment is already in progress for this pickup. Please wait a moment.",
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      if (!provisionRes.server) {
        await interaction.editReply({
          content: `⚠️ Still unable to assign a server: ${escapeDiscordMarkdown(provisionRes.warning ?? "All regional servers are busy or offline.")}`,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      const [mapRows, candidateInfo] = await Promise.all([
        ctx.db
          .select()
          .from(maps)
          .where(eq(maps.slug, pickup.pickedMapSlug))
          .limit(1),
        loadCandidateDuelMaps(ctx.db, pickup.mappoolSlug),
      ]);

      if (mapRows[0]) {
        const maxRerolls = Math.min(
          MAX_REROLLS,
          Math.max(0, candidateInfo.maps.length - 1),
        );
        await editActiveMatchEmbeds(ctx, {
          pickup: { ...pickup, serverId: provisionRes.server.id },
          players: playerRows,
          pickedMap: mapRows[0],
          maxRerolls,
          server: provisionRes.server,
          serverWarning: provisionRes.warning ?? null,
        });
      }

      await ctx.stickyPanels.scheduleRefreshForScopes([pickup.poolScope]);

      await interaction.editReply({
        content: `✅ Assigned **${escapeDiscordMarkdown(provisionRes.server.name)}** (\`/connect ${provisionRes.server.connectAddress}\`).`,
        allowedMentions: NO_MENTIONS,
      });
    }
  }
}
