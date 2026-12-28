import { and, eq, gt, isNull, sql } from "drizzle-orm";
import {
  EmbedBuilder,
  MessageFlags,
  type ChatInputCommandInteraction,
} from "discord.js";
import {
  discordLinks,
  discordServerConfigs,
  pickupQueueEntries,
  type Database,
} from "@warfork-ranked/db";
import {
  ALL_MAPS_SCOPE,
  DEFAULT_REGION,
  ENABLED_REGIONS,
  escapeDiscordMarkdown,
  formatRatingBadge,
  formatRatingDelta,
  getPickupQueueConfig,
  getRegionLabel,
  isEnabledRegion,
  isUnrankedGametype,
  normalizeMapSlug,
  normalizeRegionSlug,
  parseQueueSpec,
  queueInputNeedsDefaultRegion,
  sanitizeEchoInput,
  STEAM_ID_64_REGEX,
  stripWarforkColors,
  type PickupGametype,
} from "@warfork-ranked/shared";
import {
  formatQueueLabel,
  NO_MENTIONS,
} from "../services/embeds.js";
import { queryHeadToHead } from "../services/h2h.js";
import {
  applyChannelMappoolLock,
  loadActivePickupMappools,
  loadCandidateDuelMaps,
  resolveChannelContext,
} from "../services/pickupEngine.js";
import {
  BANNED_PLAYER_NOTICE,
  isSteamIdBanned,
  isSteamIdProfileHidden,
  loadSlurContext,
  resolvePlayerContexts,
  resolvePlayerRegionPreferences,
  sanitizeDiscordDisplayNameSync,
} from "../services/playerContext.js";
import { resolvePlayerTarget } from "../services/playerLookup.js";
import type { BotRuntimeContext } from "./context.js";
import {
  sendDeferredInteractionReply,
  type CommandReplyPayload,
} from "./replyHelpers.js";

export type { CommandReplyPayload };

const COLOR_BRAND = 0x3b82f6;
const COLOR_PROMOTE = 0xf59e0b;
const SPECTATOR_SCORE = -9999;
const DISCORD_MENTION_REGEX = /^<@!?(\d{17,20})>$/;

async function resolveDefaultRegionForUser(
  ctx: BotRuntimeContext,
  discordUserId: string,
  guildId: string | null,
): Promise<string> {
  const linkRows = await ctx.db
    .select({ steamId: discordLinks.steamId })
    .from(discordLinks)
    .where(eq(discordLinks.discordUserId, discordUserId))
    .limit(1);

  if (linkRows[0]) {
    const prefs = await resolvePlayerRegionPreferences(
      ctx.db,
      linkRows[0].steamId,
    );
    if (prefs.playerDefaultRegion && isEnabledRegion(prefs.playerDefaultRegion)) {
      return prefs.playerDefaultRegion;
    }
    const mostPlayed = prefs.playerMostPlayedRegions.find((r) =>
      isEnabledRegion(r),
    );
    if (mostPlayed) {
      return mostPlayed;
    }
  }

  if (guildId) {
    const srvRows = await ctx.db
      .select({ defaultRegion: discordServerConfigs.defaultRegion })
      .from(discordServerConfigs)
      .where(eq(discordServerConfigs.discordServerId, guildId))
      .limit(1);
    const srvRegion = normalizeRegionSlug(srvRows[0]?.defaultRegion);
    if (srvRegion && isEnabledRegion(srvRegion)) {
      return srvRegion;
    }
  }

  return DEFAULT_REGION;
}

// ============================================================================
// /top
// ============================================================================

export function formatTopRankTag(rank: number | null): string {
  if (rank === null) {
    return "`  —`";
  }
  return `\`#${String(rank).padStart(2, " ")}\``;
}

export async function executeTopAction(
  ctx: BotRuntimeContext,
  params: {
    discordUserId: string;
    guildId: string | null;
    rawRegion?: string | null;
    rawMap?: string | null;
    page?: number;
  },
): Promise<CommandReplyPayload> {
  let region: string;
  if (params.rawRegion && params.rawRegion.trim().length > 0) {
    const norm = normalizeRegionSlug(params.rawRegion);
    if (!norm || !isEnabledRegion(norm)) {
      return {
        content: `Unknown region "${sanitizeEchoInput(params.rawRegion, 32)}". Enabled regions: ${ENABLED_REGIONS.map((r) => getRegionLabel(r)).join(", ")}.`,
        ephemeral: true,
        allowedMentions: NO_MENTIONS,
      };
    }
    region = norm;
  } else {
    region = await resolveDefaultRegionForUser(
      ctx,
      params.discordUserId,
      params.guildId,
    );
  }

  const mapScope = normalizeMapSlug(params.rawMap) || ALL_MAPS_SCOPE;
  const page = Math.min(20, Math.max(1, params.page ?? 1));
  const limit = 10;
  const offset = (page - 1) * limit;

  const res = await ctx.webClient.getLeaderboard({
    region,
    map: mapScope,
    limit,
    offset,
  });

  if (!res.ok) {
    ctx.logger.warn("web_api_leaderboard_error", {
      status: res.status,
      error: res.error,
    });
    return {
      content: "Could not load leaderboard right now. Please try again shortly.",
      ephemeral: true,
      allowedMentions: NO_MENTIONS,
    };
  }

  const { items, total } = res.data;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const regionLabel = getRegionLabel(region);
  const scopeLabel = mapScope === ALL_MAPS_SCOPE ? "Overall" : mapScope;
  const boardUrl = `${ctx.env.publicSiteUrl}/leaderboards?region=${encodeURIComponent(region)}${
    mapScope !== ALL_MAPS_SCOPE ? `&map=${encodeURIComponent(mapScope)}` : ""
  }`;

  const lines =
    items.length > 0
      ? items.map((entry) => {
          const badge = formatRatingBadge(
            entry.displayRating,
            entry.isProvisional,
          );
          const name = escapeDiscordMarkdown(entry.latestName);
          const wr = `${Math.round(entry.winRate * 100)}%`;
          return `${formatTopRankTag(entry.rank)} **${name}** — **${badge}** (${entry.wins}W-${entry.losses}L, ${wr})`;
        })
      : ["_No ranked players found on this page._"];

  const embed = new EmbedBuilder()
    .setColor(COLOR_BRAND)
    .setTitle(`Warfork Ranked Duel Top — ${regionLabel} (${scopeLabel})`)
    .setURL(boardUrl)
    .setDescription(lines.join("\n").slice(0, 4096))
    .setFooter({
      text: `Page ${page}/${totalPages} · ${total} player(s) · warforkranked.com`,
    })
    .setTimestamp();

  return { embeds: [embed], allowedMentions: NO_MENTIONS };
}

export async function handleTopCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  await interaction.deferReply();
  const payload = await executeTopAction(ctx, {
    discordUserId: interaction.user.id,
    guildId: interaction.guildId,
    rawRegion: interaction.options.getString("region"),
    rawMap: interaction.options.getString("map"),
    page: interaction.options.getInteger("page") ?? 1,
  });
  await sendDeferredInteractionReply(interaction, payload);
}

// ============================================================================
// /stats
// ============================================================================

export async function executeStatsAction(
  ctx: BotRuntimeContext,
  params: {
    discordUserId: string;
    guildId: string | null;
    rawPlayer?: string | null;
    rawRegion?: string | null;
  },
): Promise<CommandReplyPayload> {
  let region: string | undefined;
  if (params.rawRegion && params.rawRegion.trim().length > 0) {
    const norm = normalizeRegionSlug(params.rawRegion);
    if (!norm || !isEnabledRegion(norm)) {
      return {
        content: `Unknown region "${sanitizeEchoInput(params.rawRegion, 32)}". Enabled regions: ${ENABLED_REGIONS.map((r) => getRegionLabel(r)).join(", ")}.`,
        ephemeral: true,
        allowedMentions: NO_MENTIONS,
      };
    }
    region = norm;
  }

  const target = await resolvePlayerTarget(
    ctx.db,
    params.rawPlayer,
    params.discordUserId,
  );
  if (!target.ok) {
    return {
      content: target.error,
      ephemeral: true,
      allowedMentions: NO_MENTIONS,
    };
  }

  const res = await ctx.webClient.getPlayerProfile(target.steamId, {
    region,
    limit: 5,
  });

  if (!res.ok) {
    if (res.status === 404) {
      if (await isSteamIdProfileHidden(ctx.db, target.steamId)) {
        return {
          content: "No matching Warfork Ranked player was found.",
          ephemeral: true,
          allowedMentions: NO_MENTIONS,
        };
      }
      const contexts = await resolvePlayerContexts(ctx.db, [target.steamId]);
      const pCtx = contexts.get(target.steamId);
      const name = pCtx?.escapedDisplayName ?? "Player";
      return {
        content: `**${name}** is currently **Unranked** (0 Duel matches played on Warfork Ranked).`,
        allowedMentions: NO_MENTIONS,
      };
    }
    ctx.logger.warn("web_api_player_profile_error", {
      status: res.status,
      error: res.error,
    });
    return {
      content: "Could not fetch player stats right now. Please try again shortly.",
      ephemeral: true,
      allowedMentions: NO_MENTIONS,
    };
  }

  const data = res.data;
  const displayName = escapeDiscordMarkdown(data.player.latestName);
  const countrySuffix = data.player.countryCode
    ? ` [${data.player.countryCode.toUpperCase()}]`
    : "";
  const profileUrl = `${ctx.env.publicSiteUrl}/players/${data.player.steamId}`;
  const activeRegionLabel = getRegionLabel(data.activeRegion);

  const ratingSummary = data.activeRating
    ? [
        `**${formatRatingBadge(data.activeRating.displayRating, data.activeRating.isProvisional)}** (Peak: **${Math.round(data.activeRating.peakDisplayRating)}**)`,
        `Record: **${data.activeRating.wins}W – ${data.activeRating.losses}L${data.activeRating.draws > 0 ? ` – ${data.activeRating.draws}D` : ""}** (${Math.round(data.activeRating.winRate * 100)}%) · ${data.activeRating.matchesPlayed} matches`,
      ].join("\n")
    : "_Unranked in this region._";

  const otherRegions = data.regionalRatings
    .filter((r) => r.region !== data.activeRegion)
    .map(
      (r) =>
        `• **${getRegionLabel(r.region)}:** ${formatRatingBadge(r.displayRating, r.isProvisional)} (${r.wins}W-${r.losses}L)`,
    );

  const topMaps = data.mapStats
    .slice(0, 5)
    .map((m) => {
      const mapRatingText = m.rating
        ? ` · ${formatRatingBadge(m.rating.displayRating, m.rating.isProvisional)}`
        : "";
      return `• \`${m.mapName}\` — ${m.wins}W-${m.losses}L (${Math.round(m.winRate * 100)}%)${mapRatingText}`;
    });

  const topWeapons = [...data.weaponStats]
    .filter((w) => w.shots > 0 || w.damage > 0)
    .sort((a, b) => b.damage - a.damage)
    .slice(0, 4)
    .map(
      (w) =>
        `**${w.shortLabel}** ${Math.round(w.accuracy * 100)}% (${w.damage.toLocaleString("en-US")} dmg)`,
    );

  const embed = new EmbedBuilder()
    .setColor(COLOR_BRAND)
    .setTitle(`${displayName}${countrySuffix} — ${activeRegionLabel} Duel Stats`)
    .setURL(profileUrl)
    .addFields({
      name: `${activeRegionLabel} Rating`,
      value: ratingSummary,
      inline: false,
    });

  if (otherRegions.length > 0) {
    embed.addFields({
      name: "Other Regions",
      value: otherRegions.join("\n").slice(0, 1024),
      inline: false,
    });
  }

  if (topMaps.length > 0) {
    embed.addFields({
      name: "Top Maps",
      value: topMaps.join("\n").slice(0, 1024),
      inline: false,
    });
  }

  if (topWeapons.length > 0) {
    embed.addFields({
      name: "Top Weapons",
      value: topWeapons.join(" · ").slice(0, 1024),
      inline: false,
    });
  }

  if (data.achievements && data.achievements.totalCount > 0) {
    const titlePart = data.achievements.title
      ? ` · Title: **${escapeDiscordMarkdown(data.achievements.title)}**`
      : "";
    embed.addFields({
      name: "Achievements",
      value: `${data.achievements.unlockedCount}/${data.achievements.totalCount} unlocked${titlePart}`,
      inline: true,
    });
  }

  embed
    .setFooter({ text: `SteamID: ${data.player.steamId} · Warfork Ranked` })
    .setTimestamp();

  return { embeds: [embed], allowedMentions: NO_MENTIONS };
}

export async function handleStatsCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  await interaction.deferReply();
  const payload = await executeStatsAction(ctx, {
    discordUserId: interaction.user.id,
    guildId: interaction.guildId,
    rawPlayer: interaction.options.getString("player"),
    rawRegion: interaction.options.getString("region"),
  });
  await sendDeferredInteractionReply(interaction, payload);
}

// ============================================================================
// /lastgames
// ============================================================================

export async function executeLastGamesAction(
  ctx: BotRuntimeContext,
  params: {
    discordUserId: string;
    rawPlayer?: string | null;
    rawRegion?: string | null;
    count?: number;
  },
): Promise<CommandReplyPayload> {
  let region: string | undefined;
  if (params.rawRegion && params.rawRegion.trim().length > 0) {
    const norm = normalizeRegionSlug(params.rawRegion);
    if (!norm || !isEnabledRegion(norm)) {
      return {
        content: `Unknown region "${sanitizeEchoInput(params.rawRegion, 32)}". Enabled regions: ${ENABLED_REGIONS.map((r) => getRegionLabel(r)).join(", ")}.`,
        ephemeral: true,
        allowedMentions: NO_MENTIONS,
      };
    }
    region = norm;
  }

  let playerQuery: string | undefined;
  let titleSuffix = "";
  if (params.rawPlayer && params.rawPlayer.trim().length > 0) {
    const trimmedRaw = params.rawPlayer.trim();
    const resolved = await resolvePlayerTarget(
      ctx.db,
      trimmedRaw,
      params.discordUserId,
    );
    if (resolved.ok) {
      playerQuery = resolved.steamId;
      const contexts = await resolvePlayerContexts(ctx.db, [resolved.steamId]);
      const safeName =
        contexts.get(resolved.steamId)?.escapedDisplayName ??
        sanitizeEchoInput(trimmedRaw, 40);
      titleSuffix = ` — ${safeName}`;
    } else if (
      resolved.code === "mention_not_linked" ||
      resolved.code === "query_too_short" ||
      STEAM_ID_64_REGEX.test(trimmedRaw) ||
      DISCORD_MENTION_REGEX.test(trimmedRaw)
    ) {
      return {
        content: resolved.error,
        ephemeral: true,
        allowedMentions: NO_MENTIONS,
      };
    } else {
      playerQuery = trimmedRaw;
      titleSuffix = ` — ${sanitizeEchoInput(trimmedRaw, 40)}`;
    }
  }

  const limit = Math.min(10, Math.max(1, params.count ?? 5));
  const res = await ctx.webClient.getMatches({
    region,
    player: playerQuery,
    limit,
  });

  if (!res.ok) {
    ctx.logger.warn("web_api_matches_error", {
      status: res.status,
      error: res.error,
    });
    return {
      content: "Could not fetch recent matches right now. Please try again shortly.",
      ephemeral: true,
      allowedMentions: NO_MENTIONS,
    };
  }

  const { items } = res.data;
  const regionSuffix = region ? ` (${getRegionLabel(region)})` : "";

  if (items.length === 0) {
    return {
      content: `No recent Duel matches found${titleSuffix}${regionSuffix}.`,
      allowedMentions: NO_MENTIONS,
    };
  }

  const lines = items.map((m) => {
    const sorted = [...m.participants].sort((a, b) => {
      if (m.winnerTeam !== null) {
        const aw = a.teamIndex === m.winnerTeam ? 0 : 1;
        const bw = b.teamIndex === m.winnerTeam ? 0 : 1;
        if (aw !== bw) return aw - bw;
      }
      return a.teamIndex - b.teamIndex;
    });
    const p0 = sorted[0];
    const p1 = sorted[1];
    const scoreLine =
      p0 && p1
        ? `**${escapeDiscordMarkdown(p0.nameClean)}** ${p0.score}–${p1.score} **${escapeDiscordMarkdown(p1.nameClean)}**`
        : `Match #${m.id}`;

    const deltaPart =
      m.isRanked && p0?.ratingDelta
        ? ` · ${formatRatingDelta(p0.ratingDelta.displayBefore, p0.ratingDelta.displayAfter, p0.ratingDelta.displayDelta)}`
        : !m.isRanked
          ? " · Unranked"
          : "";

    const endedUnix = Math.floor(new Date(m.endedAt).getTime() / 1000);
    const matchUrl = `${ctx.env.publicSiteUrl}/matches/${m.id}`;
    const links = [`[Match](${matchUrl})`];
    if (m.demoUrl) {
      links.push(`[Demo](${m.demoUrl})`);
    }
    return `• ${scoreLine} on \`${m.mapName}\` (${getRegionLabel(m.region)})${deltaPart} · <t:${endedUnix}:R> · ${links.join(" · ")}`;
  });

  const embed = new EmbedBuilder()
    .setColor(COLOR_BRAND)
    .setTitle(`Recent Duel Matches${titleSuffix}${regionSuffix}`.slice(0, 256))
    .setURL(`${ctx.env.publicSiteUrl}/matches`)
    .setDescription(lines.join("\n").slice(0, 4096))
    .setFooter({ text: `Showing ${items.length} match(es) · Warfork Ranked` })
    .setTimestamp();

  return { embeds: [embed], allowedMentions: NO_MENTIONS };
}

export async function handleLastGamesCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  await interaction.deferReply();
  const payload = await executeLastGamesAction(ctx, {
    discordUserId: interaction.user.id,
    rawPlayer: interaction.options.getString("player"),
    rawRegion: interaction.options.getString("region"),
    count: interaction.options.getInteger("count") ?? 5,
  });
  await sendDeferredInteractionReply(interaction, payload);
}

// ============================================================================
// /h2h
// ============================================================================

export async function executeH2hAction(
  ctx: BotRuntimeContext,
  params: {
    discordUserId: string;
    rawPlayer1: string;
    rawPlayer2?: string | null;
    rawRegion?: string | null;
  },
): Promise<CommandReplyPayload> {
  let region: string | null = null;
  if (params.rawRegion && params.rawRegion.trim().length > 0) {
    const norm = normalizeRegionSlug(params.rawRegion);
    if (!norm || !isEnabledRegion(norm)) {
      return {
        content: `Unknown region "${sanitizeEchoInput(params.rawRegion, 32)}". Enabled regions: ${ENABLED_REGIONS.map((r) => getRegionLabel(r)).join(", ")}.`,
        ephemeral: true,
        allowedMentions: NO_MENTIONS,
      };
    }
    region = norm;
  }

  const t1 = await resolvePlayerTarget(
    ctx.db,
    params.rawPlayer1,
    params.discordUserId,
  );
  if (!t1.ok) {
    return {
      content: `Player 1: ${t1.error}`,
      ephemeral: true,
      allowedMentions: NO_MENTIONS,
    };
  }

  const t2 = await resolvePlayerTarget(
    ctx.db,
    params.rawPlayer2,
    params.discordUserId,
  );
  if (!t2.ok) {
    return {
      content: params.rawPlayer2
        ? `Player 2: ${t2.error}`
        : "Provide a second player or link your own Steam account with `/link` to compare against yourself.",
      ephemeral: true,
      allowedMentions: NO_MENTIONS,
    };
  }

  if (t1.steamId === t2.steamId) {
    return {
      content: "You cannot compare a player against themselves.",
      ephemeral: true,
      allowedMentions: NO_MENTIONS,
    };
  }

  const [summary, contexts] = await Promise.all([
    queryHeadToHead(ctx.db, {
      steamIdA: t1.steamId,
      steamIdB: t2.steamId,
      region,
    }),
    resolvePlayerContexts(ctx.db, [t1.steamId, t2.steamId], {
      region: region ?? undefined,
    }),
  ]);

  const nameA = contexts.get(t1.steamId)?.escapedDisplayName ?? t1.steamId;
  const nameB = contexts.get(t2.steamId)?.escapedDisplayName ?? t2.steamId;
  const regionLabel = region ? getRegionLabel(region) : "All Regions";

  if (summary.totalMatches === 0) {
    return {
      content: `No head-to-head Duel matches found between **${nameA}** and **${nameB}** (${regionLabel}).`,
      allowedMentions: NO_MENTIONS,
    };
  }

  const recordLine = `**${nameA}** **${summary.winsA}** – **${summary.winsB}** **${nameB}**${
    summary.draws > 0 ? ` (${summary.draws} draws)` : ""
  } · ${summary.totalMatches} match(es) (${summary.winRateA}% vs ${summary.winRateB}%)`;

  const totalsLine = [
    `• **${nameA}:** ${summary.totalFragsA} frags · ${summary.totalDamageA.toLocaleString("en-US")} dmg`,
    `• **${nameB}:** ${summary.totalFragsB} frags · ${summary.totalDamageB.toLocaleString("en-US")} dmg`,
  ].join("\n");

  const mapLines = summary.mapBreakdown.map(
    (m) =>
      `• \`${m.mapName}\` (${m.played}): **${m.winsA}–${m.winsB}**${m.draws > 0 ? `–${m.draws}` : ""}`,
  );

  const recentLines = summary.recentMeetings.map((m) => {
    const unix = Math.floor(m.endedAt.getTime() / 1000);
    const url = `${ctx.env.publicSiteUrl}/matches/${m.matchId}`;
    const ot = m.overtimeSeconds > 0 ? " OT" : "";
    const ff = m.forfeit ? " FF" : "";
    return `• **${m.scoreA}–${m.scoreB}** on \`${m.mapName}\`${ot}${ff} (<t:${unix}:R>) · [Match](${url})`;
  });

  const embed = new EmbedBuilder()
    .setColor(COLOR_BRAND)
    .setTitle(`Head-to-Head (${regionLabel})`)
    .setDescription(recordLine)
    .addFields(
      { name: "Totals", value: totalsLine, inline: false },
      {
        name: "Map Breakdown",
        value: mapLines.join("\n").slice(0, 1024),
        inline: false,
      },
      {
        name: "Recent Meetings",
        value: recentLines.join("\n").slice(0, 1024),
        inline: false,
      },
    )
    .setFooter({ text: "Warfork Ranked · 1v1 Duel H2H" })
    .setTimestamp();

  return { embeds: [embed], allowedMentions: NO_MENTIONS };
}

export async function handleH2hCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  await interaction.deferReply();
  const payload = await executeH2hAction(ctx, {
    discordUserId: interaction.user.id,
    rawPlayer1: interaction.options.getString("player1", true),
    rawPlayer2: interaction.options.getString("player2"),
    rawRegion: interaction.options.getString("region"),
  });
  await sendDeferredInteractionReply(interaction, payload);
}

// ============================================================================
// /servers
// ============================================================================

export async function executeServersAction(
  ctx: BotRuntimeContext,
  params: { rawRegion?: string | null },
): Promise<CommandReplyPayload> {
  let regionFilter: string | null = null;
  if (params.rawRegion && params.rawRegion.trim().length > 0) {
    const norm = normalizeRegionSlug(params.rawRegion);
    if (!norm || !isEnabledRegion(norm)) {
      return {
        content: `Unknown region "${sanitizeEchoInput(params.rawRegion, 32)}". Enabled regions: ${ENABLED_REGIONS.map((r) => getRegionLabel(r)).join(", ")}.`,
        ephemeral: true,
        allowedMentions: NO_MENTIONS,
      };
    }
    regionFilter = norm;
  }

  const res = await ctx.webClient.getServers();
  if (!res.ok) {
    ctx.logger.warn("web_api_servers_error", {
      status: res.status,
      error: res.error,
    });
    return {
      content: "Could not fetch live servers right now. Please try again shortly.",
      ephemeral: true,
      allowedMentions: NO_MENTIONS,
    };
  }

  const list = regionFilter
    ? res.data.servers.filter((s) => s.region === regionFilter)
    : res.data.servers;

  if (list.length === 0) {
    return {
      content: regionFilter
        ? `No active Warfork Ranked servers found in **${getRegionLabel(regionFilter)}**.`
        : "No active Warfork Ranked servers found.",
      allowedMentions: NO_MENTIONS,
    };
  }

  const lines = list.slice(0, 12).map((srv) => {
    const snap = srv.snapshot;
    const online = snap?.isOnline === true;
    const dot = online ? "🟢" : "🔴";
    const safeMapName = snap?.mapName
      ? stripWarforkColors(snap.mapName)
          // eslint-disable-next-line no-control-regex
          .replace(/[`\r\n\x00-\x1f\x7f]/g, "")
          .trim()
      : "";
    const mapText = safeMapName ? `\`${safeMapName}\`` : "offline";
    let countText = "offline";
    if (online && snap) {
      const activePlayers = snap.players.filter(
        (p) => p.score !== SPECTATOR_SCORE && p.team !== 0,
      ).length;
      const specCount = Math.max(0, snap.playerCount - activePlayers);
      countText =
        specCount > 0
          ? `${activePlayers}/2 (${specCount} spec)`
          : `${activePlayers}/2`;
    }
    return [
      `${dot} **${escapeDiscordMarkdown(srv.name)}** [${getRegionLabel(srv.region)}] — ${mapText} · ${countText}`,
      `\`/connect ${srv.connectAddress}\` · steam://connect/${srv.connectAddress}`,
    ].join("\n");
  });

  const embed = new EmbedBuilder()
    .setColor(COLOR_BRAND)
    .setTitle(
      regionFilter
        ? `Warfork Ranked Servers — ${getRegionLabel(regionFilter)}`
        : "Warfork Ranked Live Servers",
    )
    .setURL(`${ctx.env.publicSiteUrl}/servers`)
    .setDescription(lines.join("\n\n").slice(0, 4096))
    .setFooter({ text: `${list.length} server(s) · Warfork Ranked` })
    .setTimestamp();

  return { embeds: [embed], allowedMentions: NO_MENTIONS };
}

export async function handleServersCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  await interaction.deferReply();
  const payload = await executeServersAction(ctx, {
    rawRegion: interaction.options.getString("region"),
  });
  await sendDeferredInteractionReply(interaction, payload);
}

// ============================================================================
// /maps
// ============================================================================

export async function executeMapsAction(
  ctx: BotRuntimeContext,
  params: { rawPool?: string | null },
): Promise<CommandReplyPayload> {
  const rawPoolSlug = params.rawPool?.trim().toLowerCase() || null;
  const poolSlug = rawPoolSlug === "default" ? null : rawPoolSlug;

  if (poolSlug) {
    const loaded = await loadCandidateDuelMaps(ctx.db, poolSlug);
    if (loaded.mappoolNotFound) {
      return {
        content: `Active cup or custom mappool \`${escapeDiscordMarkdown(poolSlug)}\` was not found.`,
        ephemeral: true,
        allowedMentions: NO_MENTIONS,
      };
    }

    const candidateMaps = loaded.maps;
    const displayName = loaded.displayName ?? poolSlug;
    const titlePrefix =
      loaded.source === "competition" ? "Live Cup Mappool" : "Pickup Mappool";
    const mapLines =
      candidateMaps.length > 0
        ? candidateMaps.map(
            (m) => `• **${escapeDiscordMarkdown(m.displayName)}** (\`${m.slug}\`)`,
          )
        : ["_No active Duel maps currently match this mappool._"];

    const embed = new EmbedBuilder()
      .setColor(COLOR_BRAND)
      .setTitle(
        `${titlePrefix}: ${escapeDiscordMarkdown(displayName)} (\`${poolSlug}\`)`.slice(
          0,
          256,
        ),
      )
      .setDescription(mapLines.join("\n").slice(0, 4096))
      .setFooter({
        text: `${candidateMaps.length} map(s) · Queue with /add pool:${poolSlug}`,
      })
      .setTimestamp();

    return { embeds: [embed], allowedMentions: NO_MENTIONS };
  }

  const { activeDuelMaps, pools: activePools } = await loadActivePickupMappools(
    ctx.db,
  );

  const mapLines =
    activeDuelMaps.length > 0
      ? activeDuelMaps.map(
          (m) => `• **${escapeDiscordMarkdown(m.displayName)}** (\`${m.slug}\`)`,
        )
      : ["_No active Duel maps configured._"];

  const embed = new EmbedBuilder()
    .setColor(COLOR_BRAND)
    .setTitle("Warfork Ranked — Active Duel Map Pool")
    .setURL(`${ctx.env.publicSiteUrl}/maps`)
    .addFields({
      name: `Default Duel Maps (${activeDuelMaps.length})`,
      value: mapLines.join("\n").slice(0, 1024),
      inline: false,
    });

  if (activePools.length > 0) {
    const poolLines = activePools.map(
      (p) =>
        `• \`${p.slug}\` — **${escapeDiscordMarkdown(p.displayName)}**${
          p.source === "competition" ? " _(live cup)_" : ""
        } (${p.activeMaps.length} maps)`,
    );
    embed.addFields({
      name: "Active Cup & Custom Mappools",
      value: poolLines.join("\n").slice(0, 1024),
      inline: false,
    });
  }

  embed.setTimestamp();
  return { embeds: [embed], allowedMentions: NO_MENTIONS };
}

export async function handleMapsCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  await interaction.deferReply();
  const payload = await executeMapsAction(ctx, {
    rawPool: interaction.options.getString("pool"),
  });
  await sendDeferredInteractionReply(interaction, payload);
}

// ============================================================================
// /promote
// ============================================================================

export type PromoteAttemptResult =
  | {
      ok: true;
      roleId: string;
      cooldownSec: number;
    }
  | {
      ok: false;
      code: "no_role_configured" | "everyone_disallowed" | "on_cooldown";
      retryAt?: Date;
    };

/**
 * Atomically enforces per-server (and per-mode, with fallback to Ranked Duel)
 * `/promote` cooldown and `@everyone` guard.
 */
export async function claimPromoteCooldown(
  db: Database,
  guildId: string,
  nowOrOptions: Date | { gametype?: PickupGametype; now?: Date } = new Date(),
): Promise<PromoteAttemptResult> {
  const now =
    nowOrOptions instanceof Date ? nowOrOptions : (nowOrOptions.now ?? new Date());
  const gametype: PickupGametype =
    nowOrOptions instanceof Date ? "duel" : (nowOrOptions.gametype ?? "duel");

  const existingRows = await db
    .select({
      promoteRoleId: discordServerConfigs.promoteRoleId,
      promoteCooldownSec: discordServerConfigs.promoteCooldownSec,
      lastPromotedAt: discordServerConfigs.lastPromotedAt,
      unrankedDuelPromoteRoleId: discordServerConfigs.unrankedDuelPromoteRoleId,
      unrankedDuelPromoteCooldownSec:
        discordServerConfigs.unrankedDuelPromoteCooldownSec,
      unrankedDuelLastPromotedAt:
        discordServerConfigs.unrankedDuelLastPromotedAt,
      unrankedBombPromoteRoleId: discordServerConfigs.unrankedBombPromoteRoleId,
      unrankedBombPromoteCooldownSec:
        discordServerConfigs.unrankedBombPromoteCooldownSec,
      unrankedBombLastPromotedAt:
        discordServerConfigs.unrankedBombLastPromotedAt,
    })
    .from(discordServerConfigs)
    .where(eq(discordServerConfigs.discordServerId, guildId))
    .limit(1);

  const cfg = existingRows[0];
  if (!cfg) {
    return { ok: false, code: "no_role_configured" };
  }

  let effectiveSlot: "duel" | "unranked-duel" | "unranked-bomb" = "duel";
  if (gametype === "unranked-duel" && cfg.unrankedDuelPromoteRoleId) {
    effectiveSlot = "unranked-duel";
  } else if (gametype === "unranked-bomb" && cfg.unrankedBombPromoteRoleId) {
    effectiveSlot = "unranked-bomb";
  }

  const targetRoleId =
    effectiveSlot === "unranked-duel"
      ? cfg.unrankedDuelPromoteRoleId
      : effectiveSlot === "unranked-bomb"
        ? cfg.unrankedBombPromoteRoleId
        : cfg.promoteRoleId;

  const targetCooldownSec =
    effectiveSlot === "unranked-duel"
      ? cfg.unrankedDuelPromoteCooldownSec
      : effectiveSlot === "unranked-bomb"
        ? cfg.unrankedBombPromoteCooldownSec
        : cfg.promoteCooldownSec;

  const targetLastPromotedAt =
    effectiveSlot === "unranked-duel"
      ? cfg.unrankedDuelLastPromotedAt
      : effectiveSlot === "unranked-bomb"
        ? cfg.unrankedBombLastPromotedAt
        : cfg.lastPromotedAt;

  if (!targetRoleId) {
    return { ok: false, code: "no_role_configured" };
  }
  if (targetRoleId === guildId) {
    return { ok: false, code: "everyone_disallowed" };
  }

  const roleCol =
    effectiveSlot === "unranked-duel"
      ? discordServerConfigs.unrankedDuelPromoteRoleId
      : effectiveSlot === "unranked-bomb"
        ? discordServerConfigs.unrankedBombPromoteRoleId
        : discordServerConfigs.promoteRoleId;

  const cooldownCol =
    effectiveSlot === "unranked-duel"
      ? discordServerConfigs.unrankedDuelPromoteCooldownSec
      : effectiveSlot === "unranked-bomb"
        ? discordServerConfigs.unrankedBombPromoteCooldownSec
        : discordServerConfigs.promoteCooldownSec;

  const lastPromotedCol =
    effectiveSlot === "unranked-duel"
      ? discordServerConfigs.unrankedDuelLastPromotedAt
      : effectiveSlot === "unranked-bomb"
        ? discordServerConfigs.unrankedBombLastPromotedAt
        : discordServerConfigs.lastPromotedAt;

  const setUpdate =
    effectiveSlot === "unranked-duel"
      ? { unrankedDuelLastPromotedAt: now, updatedAt: now }
      : effectiveSlot === "unranked-bomb"
        ? { unrankedBombLastPromotedAt: now, updatedAt: now }
        : { lastPromotedAt: now, updatedAt: now };

  const updated = await db
    .update(discordServerConfigs)
    .set(setUpdate)
    .where(
      and(
        eq(discordServerConfigs.discordServerId, guildId),
        eq(roleCol, targetRoleId),
        sql`(
          ${lastPromotedCol} IS NULL
          OR ${lastPromotedCol} <= (${now}::timestamptz - make_interval(secs => ${cooldownCol}))
        )`,
      ),
    )
    .returning({
      roleId: roleCol,
      cooldownSec: cooldownCol,
    });

  const row = updated[0];
  if (!row || !row.roleId) {
    const retryAt = targetLastPromotedAt
      ? new Date(targetLastPromotedAt.getTime() + targetCooldownSec * 1000)
      : new Date(now.getTime() + targetCooldownSec * 1000);
    return { ok: false, code: "on_cooldown", retryAt };
  }

  return {
    ok: true,
    roleId: row.roleId,
    cooldownSec: row.cooldownSec,
  };
}

export async function executePromoteAction(
  ctx: BotRuntimeContext,
  params: {
    discordUserId: string;
    guildId: string;
    channelId: string;
    rawQueueInput: string;
  },
): Promise<CommandReplyPayload> {
  const [chCtx, linkRows] = await Promise.all([
    resolveChannelContext(ctx.db, params.guildId, params.channelId),
    ctx.db
      .select({ steamId: discordLinks.steamId })
      .from(discordLinks)
      .where(eq(discordLinks.discordUserId, params.discordUserId))
      .limit(1),
  ]);

  const link = linkRows[0];
  if (link && (await isSteamIdBanned(ctx.db, link.steamId))) {
    return {
      content: BANNED_PLAYER_NOTICE,
      ephemeral: true,
      allowedMentions: NO_MENTIONS,
    };
  }

  if (
    !chCtx.channelConfig ||
    (chCtx.mode !== "pickup" && chCtx.mode !== "both")
  ) {
    return {
      content: "`/promote` can only be used in a configured pickup channel.",
      ephemeral: true,
      allowedMentions: NO_MENTIONS,
    };
  }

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
    return {
      content: parsed.error,
      ephemeral: true,
      allowedMentions: NO_MENTIONS,
    };
  }

  const gametype = parsed.spec.gametype;
  const isUnranked = isUnrankedGametype(gametype);

  if (!isUnranked && !link) {
    return {
      content: `Link your Warfork Ranked Steam account at ${ctx.env.publicSiteUrl}/profile and run \`/link\` before using \`/promote\` for Ranked Duel.`,
      ephemeral: true,
      allowedMentions: NO_MENTIONS,
    };
  }

  let targetMappoolSlug: string | null = null;
  if (!isUnranked) {
    const rawTokens = params.rawQueueInput
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const explicitDefaultPool =
      rawTokens.length > 0 && rawTokens[rawTokens.length - 1] === "default";
    const lockRes = applyChannelMappoolLock({
      parsedMappoolSlug: parsed.spec.mappoolSlug,
      explicitDefaultPool,
      effectiveLockedMappool: chCtx.effectiveLockedMappool,
    });
    if (!lockRes.ok) {
      return {
        content: lockRes.error,
        ephemeral: true,
        allowedMentions: NO_MENTIONS,
      };
    }

    targetMappoolSlug = lockRes.mappoolSlug;

    if (targetMappoolSlug) {
      const { mappoolNotFound } = await loadCandidateDuelMaps(
        ctx.db,
        targetMappoolSlug,
      );
      if (mappoolNotFound) {
        return {
          content: `Mappool \`${escapeDiscordMarkdown(targetMappoolSlug)}\` was not found or is inactive.`,
          ephemeral: true,
          allowedMentions: NO_MENTIONS,
        };
      }
    }
  }

  const now = new Date();
  const claim = await claimPromoteCooldown(ctx.db, params.guildId, {
    gametype,
    now,
  });
  if (!claim.ok) {
    if (claim.code === "no_role_configured") {
      return {
        content:
          "No `/promote` role is configured for this server yet. A server admin can set one with `/setup promote-role`.",
        ephemeral: true,
        allowedMentions: NO_MENTIONS,
      };
    }
    if (claim.code === "everyone_disallowed") {
      return {
        content:
          "Cannot ping `@everyone` via `/promote`. Please ask an admin to select a dedicated pickup role with `/setup promote-role`.",
        ephemeral: true,
        allowedMentions: NO_MENTIONS,
      };
    }
    const nextUnix = Math.floor(
      (claim.retryAt?.getTime() ?? now.getTime() + 60_000) / 1000,
    );
    return {
      content: `⏳ \`/promote\` is on cooldown. Try again <t:${nextUnix}:R>.`,
      ephemeral: true,
      allowedMentions: NO_MENTIONS,
    };
  }

  const mappoolCond = targetMappoolSlug
    ? eq(pickupQueueEntries.mappoolSlug, targetMappoolSlug)
    : isNull(pickupQueueEntries.mappoolSlug);

  const queuedRows = await ctx.db
    .select({
      steamId: pickupQueueEntries.steamId,
      discordUserId: pickupQueueEntries.discordUserId,
      discordDisplayName: pickupQueueEntries.discordDisplayName,
    })
    .from(pickupQueueEntries)
    .where(
      and(
        eq(pickupQueueEntries.poolScope, chCtx.poolScope),
        eq(pickupQueueEntries.gametype, gametype),
        eq(pickupQueueEntries.region, parsed.spec.region),
        mappoolCond,
        gt(pickupQueueEntries.expiresAt, now),
      ),
    );

  const queueLabel = formatQueueLabel(
    parsed.spec.region,
    targetMappoolSlug,
    gametype,
  );
  const requiredPlayers = getPickupQueueConfig(gametype).requiredPlayers;
  const queuedCount = queuedRows.length;
  const needed = Math.max(1, requiredPlayers - queuedCount);

  let queuedLine = "_Queue is currently empty — be the first to join!_";
  if (queuedCount > 0) {
    if (isUnranked) {
      const slurCtx = await loadSlurContext(ctx.db);
      queuedLine = queuedRows
        .map((r) => {
          const sanitized = sanitizeDiscordDisplayNameSync(
            r.discordDisplayName,
            slurCtx,
          );
          return `**${sanitized.escapedDisplayName}**`;
        })
        .join(", ");
    } else {
      const steamIds = queuedRows
        .map((r) => r.steamId)
        .filter((s): s is string => typeof s === "string" && s.length > 0);
      const contexts = await resolvePlayerContexts(ctx.db, steamIds, {
        region: parsed.spec.region,
      });
      queuedLine = queuedRows
        .map((r) => {
          const c = r.steamId ? contexts.get(r.steamId) : undefined;
          return `**${c?.escapedDisplayName ?? "Player"}** (${c?.regionalBadge ?? "Unranked"})`;
        })
        .join(", ");
    }
  }

  const embed = new EmbedBuilder()
    .setColor(COLOR_PROMOTE)
    .setTitle(`📣 ${escapeDiscordMarkdown(queueLabel)} — +${needed} Needed!`)
    .setDescription(
      [
        `Current queue (**${queuedCount}/${requiredPlayers}**): ${queuedLine}`,
        "Click the **Live Sticky Queue Panel** or run `/add` to play!",
      ].join("\n"),
    )
    .setFooter({
      text: `Warfork Ranked · ${chCtx.scopeLabel === "private" ? "Private Pool" : "Global Pool"}`,
    })
    .setTimestamp();

  return {
    content: `<@&${claim.roleId}> — **+${needed}** needed for **${escapeDiscordMarkdown(queueLabel)}**!`,
    embeds: [embed],
    allowedMentions: {
      parse: [],
      roles: [claim.roleId],
    },
  };
}

export async function handlePromoteCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotRuntimeContext,
): Promise<void> {
  if (!interaction.guildId) {
    await interaction.reply({
      content: "`/promote` can only be used inside a Discord server.",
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

  const payload = await executePromoteAction(ctx, {
    discordUserId: interaction.user.id,
    guildId: interaction.guildId,
    channelId: interaction.channelId,
    rawQueueInput,
  });

  await sendDeferredInteractionReply(interaction, payload);
}
