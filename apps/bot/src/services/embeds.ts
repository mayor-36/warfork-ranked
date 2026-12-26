import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  type MessageCreateOptions,
  type MessageEditOptions,
} from "discord.js";
import type { GameMap, PickupMatch, PickupMatchPlayer } from "@warfork-ranked/db";
import {
  ENABLED_REGIONS,
  escapeDiscordMarkdown,
  formatRatingBadge,
  formatRatingDelta,
  getRegionLabel,
} from "@warfork-ranked/shared";
import type { BotEnv } from "../env.js";
import type { MatchResultView } from "./matchCorrelation.js";
import {
  resolveMapThumbnailUrl,
  type ResolvedPlayerContext,
} from "./playerContext.js";
import type { ProvisionedServerInfo } from "./workerClient.js";

const COLOR_BRAND = 0x3b82f6;
const COLOR_CHECK_IN = 0xf59e0b;
const COLOR_ACTIVE = 0x10b981;
const COLOR_ENDED = 0x64748b;

export const NO_MENTIONS = { parse: [] as const };

export function formatQueueLabel(
  region: string,
  mappoolSlug: string | null,
): string {
  const regionLabel = getRegionLabel(region);
  return mappoolSlug ? `Duel ${regionLabel} · ${mappoolSlug}` : `Duel ${regionLabel}`;
}

export function buildCheckInMessage(params: {
  pickup: PickupMatch;
  players: readonly PickupMatchPlayer[];
  playerContexts: ReadonlyMap<string, ResolvedPlayerContext>;
}): MessageCreateOptions {
  const unready = params.players.filter((p) => !p.isReady);
  const ready = params.players.filter((p) => p.isReady);
  const expiresUnix = Math.floor(
    (params.pickup.checkInExpiresAt?.getTime() ?? Date.now() + 60_000) / 1000,
  );
  const queueLabel = formatQueueLabel(
    params.pickup.region,
    params.pickup.mappoolSlug,
  );

  const lines = params.players.map((p) => {
    const ctx = params.playerContexts.get(p.steamId);
    const name = ctx?.escapedDisplayName ?? "Player";
    const badge =
      ctx?.regionalBadge ??
      formatRatingBadge(p.ratingBefore, p.isProvisionalBefore);
    const status = p.isReady ? "✅ Ready" : "⏳ Waiting";
    return `${status} — **${name}** (${badge}) <@${p.discordUserId}>`;
  });

  const embed = new EmbedBuilder()
    .setColor(COLOR_CHECK_IN)
    .setTitle(`Pickup #${params.pickup.id} — Ready Check (${queueLabel})`)
    .setDescription(
      [
        ...lines,
        "",
        `Check-in expires <t:${expiresUnix}:R>.`,
        unready.length > 0
          ? "Click **Ready** to start immediately or **Decline** to leave the queue (no cooldown)."
          : "All players ready!",
      ].join("\n"),
    )
    .setTimestamp();

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`wfr:checkin:ready:${params.pickup.id}`)
      .setLabel("Ready")
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`wfr:checkin:decline:${params.pickup.id}`)
      .setLabel("Decline")
      .setStyle(ButtonStyle.Danger),
  );

  const mentionIds =
    unready.length > 0
      ? unready.map((p) => p.discordUserId)
      : ready.map((p) => p.discordUserId);

  return {
    content:
      unready.length > 0
        ? `${unready.map((p) => `<@${p.discordUserId}>`).join(" ")} — your **${escapeDiscordMarkdown(queueLabel)}** match is ready! Please check in.`
        : undefined,
    embeds: [embed],
    components: [row],
    allowedMentions: {
      parse: [],
      users: mentionIds,
    },
  };
}

export function buildMatchStartedMessage(params: {
  pickup: PickupMatch;
  players: readonly PickupMatchPlayer[];
  playerContexts: ReadonlyMap<string, ResolvedPlayerContext>;
  pickedMap: Pick<GameMap, "slug" | "displayName" | "thumbnailR2Key">;
  maxRerolls: number;
  server: ProvisionedServerInfo | null;
  serverWarning?: string | null;
  env: Pick<BotEnv, "publicSiteUrl" | "r2PublicBaseUrl">;
  includePings?: boolean;
}): MessageCreateOptions {
  const queueLabel = formatQueueLabel(
    params.pickup.region,
    params.pickup.mappoolSlug,
  );
  const rerollVotes = params.players.filter((p) => p.wantsReroll).length;
  const cancelVotes = params.players.filter((p) => p.wantsCancel).length;

  const playerLines = params.players.map((p) => {
    const ctx = params.playerContexts.get(p.steamId);
    const name = ctx?.escapedDisplayName ?? "Player";
    const regBadge =
      ctx?.regionalBadge ??
      formatRatingBadge(p.ratingBefore, p.isProvisionalBefore);
    const mapBadge = ctx?.mapBadge
      ? ` · ${escapeDiscordMarkdown(params.pickedMap.slug)}: **${ctx.mapBadge}**`
      : ` · ${escapeDiscordMarkdown(params.pickedMap.slug)}: Unplayed`;
    return `• **${name}** (<@${p.discordUserId}>) — Duel: **${regBadge}**${mapBadge}`;
  });

  const serverFieldValue = params.server
    ? [
        `**${escapeDiscordMarkdown(params.server.name)}**`,
        `Console: \`/connect ${params.server.connectAddress}\``,
        `Steam: steam://connect/${params.server.connectAddress}`,
        ...(params.serverWarning
          ? [`⚠️ ${escapeDiscordMarkdown(params.serverWarning)}`]
          : []),
      ].join("\n")
    : [
        "⚠️ **No idle regional server was assigned automatically.**",
        params.serverWarning
          ? escapeDiscordMarkdown(params.serverWarning)
          : "All servers in this region may currently be busy or offline.",
        "Click **Retry Server Assign** once a server frees up, or join any open Warfork Ranked server in this region.",
      ].join("\n");

  const expiresUnix = params.pickup.expiresAt
    ? Math.floor(params.pickup.expiresAt.getTime() / 1000)
    : null;

  const embed = new EmbedBuilder()
    .setColor(COLOR_ACTIVE)
    .setTitle(`Pickup #${params.pickup.id} — Match Started (${queueLabel})`)
    .setDescription(playerLines.join("\n"))
    .addFields(
      {
        name: "Map",
        value: `**${escapeDiscordMarkdown(params.pickedMap.displayName)}** (\`${params.pickedMap.slug}\`)${
          params.pickup.rerollCount > 0
            ? ` · Rerolls: ${params.pickup.rerollCount}/${params.maxRerolls}`
            : ""
        }`,
        inline: true,
      },
      {
        name: "Server",
        value: serverFieldValue,
        inline: false,
      },
    )
    .setThumbnail(resolveMapThumbnailUrl(params.pickedMap, params.env))
    .setFooter({
      text: expiresUnix
        ? `Bo1 Duel · Auto-expires if unplayed`
        : "Bo1 Duel · Warfork Ranked",
    })
    .setTimestamp();

  if (expiresUnix) {
    embed.addFields({
      name: "Auto-Expiry",
      value: `<t:${expiresUnix}:R>`,
      inline: true,
    });
  }

  const buttons: ButtonBuilder[] = [
    new ButtonBuilder()
      .setCustomId(`wfr:match:reroll:${params.pickup.id}`)
      .setLabel(`Reroll Map (${rerollVotes}/2)`)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(params.pickup.rerollCount >= params.maxRerolls),
    new ButtonBuilder()
      .setCustomId(`wfr:match:cancel:${params.pickup.id}`)
      .setLabel(`Cancel Match (${cancelVotes}/2)`)
      .setStyle(ButtonStyle.Danger),
  ];

  if (!params.server) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`wfr:match:retry_server:${params.pickup.id}`)
        .setLabel("Retry Server Assign")
        .setStyle(ButtonStyle.Primary),
    );
  }

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons);
  const playerIds = params.players.map((p) => p.discordUserId);

  return {
    content:
      params.includePings !== false
        ? `${playerIds.map((id) => `<@${id}>`).join(" ")} — **Pickup #${params.pickup.id}** is live on **${escapeDiscordMarkdown(params.pickedMap.displayName)}**!`
        : undefined,
    embeds: [embed],
    components: [row],
    allowedMentions: {
      parse: [],
      users: params.includePings !== false ? playerIds : [],
    },
  };
}

export function buildMatchEndedEdit(params: {
  pickup: PickupMatch;
  headline: string;
  detail?: string;
}): MessageEditOptions {
  const queueLabel = formatQueueLabel(
    params.pickup.region,
    params.pickup.mappoolSlug,
  );
  const embed = new EmbedBuilder()
    .setColor(COLOR_ENDED)
    .setTitle(`Pickup #${params.pickup.id} — ${params.headline} (${queueLabel})`)
    .setDescription(params.detail ?? "This pickup match is no longer active.")
    .setTimestamp();

  return {
    embeds: [embed],
    components: [],
    allowedMentions: { parse: [] },
  };
}

export interface StickyQueueBucketView {
  region: string;
  mappoolSlug: string | null;
  players: Array<{
    discordUserId: string;
    escapedDisplayName: string;
    regionalBadge: string;
    expiresAt: Date;
  }>;
}

export interface StickyActiveMatchView {
  pickupId: number;
  region: string;
  mappoolSlug: string | null;
  status: string;
  pickedMapSlug: string | null;
  serverName: string | null;
  playerNames: string[];
}

export function buildStickyPanelMessage(params: {
  scopeLabel: "global" | "private";
  allowedRegions: readonly string[] | null;
  activeMappools: ReadonlyArray<{ slug: string; displayName: string }>;
  buckets: readonly StickyQueueBucketView[];
  activeMatches: readonly StickyActiveMatchView[];
  lockedMappool?: string | null;
  lockedMappoolDisplayName?: string | null;
  configuredLockedMappool?: string | null;
  lockedMappoolFallback?: boolean;
}): MessageCreateOptions {
  const regions =
    params.allowedRegions && params.allowedRegions.length > 0
      ? params.allowedRegions
      : [...ENABLED_REGIONS];

  const lockedMappool = params.lockedMappool ?? null;
  const scopeText =
    params.scopeLabel === "private" ? "Private Server Pool" : "Global Pool";
  const lockSuffix =
    lockedMappool === "default"
      ? " · Default Pool Only"
      : lockedMappool
        ? ` · ${params.lockedMappoolDisplayName ?? lockedMappool}`
        : "";

  const queueLines: string[] = [];
  if (params.buckets.length === 0) {
    queueLines.push(
      "_No players currently queued. Click a button below or use `/add` to join!_",
    );
  } else {
    for (const bucket of params.buckets) {
      const label = formatQueueLabel(bucket.region, bucket.mappoolSlug);
      const members = bucket.players
        .map((p) => `**${p.escapedDisplayName}** (${p.regionalBadge})`)
        .join(", ");
      queueLines.push(
        `• **${escapeDiscordMarkdown(label)}** (${bucket.players.length}/2): ${members}`,
      );
    }
  }

  const footerText =
    params.lockedMappoolFallback && params.configuredLockedMappool
      ? `Locked pool "${params.configuredLockedMappool}" is inactive — using Default Pool · /add · /remove`
      : "Link once with /link · Join with buttons or /add · Leave with /remove";

  const embed = new EmbedBuilder()
    .setColor(COLOR_BRAND)
    .setTitle(
      `Warfork Ranked — Live Duel Pickups (${scopeText}${lockSuffix})`.slice(
        0,
        256,
      ),
    )
    .addFields({
      name: "Active Queues",
      value: queueLines.join("\n").slice(0, 1024),
    })
    .setFooter({
      text: footerText.slice(0, 2048),
    })
    .setTimestamp();

  if (params.activeMatches.length > 0) {
    const matchLines = params.activeMatches.slice(0, 8).map((m) => {
      const label = formatQueueLabel(m.region, m.mappoolSlug);
      const vs = m.playerNames.join(" vs ");
      const statusText =
        m.status === "check_in"
          ? "⏳ Check-in"
          : `🗺️ \`${m.pickedMapSlug ?? "tbd"}\`${
              m.serverName ? ` · ${escapeDiscordMarkdown(m.serverName)}` : ""
            }`;
      return `• **#${m.pickupId}** (${escapeDiscordMarkdown(label)}): ${vs} — ${statusText}`;
    });
    embed.addFields({
      name: "Ongoing Pickups",
      value: matchLines.join("\n").slice(0, 1024),
    });
  }

  const rows: ActionRowBuilder<ButtonBuilder>[] = [];

  if (lockedMappool !== null && lockedMappool !== "default") {
    // Locked to a specific custom or live cup mappool: only show Join buttons for that pool + Leave All
    const lockedRow = new ActionRowBuilder<ButtonBuilder>();
    for (const region of regions.slice(0, 4)) {
      lockedRow.addComponents(
        new ButtonBuilder()
          .setCustomId(`wfr:panel:join:${region}:${lockedMappool}`)
          .setLabel(`Join ${getRegionLabel(region)} ${lockedMappool}`.slice(0, 80))
          .setStyle(ButtonStyle.Primary),
      );
    }
    lockedRow.addComponents(
      new ButtonBuilder()
        .setCustomId("wfr:panel:leave")
        .setLabel("Leave All")
        .setStyle(ButtonStyle.Danger),
    );
    rows.push(lockedRow);
  } else {
    // Row 1: default regional Join buttons (up to 4) + Leave All button
    const primaryRow = new ActionRowBuilder<ButtonBuilder>();
    for (const region of regions.slice(0, 4)) {
      primaryRow.addComponents(
        new ButtonBuilder()
          .setCustomId(`wfr:panel:join:${region}:_`)
          .setLabel(`Join ${getRegionLabel(region)}`)
          .setStyle(ButtonStyle.Primary),
      );
    }
    primaryRow.addComponents(
      new ButtonBuilder()
        .setCustomId("wfr:panel:leave")
        .setLabel("Leave All")
        .setStyle(ButtonStyle.Danger),
    );
    rows.push(primaryRow);

    // Additional rows for active live cup & custom mappools (only when unlocked)
    if (lockedMappool === null) {
      const cupButtons: ButtonBuilder[] = [];
      for (const pool of params.activeMappools) {
        for (const region of regions) {
          if (cupButtons.length >= 15) {
            break;
          }
          cupButtons.push(
            new ButtonBuilder()
              .setCustomId(`wfr:panel:join:${region}:${pool.slug}`)
              .setLabel(`Join ${getRegionLabel(region)} ${pool.slug}`.slice(0, 80))
              .setStyle(ButtonStyle.Secondary),
          );
        }
      }

      for (let i = 0; i < cupButtons.length && rows.length < 5; i += 5) {
        rows.push(
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            ...cupButtons.slice(i, i + 5),
          ),
        );
      }
    }
  }

  return {
    embeds: [embed],
    components: rows,
    allowedMentions: { parse: [] },
  };
}

export function buildWhoEmbed(params: {
  scopeLabel: "global" | "private";
  regionFilter: string | null;
  buckets: readonly StickyQueueBucketView[];
  activeMatches: readonly StickyActiveMatchView[];
  lockedMappool?: string | null;
  lockedMappoolDisplayName?: string | null;
  configuredLockedMappool?: string | null;
  lockedMappoolFallback?: boolean;
}): EmbedBuilder {
  const titleSuffix = params.regionFilter
    ? ` — ${getRegionLabel(params.regionFilter)}`
    : "";
  const lockedMappool = params.lockedMappool ?? null;
  const lockSuffix =
    lockedMappool === "default"
      ? " · Default Pool"
      : lockedMappool
        ? ` · ${params.lockedMappoolDisplayName ?? lockedMappool}`
        : "";
  const embed = new EmbedBuilder()
    .setColor(COLOR_BRAND)
    .setTitle(
      `Active Pickups (${
        params.scopeLabel === "private" ? "Private Pool" : "Global Pool"
      }${lockSuffix})${titleSuffix}`.slice(0, 256),
    )
    .setTimestamp();

  if (params.lockedMappoolFallback && params.configuredLockedMappool) {
    embed.setFooter({
      text: `Locked pool "${params.configuredLockedMappool}" is inactive — showing Default Pool`,
    });
  }

  if (params.buckets.length === 0) {
    embed.addFields({
      name: "Queues",
      value: "_No players currently queued._",
    });
  } else {
    const lines = params.buckets.map((bucket) => {
      const label = formatQueueLabel(bucket.region, bucket.mappoolSlug);
      const members = bucket.players
        .map((p) => {
          const expUnix = Math.floor(p.expiresAt.getTime() / 1000);
          return `**${p.escapedDisplayName}** (${p.regionalBadge}, exp <t:${expUnix}:R>)`;
        })
        .join(", ");
      return `• **${escapeDiscordMarkdown(label)}** (${bucket.players.length}/2): ${members}`;
    });
    embed.addFields({
      name: "Queues",
      value: lines.join("\n").slice(0, 1024),
    });
  }

  if (params.activeMatches.length > 0) {
    const lines = params.activeMatches.slice(0, 10).map((m) => {
      const label = formatQueueLabel(m.region, m.mappoolSlug);
      const vs = m.playerNames.join(" vs ");
      const statusText =
        m.status === "check_in"
          ? "⏳ Check-in"
          : `🗺️ \`${m.pickedMapSlug ?? "tbd"}\`${
              m.serverName ? ` · ${escapeDiscordMarkdown(m.serverName)}` : ""
            }`;
      return `• **#${m.pickupId}** (${escapeDiscordMarkdown(label)}): ${vs} — ${statusText}`;
    });
    embed.addFields({
      name: "Ongoing Matches",
      value: lines.join("\n").slice(0, 1024),
    });
  }

  return embed;
}

export function formatDurationMmSs(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function buildMatchResultEmbed(params: {
  result: MatchResultView;
  pickup?: Pick<PickupMatch, "id" | "region" | "mappoolSlug"> | null;
}): MessageCreateOptions {
  const { result, pickup } = params;
  const p0 = result.participants[0];
  const p1 = result.participants[1];

  const title = pickup
    ? `Pickup #${pickup.id} — Match Result (${formatQueueLabel(pickup.region, pickup.mappoolSlug)})`
    : result.isRanked
      ? `Ranked Duel Result — ${getRegionLabel(result.region)}`
      : `Duel Result — ${getRegionLabel(result.region)}`;

  const headline =
    p0 && p1
      ? result.winnerTeam !== null
        ? `🏆 **${p0.escapedDisplayName}** ${p0.score} – ${p1.score} **${p1.escapedDisplayName}**`
        : `🤝 **${p0.escapedDisplayName}** ${p0.score} – ${p1.score} **${p1.escapedDisplayName}** (Draw)`
      : `Match #${result.matchId} completed`;

  const badges: string[] = [];
  if (result.overtimeSeconds > 0) {
    badges.push(`+${formatDurationMmSs(result.overtimeSeconds)} OT`);
  }
  if (result.forfeit) {
    badges.push("Forfeit");
  }
  if (!result.isRanked) {
    badges.push("Unranked");
  }

  const metaLine = [
    `🗺️ **${escapeDiscordMarkdown(result.mapDisplayName)}** (\`${result.mapSlug}\`)`,
    `⏱️ ${formatDurationMmSs(result.durationSeconds)}`,
    ...(badges.length > 0 ? [`🏷️ ${badges.join(" · ")}`] : []),
    `🖥️ ${escapeDiscordMarkdown(result.serverName)}`,
  ].join(" · ");

  const playerLines = result.participants.map((p) => {
    const ratingText =
      p.ratingBefore !== null &&
      p.ratingAfter !== null &&
      p.ratingDelta !== null
        ? formatRatingDelta(p.ratingBefore, p.ratingAfter, p.ratingDelta)
        : result.isRanked
          ? "Unranked"
          : "Unranked match";
    const rankText = p.rankSummary ? ` · ${p.rankSummary.label}` : "";
    const statsText = `${p.frags}F/${p.deaths}D · ${p.damageGiven.toLocaleString("en-US")} dmg`;
    return `• **${p.escapedDisplayName}** (${p.score}) — **${ratingText}**${rankText}\n  ${statsText}`;
  });

  const links = [`[Match Details](${result.matchUrl})`];
  if (result.demoUrl) {
    links.push(`[Download Demo](${result.demoUrl})`);
  }

  const embed = new EmbedBuilder()
    .setColor(result.isRanked ? COLOR_ACTIVE : COLOR_ENDED)
    .setTitle(title.slice(0, 256))
    .setURL(result.matchUrl)
    .setDescription([headline, metaLine].join("\n").slice(0, 4096))
    .addFields(
      {
        name: "Players & Rating Changes",
        value:
          playerLines.length > 0
            ? playerLines.join("\n").slice(0, 1024)
            : "_No player stats recorded._",
        inline: false,
      },
      {
        name: "Links",
        value: links.join(" · "),
        inline: false,
      },
    )
    .setThumbnail(result.mapThumbnailUrl)
    .setFooter({
      text: `Match #${result.matchId} · Warfork Ranked`,
    })
    .setTimestamp(result.endedAt);

  return {
    embeds: [embed],
    allowedMentions: NO_MENTIONS,
  };
}
