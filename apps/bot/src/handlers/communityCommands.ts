import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import {
  EmbedBuilder,
  MessageFlags,
  type ChatInputCommandInteraction,
  type MessageCreateOptions,
} from "discord.js";
import {
  discordLinks,
  discordServerConfigs,
  maps,
  pickupMappools,
  pickupQueueEntries,
  playerProfiles,
  type Database,
} from "@warfork-ranked/db";
import {
  ALL_MAPS_SCOPE,
  DEFAULT_REGION,
  ENABLED_REGIONS,
  escapeDiscordMarkdown,
  formatRatingBadge,
  formatRatingDelta,
  getRegionLabel,
  isEnabledRegion,
  normalizeMapSlug,
  normalizeRegionSlug,
  parseQueueSpec,
  sanitizeEchoInput,
  STEAM_ID_64_REGEX,
} from "@warfork-ranked/shared";
import {
  formatQueueLabel,
  NO_MENTIONS,
} from "../services/embeds.js";
import { queryHeadToHead } from "../services/h2h.js";
import {
  loadCandidateDuelMaps,
  resolveChannelContext,
} from "../services/pickupEngine.js";
import {
  BANNED_PLAYER_NOTICE,
  isSteamIdBanned,
  isSteamIdProfileHidden,
  resolvePlayerContexts,
} from "../services/playerContext.js";
import { resolvePlayerTarget } from "../services/playerLookup.js";
import type { BotRuntimeContext } from "./context.js";

const COLOR_BRAND = 0x3b82f6;
const COLOR_PROMOTE = 0xf59e0b;
const SPECTATOR_SCORE = -9999;
const DISCORD_MENTION_REGEX = /^<@!?(\d{17,20})>$/;

export interface CommandReplyPayload {
  content?: string;
  embeds?: EmbedBuilder[];
  ephemeral?: boolean;
  allowedMentions?: MessageCreateOptions["allowedMentions"];
}

async function sendDeferredCommandPayload(
  interaction: ChatInputCommandInteraction,
  payload: CommandReplyPayload,
): Promise<void> {
  if (payload.ephemeral) {
    await interaction.deleteReply().catch(() => {});
    await interaction.followUp({
      content: payload.content,
      embeds: payload.embeds,
      flags: MessageFlags.Ephemeral,
      allowedMentions: payload.allowedMentions ?? NO_MENTIONS,
    });
    return;
  }

  await interaction.editReply({
    content: payload.content,
    embeds: payload.embeds,
    allowedMentions: payload.allowedMentions ?? NO_MENTIONS,
  });
}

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
    const profRows = await ctx.db
      .select({ defaultRegion: playerProfiles.defaultRegion })
      .from(playerProfiles)
      .where(eq(playerProfiles.steamId, linkRows[0].steamId))
      .limit(1);
    const prefRegion = normalizeRegionSlug(profRows[0]?.defaultRegion);
    if (prefRegion && isEnabledRegion(prefRegion)) {
      return prefRegion;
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
  await sendDeferredCommandPayload(interaction, payload);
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
  await sendDeferredCommandPayload(interaction, payload);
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
  await sendDeferredCommandPayload(interaction, payload);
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
  await sendDeferredCommandPayload(interaction, payload);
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
    const mapText = snap?.mapName ? `\`${snap.mapName}\`` : "offline";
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
  await sendDeferredCommandPayload(interaction, payload);
}

// ============================================================================
// /maps
// ============================================================================

export async function executeMapsAction(
  ctx: BotRuntimeContext,
  params: { rawPool?: string | null },
): Promise<CommandReplyPayload> {
  const poolSlug = params.rawPool?.trim().toLowerCase() || null;

  if (poolSlug) {
    const poolRows = await ctx.db
      .select()
      .from(pickupMappools)
      .where(
        and(
          eq(pickupMappools.slug, poolSlug),
          eq(pickupMappools.gametype, "duel"),
          eq(pickupMappools.isActive, true),
        ),
      )
      .limit(1);

    const pool = poolRows[0];
    if (!pool) {
      return {
        content: `Active cup mappool \`${escapeDiscordMarkdown(poolSlug)}\` was not found.`,
        ephemeral: true,
        allowedMentions: NO_MENTIONS,
      };
    }

    const { maps: candidateMaps } = await loadCandidateDuelMaps(
      ctx.db,
      pool.slug,
    );
    const mapLines =
      candidateMaps.length > 0
        ? candidateMaps.map(
            (m) => `• **${escapeDiscordMarkdown(m.displayName)}** (\`${m.slug}\`)`,
          )
        : ["_No active Duel maps currently match this mappool._"];

    const embed = new EmbedBuilder()
      .setColor(COLOR_BRAND)
      .setTitle(
        `Pickup Mappool: ${escapeDiscordMarkdown(pool.displayName)} (\`${pool.slug}\`)`,
      )
      .setDescription(mapLines.join("\n").slice(0, 4096))
      .setFooter({
        text: `${candidateMaps.length} map(s) · Queue with /add pool:${pool.slug}`,
      })
      .setTimestamp();

    return { embeds: [embed], allowedMentions: NO_MENTIONS };
  }

  const [activeDuelMaps, activePools] = await Promise.all([
    ctx.db
      .select({
        slug: maps.slug,
        displayName: maps.displayName,
      })
      .from(maps)
      .where(and(eq(maps.isActive, true), sql`'duel' = ANY(${maps.gametypes})`))
      .orderBy(asc(maps.slug)),
    ctx.db
      .select({
        slug: pickupMappools.slug,
        displayName: pickupMappools.displayName,
        mapSlugs: pickupMappools.mapSlugs,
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
        `• \`${p.slug}\` — **${escapeDiscordMarkdown(p.displayName)}** (${p.mapSlugs.length} maps)`,
    );
    embed.addFields({
      name: "Active Cup Mappools",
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
  await sendDeferredCommandPayload(interaction, payload);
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
 * Atomically enforces per-server `/promote` cooldown and `@everyone` guard.
 */
export async function claimPromoteCooldown(
  db: Database,
  guildId: string,
  now: Date = new Date(),
): Promise<PromoteAttemptResult> {
  const existingRows = await db
    .select({
      promoteRoleId: discordServerConfigs.promoteRoleId,
      promoteCooldownSec: discordServerConfigs.promoteCooldownSec,
      lastPromotedAt: discordServerConfigs.lastPromotedAt,
    })
    .from(discordServerConfigs)
    .where(eq(discordServerConfigs.discordServerId, guildId))
    .limit(1);

  const cfg = existingRows[0];
  if (!cfg?.promoteRoleId) {
    return { ok: false, code: "no_role_configured" };
  }
  if (cfg.promoteRoleId === guildId) {
    return { ok: false, code: "everyone_disallowed" };
  }

  const updated = await db
    .update(discordServerConfigs)
    .set({
      lastPromotedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(discordServerConfigs.discordServerId, guildId),
        eq(discordServerConfigs.promoteRoleId, cfg.promoteRoleId),
        sql`(
          ${discordServerConfigs.lastPromotedAt} IS NULL
          OR ${discordServerConfigs.lastPromotedAt} <= (${now}::timestamptz - make_interval(secs => ${discordServerConfigs.promoteCooldownSec}))
        )`,
      ),
    )
    .returning({
      promoteRoleId: discordServerConfigs.promoteRoleId,
      promoteCooldownSec: discordServerConfigs.promoteCooldownSec,
    });

  const row = updated[0];
  if (!row || !row.promoteRoleId) {
    const retryAt = cfg.lastPromotedAt
      ? new Date(cfg.lastPromotedAt.getTime() + cfg.promoteCooldownSec * 1000)
      : new Date(now.getTime() + cfg.promoteCooldownSec * 1000);
    return { ok: false, code: "on_cooldown", retryAt };
  }

  return {
    ok: true,
    roleId: row.promoteRoleId,
    cooldownSec: row.promoteCooldownSec,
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
  const linkRows = await ctx.db
    .select({ steamId: discordLinks.steamId })
    .from(discordLinks)
    .where(eq(discordLinks.discordUserId, params.discordUserId))
    .limit(1);

  const link = linkRows[0];
  if (!link) {
    return {
      content: `Link your Warfork Ranked Steam account at ${ctx.env.publicSiteUrl}/profile and run \`/link\` before using \`/promote\`.`,
      ephemeral: true,
      allowedMentions: NO_MENTIONS,
    };
  }

  if (await isSteamIdBanned(ctx.db, link.steamId)) {
    return {
      content: BANNED_PLAYER_NOTICE,
      ephemeral: true,
      allowedMentions: NO_MENTIONS,
    };
  }

  const [chCtx, profileRows] = await Promise.all([
    resolveChannelContext(ctx.db, params.guildId, params.channelId),
    ctx.db
      .select({ defaultRegion: playerProfiles.defaultRegion })
      .from(playerProfiles)
      .where(eq(playerProfiles.steamId, link.steamId))
      .limit(1),
  ]);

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

  const parsed = parseQueueSpec(params.rawQueueInput, {
    playerDefaultRegion: profileRows[0]?.defaultRegion ?? null,
    serverDefaultRegion: chCtx.serverConfig?.defaultRegion ?? null,
    allowedRegions: chCtx.allowedRegions,
  });
  if (!parsed.ok) {
    return {
      content: parsed.error,
      ephemeral: true,
      allowedMentions: NO_MENTIONS,
    };
  }

  if (parsed.spec.mappoolSlug) {
    const { mappoolNotFound } = await loadCandidateDuelMaps(
      ctx.db,
      parsed.spec.mappoolSlug,
    );
    if (mappoolNotFound) {
      return {
        content: `Mappool \`${escapeDiscordMarkdown(parsed.spec.mappoolSlug)}\` was not found or is inactive.`,
        ephemeral: true,
        allowedMentions: NO_MENTIONS,
      };
    }
  }

  const now = new Date();
  const claim = await claimPromoteCooldown(ctx.db, params.guildId, now);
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

  const mappoolCond = parsed.spec.mappoolSlug
    ? eq(pickupQueueEntries.mappoolSlug, parsed.spec.mappoolSlug)
    : isNull(pickupQueueEntries.mappoolSlug);

  const queuedRows = await ctx.db
    .select({
      steamId: pickupQueueEntries.steamId,
      discordUserId: pickupQueueEntries.discordUserId,
    })
    .from(pickupQueueEntries)
    .where(
      and(
        eq(pickupQueueEntries.poolScope, chCtx.poolScope),
        eq(pickupQueueEntries.gametype, "duel"),
        eq(pickupQueueEntries.region, parsed.spec.region),
        mappoolCond,
        gt(pickupQueueEntries.expiresAt, now),
      ),
    );

  const queueLabel = formatQueueLabel(
    parsed.spec.region,
    parsed.spec.mappoolSlug,
  );
  const queuedCount = queuedRows.length;
  const needed = Math.max(1, 2 - queuedCount);

  let queuedLine = "_Queue is currently empty — be the first to join!_";
  if (queuedCount > 0) {
    const contexts = await resolvePlayerContexts(
      ctx.db,
      queuedRows.map((r) => r.steamId),
      { region: parsed.spec.region },
    );
    queuedLine = queuedRows
      .map((r) => {
        const c = contexts.get(r.steamId);
        return `**${c?.escapedDisplayName ?? "Player"}** (${c?.regionalBadge ?? "Unranked"})`;
      })
      .join(", ");
  }

  const embed = new EmbedBuilder()
    .setColor(COLOR_PROMOTE)
    .setTitle(`📣 ${escapeDiscordMarkdown(queueLabel)} — +${needed} Needed!`)
    .setDescription(
      [
        `Current queue (**${queuedCount}/2**): ${queuedLine}`,
        "Click the **Live Sticky Queue Panel** or run `/add` to play!",
      ].join("\n"),
    )
    .setFooter({ text: `Warfork Ranked · ${chCtx.scopeLabel === "private" ? "Private Pool" : "Global Pool"}` })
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

  const regionOpt = interaction.options.getString("region")?.trim() ?? "";
  const poolOpt = interaction.options.getString("pool")?.trim() ?? "";
  const rawQueueInput = [regionOpt, poolOpt].filter(Boolean).join(" ");

  const payload = await executePromoteAction(ctx, {
    discordUserId: interaction.user.id,
    guildId: interaction.guildId,
    channelId: interaction.channelId,
    rawQueueInput,
  });

  await sendDeferredCommandPayload(interaction, payload);
}
