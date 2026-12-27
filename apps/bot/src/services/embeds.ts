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
  getPickupQueueConfig,
  getRegionLabel,
  isSupportedPickupGametype,
  isUnrankedGametype,
  stripWarforkColors,
  type PickupGametype,
} from "@warfork-ranked/shared";
import type { BotEnv } from "../env.js";
import type { MatchResultView } from "./matchCorrelation.js";
import {
  resolveMapThumbnailUrl,
  type ResolvedPlayerContext,
} from "./playerContext.js";
import type {
  ProbedCommunityServerInfo,
  ProvisionedServerInfo,
} from "./workerClient.js";

const COLOR_BRAND = 0x3b82f6;
const COLOR_CHECK_IN = 0xf59e0b;
const COLOR_ACTIVE = 0x10b981;
const COLOR_ENDED = 0x64748b;

export const NO_MENTIONS = { parse: [] as const };

export function formatQueueLabel(
  region: string,
  mappoolSlug: string | null,
  gametype: string = "duel",
): string {
  if (gametype === "unranked-duel") {
    return "Unranked Duel";
  }
  if (gametype === "unranked-bomb") {
    return "Unranked Bomb";
  }
  const regionLabel = getRegionLabel(region);
  return mappoolSlug
    ? `Ranked Duel ${regionLabel} · ${mappoolSlug}`
    : `Ranked Duel ${regionLabel}`;
}

export function buildCheckInMessage(params: {
  pickup: PickupMatch;
  players: readonly PickupMatchPlayer[];
  playerContexts?: ReadonlyMap<string, ResolvedPlayerContext>;
  displayNamesByDiscordId?: ReadonlyMap<string, string>;
}): MessageCreateOptions {
  const unready = params.players.filter((p) => !p.isReady);
  const ready = params.players.filter((p) => p.isReady);
  const expiresUnix = Math.floor(
    (params.pickup.checkInExpiresAt?.getTime() ?? Date.now() + 60_000) / 1000,
  );
  const isUnranked = isUnrankedGametype(params.pickup.gametype);
  const queueLabel = formatQueueLabel(
    params.pickup.region,
    params.pickup.mappoolSlug,
    params.pickup.gametype,
  );

  const lines = params.players.map((p) => {
    const status = p.isReady ? "✅ Ready" : "⏳ Waiting";
    if (isUnranked) {
      const name =
        params.displayNamesByDiscordId?.get(p.discordUserId) ??
        escapeDiscordMarkdown(p.discordDisplayName?.trim() || "Player");
      return `${status} — **${name}** <@${p.discordUserId}>`;
    }
    const ctx = p.steamId ? params.playerContexts?.get(p.steamId) : undefined;
    const name = ctx?.escapedDisplayName ?? "Player";
    const badge =
      ctx?.regionalBadge ??
      formatRatingBadge(p.ratingBefore, p.isProvisionalBefore);
    return `${status} — **${name}** (${badge}) <@${p.discordUserId}>`;
  });

  const embed = new EmbedBuilder()
    .setColor(COLOR_CHECK_IN)
    .setTitle(
      `Pickup #${params.pickup.id} — Ready Check (${queueLabel} · ${ready.length}/${params.players.length} Ready)`.slice(
        0,
        256,
      ),
    )
    .setDescription(
      [
        ...lines,
        "",
        `Check-in expires <t:${expiresUnix}:R>.`,
        unready.length > 0
          ? "Click **Ready** to confirm or **Decline** to leave the queue (no cooldown)."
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
        ? `${unready.map((p) => `<@${p.discordUserId}>`).join(" ")} — your **${escapeDiscordMarkdown(queueLabel)}** pickup is ready! Please check in.`
        : undefined,
    embeds: [embed],
    components: [row],
    allowedMentions: {
      parse: [],
      users: mentionIds,
    },
  };
}

const MAX_EMBED_FIELD_CHARS = 1000;
const MAX_TOTAL_SERVER_FIELD_CHARS = 4500;
const MAX_SERVER_FIELDS = 20;

function stripUnsafeInlineChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      continue;
    }
    const ch = value[i]!;
    if (ch === "`") {
      continue;
    }
    out += ch;
  }
  return out;
}

function sanitizeCommunityMapName(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  const clean = stripUnsafeInlineChars(stripWarforkColors(raw))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 48);
  return clean.length > 0 ? clean : null;
}

function sanitizeCommunityPassword(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  const clean = stripUnsafeInlineChars(raw).trim().slice(0, 64);
  return clean.length > 0 ? clean : null;
}

function formatCommunityServerBlock(server: ProbedCommunityServerInfo): string {
  const safeLocation = escapeDiscordMarkdown(server.locationLabel);
  const safeMap = sanitizeCommunityMapName(server.mapName);
  const safeClients = Math.min(
    256,
    Math.max(0, Math.trunc(server.clients ?? server.activePlayers ?? 0)),
  );
  const safeMaxPlayers = Math.min(
    256,
    Math.max(0, Math.trunc(server.maxPlayers ?? 0)),
  );
  const statusLine = server.isOnline
    ? `🟢 **${safeLocation}** — ${safeClients}/${safeMaxPlayers}${
        safeMap ? ` · map \`${safeMap}\`` : ""
      }`
    : `🔴 **${safeLocation}** — Status unavailable`;

  const safePassword = sanitizeCommunityPassword(server.password);
  if (safePassword) {
    return [
      statusLine,
      `Password: \`${safePassword}\``,
      `Console: \`/password ${safePassword}; connect ${server.connectAddress}\``,
      `Steam: steam://connect/${server.connectAddress}/${safePassword}`,
    ].join("\n");
  }

  return [
    statusLine,
    `Console: \`/connect ${server.connectAddress}\``,
    `Steam: steam://connect/${server.connectAddress}`,
  ].join("\n");
}

function chunkServerBlocks(blocks: readonly string[]): {
  chunks: string[];
  omittedCount: number;
} {
  const chunks: string[] = [];
  let current = "";
  let totalChars = 0;
  let includedCount = 0;

  for (const rawBlock of blocks) {
    const block = rawBlock.slice(0, MAX_EMBED_FIELD_CHARS);
    const candidate = current ? `${current}\n\n${block}` : block;
    if (candidate.length <= MAX_EMBED_FIELD_CHARS) {
      const addedLen = current ? block.length + 2 : block.length;
      if (totalChars + addedLen > MAX_TOTAL_SERVER_FIELD_CHARS) {
        break;
      }
      current = candidate;
      totalChars += addedLen;
      includedCount += 1;
    } else {
      if (current.length > 0) {
        if (chunks.length + 1 >= MAX_SERVER_FIELDS) {
          break;
        }
        chunks.push(current);
      }
      if (
        chunks.length >= MAX_SERVER_FIELDS ||
        totalChars + block.length > MAX_TOTAL_SERVER_FIELD_CHARS
      ) {
        current = "";
        break;
      }
      current = block;
      totalChars += block.length;
      includedCount += 1;
    }
  }

  if (current.length > 0 && chunks.length < MAX_SERVER_FIELDS) {
    chunks.push(current);
  }

  const omittedCount = Math.max(0, blocks.length - includedCount);
  if (omittedCount > 0 && chunks.length > 0) {
    const note = `\n\n_… and ${omittedCount} more server(s) configured._`;
    const lastIdx = chunks.length - 1;
    const last = chunks[lastIdx]!;
    if (last.length + note.length <= 1024) {
      chunks[lastIdx] = `${last}${note}`;
    } else if (chunks.length < MAX_SERVER_FIELDS) {
      chunks.push(`_… and ${omittedCount} more server(s) configured._`);
    }
  }

  return { chunks, omittedCount };
}

export function buildUnrankedPoppedMessage(params: {
  pickup: PickupMatch;
  players: readonly PickupMatchPlayer[];
  displayNamesByDiscordId: ReadonlyMap<string, string>;
  servers: readonly ProbedCommunityServerInfo[];
  statusUnavailable?: boolean;
  includePings?: boolean;
}): MessageCreateOptions {
  const isBomb = params.pickup.gametype === "unranked-bomb";
  const queueLabel = formatQueueLabel(
    params.pickup.region,
    params.pickup.mappoolSlug,
    params.pickup.gametype,
  );
  const playerIds = params.players.map((p) => p.discordUserId);
  const playerLines = params.players.map((p) => {
    const name =
      params.displayNamesByDiscordId.get(p.discordUserId) ??
      escapeDiscordMarkdown(p.discordDisplayName?.trim() || "Player");
    return `• **${name}** (<@${p.discordUserId}>)`;
  });

  const descriptionLines = [...playerLines];
  if (params.statusUnavailable) {
    descriptionLines.push(
      "",
      "⚠️ _Live server status temporarily unavailable — showing configured community server addresses._",
    );
  }

  const embed = new EmbedBuilder()
    .setColor(COLOR_ACTIVE)
    .setTitle(`Pickup #${params.pickup.id} — ${queueLabel} Ready!`)
    .setDescription(descriptionLines.join("\n").slice(0, 4096))
    .setFooter({
      text: isBomb
        ? "Unranked Bomb · 6-Player Pickup · Untracked (pick teams & map in-game)"
        : "Unranked Duel · 2-Player Pickup · Untracked (pick map in-game)",
    })
    .setTimestamp();

  if (params.servers.length === 0) {
    embed.addFields({
      name: "Available Servers",
      value:
        "_No community servers are currently configured for this mode — pick any public server in-game!_",
      inline: false,
    });
  } else {
    const blocks = params.servers.map(formatCommunityServerBlock);
    const { chunks } = chunkServerBlocks(blocks);
    chunks.forEach((chunk, index) => {
      embed.addFields({
        name: index === 0 ? "Available Servers" : "Available Servers (cont.)",
        value: chunk,
        inline: false,
      });
    });
  }

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`wfr:unranked:refresh_servers:${params.pickup.id}`)
      .setLabel("Refresh Server Status")
      .setStyle(ButtonStyle.Secondary),
  );

  return {
    content:
      params.includePings !== false
        ? `${playerIds.map((id) => `<@${id}>`).join(" ")} — **${escapeDiscordMarkdown(queueLabel)}** Pickup **#${params.pickup.id}** is ready!`
        : undefined,
    embeds: [embed],
    components: [row],
    allowedMentions: {
      parse: [],
      users: params.includePings !== false ? playerIds : [],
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
    params.pickup.gametype,
  );
  const rerollVotes = params.players.filter((p) => p.wantsReroll).length;
  const cancelVotes = params.players.filter((p) => p.wantsCancel).length;

  const playerLines = params.players.map((p) => {
    const ctx = p.steamId ? params.playerContexts.get(p.steamId) : undefined;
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
    params.pickup.gametype,
  );
  const embed = new EmbedBuilder()
    .setColor(COLOR_ENDED)
    .setTitle(`Pickup #${params.pickup.id} — ${params.headline} (${queueLabel})`)
    .setDescription(params.detail ?? "This pickup match is no longer active.")
    .setTimestamp();

  return {
    content: "",
    embeds: [embed],
    components: [],
    allowedMentions: { parse: [] },
  };
}

export interface StickyQueueBucketView {
  gametype?: PickupGametype;
  requiredPlayers?: number;
  region: string;
  mappoolSlug: string | null;
  players: Array<{
    discordUserId: string;
    escapedDisplayName: string;
    regionalBadge: string | null;
    expiresAt: Date;
  }>;
}

export interface StickyActiveMatchView {
  pickupId: number;
  gametype?: PickupGametype;
  region: string;
  mappoolSlug: string | null;
  status: string;
  pickedMapSlug: string | null;
  serverName: string | null;
  playerNames: string[];
}

export function buildStickyPanelMessage(params: {
  scopeLabel: "global" | "private";
  allowedGametypes?: readonly PickupGametype[];
  allowedRegions: readonly string[] | null;
  activeMappools: ReadonlyArray<{ slug: string; displayName: string }>;
  buckets: readonly StickyQueueBucketView[];
  activeMatches: readonly StickyActiveMatchView[];
  lockedMappool?: string | null;
  lockedMappoolDisplayName?: string | null;
  configuredLockedMappool?: string | null;
  lockedMappoolFallback?: boolean;
}): MessageCreateOptions {
  const allowedGametypes: readonly PickupGametype[] =
    params.allowedGametypes && params.allowedGametypes.length > 0
      ? params.allowedGametypes
      : ["duel"];
  const hasRankedDuel = allowedGametypes.includes("duel");
  const hasUnrankedDuel = allowedGametypes.includes("unranked-duel");
  const hasUnrankedBomb = allowedGametypes.includes("unranked-bomb");
  const hasAnyUnranked = hasUnrankedDuel || hasUnrankedBomb;

  const regions =
    params.allowedRegions && params.allowedRegions.length > 0
      ? params.allowedRegions
      : [...ENABLED_REGIONS];

  const lockedMappool = hasRankedDuel ? (params.lockedMappool ?? null) : null;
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
      const gt: PickupGametype =
        bucket.gametype && isSupportedPickupGametype(bucket.gametype)
          ? bucket.gametype
          : "duel";
      const required =
        bucket.requiredPlayers ?? getPickupQueueConfig(gt).requiredPlayers;
      const isUnranked = isUnrankedGametype(gt);
      const label = formatQueueLabel(bucket.region, bucket.mappoolSlug, gt);
      const members = bucket.players
        .map((p) =>
          isUnranked || !p.regionalBadge
            ? `**${p.escapedDisplayName}**`
            : `**${p.escapedDisplayName}** (${p.regionalBadge})`,
        )
        .join(", ");
      queueLines.push(
        `• **${escapeDiscordMarkdown(label)}** (${bucket.players.length}/${required}): ${members}`,
      );
    }
  }

  let footerText: string;
  if (hasRankedDuel && params.lockedMappoolFallback && params.configuredLockedMappool) {
    footerText = `Locked pool "${params.configuredLockedMappool}" is inactive — using Default Pool · /add · /remove`;
  } else if (!hasRankedDuel) {
    footerText =
      "No Steam link required · Join with buttons or /add · Leave with /remove";
  } else if (hasAnyUnranked) {
    footerText =
      "Ranked Duel requires /link · Unranked modes need no Steam link · /add · /remove";
  } else {
    footerText =
      "Link once with /link · Join with buttons or /add · Leave with /remove";
  }

  const panelHeading = !hasRankedDuel
    ? `Warfork Ranked — Unranked Pickups (${scopeText})`
    : hasAnyUnranked
      ? `Warfork Ranked — Live Pickups (${scopeText}${lockSuffix})`
      : `Warfork Ranked — Live Duel Pickups (${scopeText}${lockSuffix})`;

  const embed = new EmbedBuilder()
    .setColor(COLOR_BRAND)
    .setTitle(panelHeading.slice(0, 256))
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
      const gt = m.gametype ?? "duel";
      const label = formatQueueLabel(m.region, m.mappoolSlug, gt);
      const participantsText =
        m.playerNames.length > 2
          ? m.playerNames.join(", ")
          : m.playerNames.join(" vs ");
      const statusText =
        m.status === "check_in"
          ? "⏳ Check-in"
          : `🗺️ \`${m.pickedMapSlug ?? "tbd"}\`${
              m.serverName ? ` · ${escapeDiscordMarkdown(m.serverName)}` : ""
            }`;
      return `• **#${m.pickupId}** (${escapeDiscordMarkdown(label)}): ${participantsText} — ${statusText}`;
    });
    embed.addFields({
      name: "Ongoing Pickups",
      value: matchLines.join("\n").slice(0, 1024),
    });
  }

  const rows: ActionRowBuilder<ButtonBuilder>[] = [];

  if (!hasRankedDuel) {
    // Unranked-only channel: single row with Unranked Join button(s) + Leave All
    const unrankedRow = new ActionRowBuilder<ButtonBuilder>();
    if (hasUnrankedDuel) {
      unrankedRow.addComponents(
        new ButtonBuilder()
          .setCustomId("wfr:panel:join_unranked:unranked-duel")
          .setLabel("Join Unranked Duel")
          .setStyle(ButtonStyle.Success),
      );
    }
    if (hasUnrankedBomb) {
      unrankedRow.addComponents(
        new ButtonBuilder()
          .setCustomId("wfr:panel:join_unranked:unranked-bomb")
          .setLabel("Join Unranked Bomb")
          .setStyle(ButtonStyle.Success),
      );
    }
    unrankedRow.addComponents(
      new ButtonBuilder()
        .setCustomId("wfr:panel:leave")
        .setLabel("Leave All")
        .setStyle(ButtonStyle.Danger),
    );
    rows.push(unrankedRow);
  } else {
    // Ranked Duel (either Ranked-Duel-only or Mixed)
    if (lockedMappool !== null && lockedMappool !== "default") {
      const lockedRow = new ActionRowBuilder<ButtonBuilder>();
      for (const region of regions.slice(0, 4)) {
        lockedRow.addComponents(
          new ButtonBuilder()
            .setCustomId(`wfr:panel:join:${region}:${lockedMappool}`)
            .setLabel(
              `Join Ranked Duel ${getRegionLabel(region)} ${lockedMappool}`.slice(
                0,
                80,
              ),
            )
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
      const primaryRow = new ActionRowBuilder<ButtonBuilder>();
      for (const region of regions.slice(0, 4)) {
        primaryRow.addComponents(
          new ButtonBuilder()
            .setCustomId(`wfr:panel:join:${region}:_`)
            .setLabel(`Join Ranked Duel ${getRegionLabel(region)}`.slice(0, 80))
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
    }

    // Row 2 for unranked buttons in mixed channels
    if (hasAnyUnranked) {
      const unrankedRow = new ActionRowBuilder<ButtonBuilder>();
      if (hasUnrankedDuel) {
        unrankedRow.addComponents(
          new ButtonBuilder()
            .setCustomId("wfr:panel:join_unranked:unranked-duel")
            .setLabel("Join Unranked Duel")
            .setStyle(ButtonStyle.Success),
        );
      }
      if (hasUnrankedBomb) {
        unrankedRow.addComponents(
          new ButtonBuilder()
            .setCustomId("wfr:panel:join_unranked:unranked-bomb")
            .setLabel("Join Unranked Bomb")
            .setStyle(ButtonStyle.Success),
        );
      }
      rows.push(unrankedRow);
    }

    // Remaining rows (up to 5 total) for active live cup & custom mappools when unlocked
    if (lockedMappool === null) {
      const maxCupButtons = Math.max(0, (5 - rows.length) * 5);
      const cupButtons: ButtonBuilder[] = [];
      for (const pool of params.activeMappools) {
        for (const region of regions) {
          if (cupButtons.length >= maxCupButtons) {
            break;
          }
          cupButtons.push(
            new ButtonBuilder()
              .setCustomId(`wfr:panel:join:${region}:${pool.slug}`)
              .setLabel(
                `Join Ranked Duel ${getRegionLabel(region)} ${pool.slug}`.slice(
                  0,
                  80,
                ),
              )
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
  gametypeFilter?: PickupGametype | null;
  regionFilter: string | null;
  buckets: readonly StickyQueueBucketView[];
  activeMatches: readonly StickyActiveMatchView[];
  lockedMappool?: string | null;
  lockedMappoolDisplayName?: string | null;
  configuredLockedMappool?: string | null;
  lockedMappoolFallback?: boolean;
}): EmbedBuilder {
  const gametypeSuffix = params.gametypeFilter
    ? ` — ${
        params.gametypeFilter === "unranked-duel"
          ? "Unranked Duel"
          : params.gametypeFilter === "unranked-bomb"
            ? "Unranked Bomb"
            : "Ranked Duel"
      }`
    : "";
  const regionSuffix = params.regionFilter
    ? ` — ${getRegionLabel(params.regionFilter)}`
    : "";
  const showLock =
    !params.gametypeFilter || !isUnrankedGametype(params.gametypeFilter);
  const lockedMappool = showLock ? (params.lockedMappool ?? null) : null;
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
      }${lockSuffix})${gametypeSuffix}${regionSuffix}`.slice(0, 256),
    )
    .setTimestamp();

  if (showLock && params.lockedMappoolFallback && params.configuredLockedMappool) {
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
      const gt: PickupGametype =
        bucket.gametype && isSupportedPickupGametype(bucket.gametype)
          ? bucket.gametype
          : "duel";
      const required =
        bucket.requiredPlayers ?? getPickupQueueConfig(gt).requiredPlayers;
      const isUnranked = isUnrankedGametype(gt);
      const label = formatQueueLabel(bucket.region, bucket.mappoolSlug, gt);
      const members = bucket.players
        .map((p) => {
          const expUnix = Math.floor(p.expiresAt.getTime() / 1000);
          return isUnranked || !p.regionalBadge
            ? `**${p.escapedDisplayName}** (exp <t:${expUnix}:R>)`
            : `**${p.escapedDisplayName}** (${p.regionalBadge}, exp <t:${expUnix}:R>)`;
        })
        .join(", ");
      return `• **${escapeDiscordMarkdown(label)}** (${bucket.players.length}/${required}): ${members}`;
    });
    embed.addFields({
      name: "Queues",
      value: lines.join("\n").slice(0, 1024),
    });
  }

  if (params.activeMatches.length > 0) {
    const lines = params.activeMatches.slice(0, 10).map((m) => {
      const gt = m.gametype ?? "duel";
      const label = formatQueueLabel(m.region, m.mappoolSlug, gt);
      const participantsText =
        m.playerNames.length > 2
          ? m.playerNames.join(", ")
          : m.playerNames.join(" vs ");
      const statusText =
        m.status === "check_in"
          ? "⏳ Check-in"
          : `🗺️ \`${m.pickedMapSlug ?? "tbd"}\`${
              m.serverName ? ` · ${escapeDiscordMarkdown(m.serverName)}` : ""
            }`;
      return `• **#${m.pickupId}** (${escapeDiscordMarkdown(label)}): ${participantsText} — ${statusText}`;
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
