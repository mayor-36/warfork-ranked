import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  type Client as DiscordClient,
  type MessageCreateOptions,
  type TextBasedChannel,
} from "discord.js";
import {
  competitionDiscordChannels,
  competitionEventDeliveries,
  competitions,
  cupCeremonialDm,
  cupCeremonialDmResults,
  cupMatches,
  cupMatchGames,
  cupMatchVetoes,
  cupRegistrations,
  cupSettings,
  discordLinks,
  servers,
  type Competition,
  type CupCeremonialDm,
  type CupCeremonialDmResult,
  type CupMatch,
  type CupMatchGame,
  type CupSetting,
  type Database,
} from "@warfork-ranked/db";
import {
  escapeDiscordMarkdown,
  getMaxMapsForMatch,
  getRegionLabel,
  normalizeRegionSlug,
  SUPER_REGION_LABELS,
  type CompetitionSuperRegion,
  type CupBestOf,
  type CupVetoMode,
  type CupVetoVenue,
  type RegionSlug,
} from "@warfork-ranked/shared";
import type { BotEnv } from "../env.js";
import { defaultLogger, serializeError, type Logger } from "../logger.js";
import { NO_MENTIONS } from "./embeds.js";
import {
  resolvePlayerContexts,
  type ResolvedPlayerContext,
} from "./playerContext.js";
import type { ProvisionedServerInfo, WorkerBotClient } from "./workerClient.js";

const COLOR_CHECK_IN = 0xf59e0b;
const COLOR_DM = 0xf97316;
const COLOR_READY = 0x10b981;
const COLOR_RESULT = 0x3b82f6;
const COLOR_PODIUM = 0xeab308;

const PERMANENT_CHANNEL_ERROR_CODES = new Set([10003, 50001, 50013]);
const CLOSED_DM_ERROR_CODES = new Set([10013, 50007]);

const EVENT_KEY_CHECKIN_OPEN = "checkin_open";
const EVENT_KEY_CUP_COMPLETED = "cup_completed";

export const COMPETITION_EVENT_TYPES = [
  "check_in_opened",
  "ceremonial_dm_started",
  "ceremonial_dm_completed",
  "veto_started",
  "veto_completed",
  "match_ready",
  "match_completed",
  "competition_completed",
  "match_game_pulled",
] as const;

export type CompetitionEventType = (typeof COMPETITION_EVENT_TYPES)[number];

const COMPETITION_EVENT_TYPE_SET: ReadonlySet<string> = new Set(
  COMPETITION_EVENT_TYPES,
);

export interface CompetitionEventPayload {
  competitionType: "cup";
  eventType: CompetitionEventType;
  competitionId: number;
  cupMatchId?: number;
  manualProvisionRequest?: boolean;
}

export interface CupPlayerDisplay {
  steamId: string;
  seed: number | null;
  escapedDisplayName: string;
  discordUserId: string | null;
}

export interface CupRegistrationCounts {
  mainCount: number;
  waitlistCount: number;
  checkedInCount: number;
}

export interface CupManualProvisionResult {
  ok: boolean;
  server: ProvisionedServerInfo | null;
  mapSlug: string | null;
  warning?: string;
  alreadyInProgress?: boolean;
  alreadyAssigned?: boolean;
  notActive?: boolean;
}

export interface CupMatchVetoCardSummary {
  status: string;
  venue: string | null;
  pickedMaps: readonly string[];
  bannedMaps: readonly string[];
  discordThreadId?: string | null;
}

const inFlightCupProvisions = new Set<number>();
const inFlightDmProvisions = new Set<number>();

export function shouldDelayCupMatchProvisioning(
  vetoMode: string | null | undefined,
  vetoVenue: string | null | undefined,
): boolean {
  return (
    Boolean(vetoMode) &&
    vetoMode !== "none" &&
    (vetoVenue === "either" || vetoVenue === "discord_only")
  );
}

function getDiscordErrorCode(err: unknown): number | null {
  if (!err || typeof err !== "object") {
    return null;
  }
  const code = (err as { code?: unknown }).code;
  return typeof code === "number" ? code : null;
}

function isPermanentChannelError(err: unknown): boolean {
  const code = getDiscordErrorCode(err);
  return code !== null && PERMANENT_CHANNEL_ERROR_CODES.has(code);
}

function isClosedDmError(err: unknown): boolean {
  const code = getDiscordErrorCode(err);
  return code !== null && CLOSED_DM_ERROR_CODES.has(code);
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

function sanitizeInlineCode(value: string): string {
  return value.replaceAll("`", "").replace(/[\r\n\t]+/g, " ").trim();
}

export function buildCupUrl(publicSiteUrl: string, slug: string): string {
  return `${publicSiteUrl.replace(/\/+$/, "")}/competitions/${encodeURIComponent(slug)}`;
}

export function formatCompetitionRegionsLabel(
  superRegion: string,
  regions: readonly string[],
): string {
  const superLabel =
    SUPER_REGION_LABELS[superRegion as CompetitionSuperRegion] ??
    superRegion.toUpperCase();
  if (regions.length === 0) {
    return superLabel;
  }
  const regionLabels = regions.map((r) => getRegionLabel(r)).join(", ");
  return `${superLabel} (${regionLabels})`;
}

export function parseCompetitionEventPayload(
  rawPayload: string | undefined,
): CompetitionEventPayload | null {
  if (!rawPayload) {
    return null;
  }
  try {
    const parsed = JSON.parse(rawPayload) as Record<string, unknown>;
    if (parsed.competitionType !== "cup") {
      return null;
    }
    if (
      typeof parsed.eventType !== "string" ||
      !COMPETITION_EVENT_TYPE_SET.has(parsed.eventType)
    ) {
      return null;
    }
    const competitionId = parsed.competitionId;
    if (
      typeof competitionId !== "number" ||
      !Number.isSafeInteger(competitionId) ||
      competitionId <= 0
    ) {
      return null;
    }

    let cupMatchId: number | undefined;
    if (parsed.cupMatchId !== undefined && parsed.cupMatchId !== null) {
      if (
        typeof parsed.cupMatchId !== "number" ||
        !Number.isSafeInteger(parsed.cupMatchId) ||
        parsed.cupMatchId <= 0
      ) {
        return null;
      }
      cupMatchId = parsed.cupMatchId;
    }

    const manualProvisionRequest = parsed.manualProvisionRequest === true;

    return {
      competitionType: "cup",
      eventType: parsed.eventType as CompetitionEventType,
      competitionId,
      ...(cupMatchId !== undefined ? { cupMatchId } : {}),
      ...(manualProvisionRequest ? { manualProvisionRequest: true } : {}),
    };
  } catch {
    return null;
  }
}

export function buildCupCheckInOpenMessage(params: {
  competition: Pick<
    Competition,
    "id" | "slug" | "title" | "superRegion" | "regions" | "startsAt"
  >;
  settings: Pick<CupSetting, "checkInClosesAt" | "minPlayers" | "maxPlayers">;
  counts: CupRegistrationCounts;
  publicSiteUrl: string;
  isDm?: boolean;
}): MessageCreateOptions {
  const cupUrl = buildCupUrl(params.publicSiteUrl, params.competition.slug);
  const startsUnix = Math.floor(params.competition.startsAt.getTime() / 1000);
  const closesUnix = Math.floor(
    params.settings.checkInClosesAt.getTime() / 1000,
  );
  const safeTitle = escapeDiscordMarkdown(params.competition.title);
  const regionsLabel = escapeDiscordMarkdown(
    formatCompetitionRegionsLabel(
      params.competition.superRegion,
      params.competition.regions,
    ),
  );

  const playerSummary = `${params.counts.checkedInCount} checked in · ${params.counts.mainCount}/${params.settings.maxPlayers} registered${
    params.counts.waitlistCount > 0
      ? ` · ${params.counts.waitlistCount} waitlisted`
      : ""
  }`;

  const embed = new EmbedBuilder()
    .setColor(COLOR_CHECK_IN)
    .setTitle(`🔔 Check-In Open — ${safeTitle}`.slice(0, 256))
    .setURL(cupUrl)
    .setDescription(
      [
        params.isDm
          ? `Check-in is now open for **${safeTitle}**! Click **Check In** below (or run \`/cup checkin ${sanitizeInlineCode(params.competition.slug)}\`) to confirm your spot.`
          : `Check-in is now open for **${safeTitle}**! Registered and waitlisted players must check in before the window closes.`,
        "",
        `• **Region:** ${regionsLabel}`,
        `• **Starts:** <t:${startsUnix}:F> (<t:${startsUnix}:R>)`,
        `• **Check-In Closes:** <t:${closesUnix}:R>`,
        `• **Players:** ${playerSummary} (min ${params.settings.minPlayers})`,
      ]
        .join("\n")
        .slice(0, 4096),
    )
    .setFooter({ text: `Cup: ${params.competition.slug} · Warfork Ranked` })
    .setTimestamp();

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`wfr:cup:checkin:${params.competition.id}`)
      .setLabel("Check In")
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setLabel("View Cup")
      .setStyle(ButtonStyle.Link)
      .setURL(cupUrl),
  );

  return {
    embeds: [embed],
    components: [row],
    allowedMentions: NO_MENTIONS,
  };
}

export function buildCupMatchReadyMessage(params: {
  competition: Pick<
    Competition,
    "id" | "slug" | "title" | "superRegion" | "regions"
  >;
  cupMatch: Pick<CupMatch, "id" | "matchKey" | "stageLabel" | "bestOf"> & {
    player1MapAdvantage?: number;
  };
  player1: CupPlayerDisplay;
  player2: CupPlayerDisplay;
  server: ProvisionedServerInfo | null;
  mapSlug?: string | null;
  serverWarning?: string | null;
  vetoMode?: CupVetoMode;
  vetoVenue?: CupVetoVenue;
  vetoState?: CupMatchVetoCardSummary | null;
  publicSiteUrl: string;
  includePings?: boolean;
  isServerUpdate?: boolean;
}): MessageCreateOptions {
  const cupUrl = buildCupUrl(params.publicSiteUrl, params.competition.slug);
  const safeTitle = escapeDiscordMarkdown(params.competition.title);
  const safeStage = escapeDiscordMarkdown(params.cupMatch.stageLabel);
  const safeMatchKey = sanitizeInlineCode(params.cupMatch.matchKey);
  const vetoMode = params.vetoMode ?? "none";
  const vetoVenue = params.vetoVenue ?? "either";
  const vetoState = params.vetoState ?? null;
  const hasActiveVeto = vetoMode !== "none";
  const isDelayedProvisioning =
    !params.server &&
    shouldDelayCupMatchProvisioning(vetoMode, vetoVenue) &&
    vetoState?.status !== "completed";

  const formatPlayerLine = (p: CupPlayerDisplay) => {
    const seedTag = p.seed !== null ? `#${p.seed} ` : "";
    const mentionTag = p.discordUserId ? ` (<@${p.discordUserId}>)` : "";
    return `• ${seedTag}**${p.escapedDisplayName}**${mentionTag}`;
  };

  const serverFieldValue = params.server
    ? [
        `**${escapeDiscordMarkdown(params.server.name)}**`,
        `Console: \`/connect ${sanitizeInlineCode(params.server.connectAddress)}\``,
        `Steam: steam://connect/${sanitizeInlineCode(params.server.connectAddress)}`,
        ...(params.mapSlug
          ? [`Map: \`${sanitizeInlineCode(params.mapSlug)}\``]
          : []),
        ...(params.serverWarning
          ? [`⚠️ ${escapeDiscordMarkdown(params.serverWarning)}`]
          : []),
      ].join("\n")
    : isDelayedProvisioning
      ? vetoVenue === "discord_only"
        ? "⏳ Complete the map veto in Discord first — a server will be assigned automatically onto **Map 1** once the veto finishes."
        : "⏳ Complete the map veto in Discord to auto-assign a server onto **Map 1**, or click **Provision Server (Veto In-Game)** to veto on the game server."
      : [
          "⚠️ **No idle server is currently assigned.**",
          params.serverWarning
            ? escapeDiscordMarkdown(params.serverWarning)
            : "All servers in this cup's regions may be busy or offline.",
          "Click **Retry Server Assign** once a server frees up, or play on any open Warfork Ranked server — results auto-pull cross-region.",
        ].join("\n");

  const heading = params.isServerUpdate
    ? `🖥️ Server Assigned — ${safeTitle}`
    : `⚔️ Match Ready — ${safeTitle}`;

  const metaBadges = [`**${safeStage}**`, `**Bo${params.cupMatch.bestOf}**`];
  if (params.cupMatch.player1MapAdvantage === 1) {
    metaBadges.push("**1–0 (UB Adv)**");
  }

  const embed = new EmbedBuilder()
    .setColor(COLOR_READY)
    .setTitle(`${heading} (${safeMatchKey})`.slice(0, 256))
    .setURL(cupUrl)
    .setDescription(
      [
        metaBadges.join(" · "),
        formatPlayerLine(params.player1),
        formatPlayerLine(params.player2),
      ]
        .join("\n")
        .slice(0, 4096),
    );

  if (hasActiveVeto) {
    if (vetoState?.status === "completed" && vetoState.pickedMaps.length > 0) {
      const venueLabel =
        vetoState.venue === "ingame"
          ? "In-Game"
          : vetoState.venue === "manual"
            ? "Manual"
            : "Discord";
      const mapOrder = vetoState.pickedMaps
        .map((m, idx) => {
          const isDecider =
            idx === vetoState.pickedMaps.length - 1 &&
            vetoState.pickedMaps.length > 1;
          const label = isDecider ? `Map ${idx + 1} (Decider)` : `Map ${idx + 1}`;
          return `${label}: \`${sanitizeInlineCode(m)}\``;
        })
        .join("\n");
      const bannedLine =
        vetoState.bannedMaps.length > 0
          ? `\nBanned: ${vetoState.bannedMaps.map((m) => `\`${sanitizeInlineCode(m)}\``).join(", ")}`
          : "";
      embed.addFields({
        name: `Map Veto — Completed (${venueLabel})`,
        value: `${mapOrder}${bannedLine}`.slice(0, 1024),
        inline: false,
      });
    } else if (vetoState?.status === "in_progress") {
      const inProgressText =
        vetoState.venue === "ingame"
          ? "🔒 In-game map veto is currently in progress on the game server."
          : vetoState.discordThreadId
            ? `🗳️ Discord map veto is in progress in <#${vetoState.discordThreadId}>.`
            : "🗳️ Discord map veto is currently in progress.";
      embed.addFields({
        name: "Map Veto",
        value: inProgressText,
        inline: false,
      });
    }
  }

  embed
    .addFields({
      name: "Server",
      value: serverFieldValue.slice(0, 1024),
      inline: false,
    })
    .setFooter({
      text: `Match ${params.cupMatch.matchKey} · ${params.competition.slug} · Warfork Ranked`,
    })
    .setTimestamp();

  const buttons: ButtonBuilder[] = [];
  if (isDelayedProvisioning) {
    const discordVetoDisabled =
      vetoState?.status === "in_progress" || vetoState?.status === "completed";
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`cup_veto_start:${params.cupMatch.id}`)
        .setLabel("Start Discord Veto")
        .setStyle(ButtonStyle.Primary)
        .setDisabled(discordVetoDisabled),
    );
    if (vetoVenue === "either") {
      const ingameDisabled =
        vetoState?.venue === "discord" && vetoState.status !== "pending";
      buttons.push(
        new ButtonBuilder()
          .setCustomId(`cup_provision_ingame:${params.cupMatch.id}`)
          .setLabel("Provision Server (Veto In-Game)")
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(ingameDisabled),
      );
    }
  } else {
    if (
      params.server &&
      hasActiveVeto &&
      vetoVenue === "either" &&
      vetoState?.status !== "completed"
    ) {
      buttons.push(
        new ButtonBuilder()
          .setCustomId(`cup_veto_start:${params.cupMatch.id}`)
          .setLabel("Start Discord Veto")
          .setStyle(ButtonStyle.Primary)
          .setDisabled(vetoState?.status === "in_progress"),
      );
    }
    if (!params.server) {
      buttons.push(
        new ButtonBuilder()
          .setCustomId(
            `wfr:cup:retry_server:${params.competition.id}:${params.cupMatch.id}`,
          )
          .setLabel("Retry Server Assign")
          .setStyle(ButtonStyle.Primary),
      );
    }
  }
  buttons.push(
    new ButtonBuilder()
      .setLabel("View Bracket")
      .setStyle(ButtonStyle.Link)
      .setURL(cupUrl),
  );

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons);

  const linkedUserIds = Array.from(
    new Set(
      [params.player1.discordUserId, params.player2.discordUserId].filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      ),
    ),
  );

  const shouldPing = params.includePings !== false && linkedUserIds.length > 0;
  const content = shouldPing
    ? params.isServerUpdate
      ? `${linkedUserIds.map((id) => `<@${id}>`).join(" ")} — your server for **${safeStage}** (\`${safeMatchKey}\`) is ready!`
      : `${linkedUserIds.map((id) => `<@${id}>`).join(" ")} — your **${safeTitle}** match (**${safeStage}**, \`${safeMatchKey}\`) is ready!`
    : undefined;

  return {
    content,
    embeds: [embed],
    components: [row],
    allowedMentions: {
      parse: [],
      users: shouldPing ? linkedUserIds : [],
    },
  };
}

export function buildCupMatchResultMessage(params: {
  competition: Pick<Competition, "slug" | "title">;
  cupMatch: Pick<
    CupMatch,
    | "matchKey"
    | "stageLabel"
    | "bestOf"
    | "player1SteamId"
    | "player1Wins"
    | "player2SteamId"
    | "player2Wins"
    | "winnerSteamId"
    | "isWalkover"
    | "completedAt"
  > & { player1MapAdvantage?: number };
  player1EscapedName: string;
  player2EscapedName: string;
  games: readonly Pick<
    CupMatchGame,
    | "gameNumber"
    | "mapName"
    | "player1Score"
    | "player2Score"
    | "winnerSteamId"
    | "forfeit"
    | "matchId"
  >[];
  publicSiteUrl: string;
}): MessageCreateOptions {
  const cupUrl = buildCupUrl(params.publicSiteUrl, params.competition.slug);
  const baseUrl = params.publicSiteUrl.replace(/\/+$/, "");
  const safeTitle = escapeDiscordMarkdown(params.competition.title);
  const safeStage = escapeDiscordMarkdown(params.cupMatch.stageLabel);
  const safeMatchKey = sanitizeInlineCode(params.cupMatch.matchKey);

  const p1Won =
    params.cupMatch.winnerSteamId !== null &&
    params.cupMatch.winnerSteamId === params.cupMatch.player1SteamId;
  const p2Won =
    params.cupMatch.winnerSteamId !== null &&
    params.cupMatch.winnerSteamId === params.cupMatch.player2SteamId;

  const scoreLine = `${p1Won ? "🏆 " : ""}**${params.player1EscapedName}** ${params.cupMatch.player1Wins} – ${params.cupMatch.player2Wins} **${params.player2EscapedName}**${p2Won ? " 🏆" : ""}`;
  const badges: string[] = [`Bo${params.cupMatch.bestOf}`];
  if (params.cupMatch.player1MapAdvantage === 1) {
    badges.push("1–0 (UB Adv)");
  }
  if (params.cupMatch.isWalkover) {
    badges.push("Walkover");
  }

  const embed = new EmbedBuilder()
    .setColor(COLOR_RESULT)
    .setTitle(`✅ Match Result — ${safeTitle} (${safeMatchKey})`.slice(0, 256))
    .setURL(cupUrl)
    .setDescription(
      [`**${safeStage}** · ${badges.join(" · ")}`, scoreLine]
        .join("\n")
        .slice(0, 4096),
    )
    .setFooter({
      text: `Match ${params.cupMatch.matchKey} · ${params.competition.slug} · Warfork Ranked`,
    })
    .setTimestamp(params.cupMatch.completedAt ?? new Date());

  if (params.games.length > 0) {
    const gameLines = params.games.map((g) => {
      const mapLabel = g.mapName
        ? `\`${sanitizeInlineCode(g.mapName)}\``
        : "Map TBD";
      const score =
        g.player1Score !== null && g.player2Score !== null
          ? `${g.player1Score}–${g.player2Score}`
          : g.winnerSteamId === params.cupMatch.player1SteamId
            ? `${params.player1EscapedName} won`
            : `${params.player2EscapedName} won`;
      const forfeitTag = g.forfeit ? " (FF)" : "";
      const linkTag = g.matchId
        ? ` · [Details](${baseUrl}/matches/${g.matchId})`
        : "";
      return `• **Game ${g.gameNumber}:** ${mapLabel} — ${score}${forfeitTag}${linkTag}`;
    });
    embed.addFields({
      name: "Maps Played",
      value: gameLines.join("\n").slice(0, 1024),
      inline: false,
    });
  }

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setLabel("View Bracket")
      .setStyle(ButtonStyle.Link)
      .setURL(cupUrl),
  );

  return {
    embeds: [embed],
    components: [row],
    allowedMentions: NO_MENTIONS,
  };
}

export function buildCupPodiumMessage(params: {
  competition: Pick<
    Competition,
    "slug" | "title" | "superRegion" | "regions" | "completedAt"
  >;
  format: string;
  winnerEscapedName: string;
  runnerUpEscapedName: string | null;
  thirdPlaceEscapedName: string | null;
  participantCount: number;
  publicSiteUrl: string;
}): MessageCreateOptions {
  const cupUrl = buildCupUrl(params.publicSiteUrl, params.competition.slug);
  const safeTitle = escapeDiscordMarkdown(params.competition.title);
  const formatLabel =
    params.format === "double_elim"
      ? "Double Elimination"
      : "Single Elimination";
  const regionsLabel = escapeDiscordMarkdown(
    formatCompetitionRegionsLabel(
      params.competition.superRegion,
      params.competition.regions,
    ),
  );

  const podiumLines = [`🥇 **Champion:** ${params.winnerEscapedName}`];
  if (params.runnerUpEscapedName) {
    podiumLines.push(`🥈 **Runner-Up:** ${params.runnerUpEscapedName}`);
  }
  if (params.thirdPlaceEscapedName) {
    podiumLines.push(`🥉 **3rd Place:** ${params.thirdPlaceEscapedName}`);
  }

  const embed = new EmbedBuilder()
    .setColor(COLOR_PODIUM)
    .setTitle(`🏆 ${safeTitle} — Final Standings`.slice(0, 256))
    .setURL(cupUrl)
    .setDescription(
      [
        ...podiumLines,
        "",
        `• **Format:** ${formatLabel}`,
        `• **Region:** ${regionsLabel}`,
        `• **Players:** ${params.participantCount}`,
      ]
        .join("\n")
        .slice(0, 4096),
    )
    .setFooter({
      text: `Cup: ${params.competition.slug} · Warfork Ranked`,
    })
    .setTimestamp(params.competition.completedAt ?? new Date());

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setLabel("View Final Bracket")
      .setStyle(ButtonStyle.Link)
      .setURL(cupUrl),
  );

  return {
    embeds: [embed],
    components: [row],
    allowedMentions: NO_MENTIONS,
  };
}

export function buildCeremonialDmStartMessage(params: {
  competition: Pick<
    Competition,
    "id" | "slug" | "title" | "superRegion" | "regions"
  >;
  dm: Pick<CupCeremonialDm, "mapName" | "timeLimitMin">;
  determinesSeeding: boolean;
  server: ProvisionedServerInfo | null;
  serverWarning?: string | null;
  publicSiteUrl: string;
  isDm?: boolean;
  isServerUpdate?: boolean;
}): MessageCreateOptions {
  const cupUrl = buildCupUrl(params.publicSiteUrl, params.competition.slug);
  const safeTitle = escapeDiscordMarkdown(params.competition.title);
  const safeMap = sanitizeInlineCode(params.dm.mapName);

  const serverFieldValue = params.server
    ? [
        `**${escapeDiscordMarkdown(params.server.name)}**`,
        `Console: \`/connect ${sanitizeInlineCode(params.server.connectAddress)}\``,
        `Steam: steam://connect/${sanitizeInlineCode(params.server.connectAddress)}`,
        ...(params.serverWarning
          ? [`⚠️ ${escapeDiscordMarkdown(params.serverWarning)}`]
          : []),
      ].join("\n")
    : [
        "⚠️ **No idle server is currently assigned for the Ceremonial DM.**",
        params.serverWarning
          ? escapeDiscordMarkdown(params.serverWarning)
          : "All servers in this cup's regions may be busy or offline.",
        "Click **Retry DM Server Assign** once a server frees up.",
      ].join("\n");

  const heading = params.isServerUpdate
    ? `🖥️ Ceremonial DM Server Assigned — ${safeTitle}`
    : `🔥 Ceremonial DM — ${safeTitle}`;

  const embed = new EmbedBuilder()
    .setColor(COLOR_DM)
    .setTitle(heading.slice(0, 256))
    .setURL(cupUrl)
    .setDescription(
      [
        params.isDm
          ? `The Ceremonial FFA Deathmatch for **${safeTitle}** is starting! Join the server below to warm up${params.determinesSeeding ? " and fight for your bracket seed" : ""}.`
          : `The Ceremonial FFA Deathmatch for **${safeTitle}** is live!`,
        "",
        `• **Map:** \`${safeMap}\``,
        `• **Time Limit:** ${params.dm.timeLimitMin} min`,
        `• **Seeding:** ${params.determinesSeeding ? "DM standings determine bracket seeds" : "Warm-up only (OpenSkill seeding)"}`,
      ]
        .join("\n")
        .slice(0, 4096),
    )
    .addFields({
      name: "Server",
      value: serverFieldValue.slice(0, 1024),
      inline: false,
    })
    .setFooter({ text: `Cup: ${params.competition.slug} · Warfork Ranked` })
    .setTimestamp();

  const buttons: ButtonBuilder[] = [];
  if (!params.server) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`cup_dm_retry:${params.competition.id}`)
        .setLabel("Retry DM Server Assign")
        .setStyle(ButtonStyle.Primary),
    );
  }
  buttons.push(
    new ButtonBuilder()
      .setLabel("View Cup")
      .setStyle(ButtonStyle.Link)
      .setURL(cupUrl),
  );

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons);

  return {
    embeds: [embed],
    components: [row],
    allowedMentions: NO_MENTIONS,
  };
}

export function buildCeremonialDmCompletedMessage(params: {
  competition: Pick<Competition, "slug" | "title">;
  dm: Pick<CupCeremonialDm, "mapName" | "timeLimitMin" | "matchId" | "completedAt">;
  determinesSeeding: boolean;
  results: readonly (Pick<
    CupCeremonialDmResult,
    "placement" | "steamId" | "score" | "frags" | "deaths" | "damageGiven"
  > & { escapedDisplayName: string })[];
  publicSiteUrl: string;
}): MessageCreateOptions {
  const cupUrl = buildCupUrl(params.publicSiteUrl, params.competition.slug);
  const baseUrl = params.publicSiteUrl.replace(/\/+$/, "");
  const safeTitle = escapeDiscordMarkdown(params.competition.title);
  const safeMap = sanitizeInlineCode(params.dm.mapName);

  const medal = (place: number) =>
    place === 1 ? "🥇" : place === 2 ? "🥈" : place === 3 ? "🥉" : `#${place}`;

  const topLines =
    params.results.length > 0
      ? params.results.slice(0, 12).map((r) => {
          return `${medal(r.placement)} **${r.escapedDisplayName}** — **${r.score}** pts (${r.frags}F / ${r.deaths}D · ${r.damageGiven} dmg)`;
        })
      : ["_No DM standings recorded._"];

  const embed = new EmbedBuilder()
    .setColor(COLOR_DM)
    .setTitle(`🏁 Ceremonial DM Results — ${safeTitle}`.slice(0, 256))
    .setURL(cupUrl)
    .setDescription(
      [
        `Map: \`${safeMap}\` · ${params.dm.timeLimitMin} min${params.determinesSeeding ? " · **Used for bracket seeding**" : ""}`,
        "",
        ...topLines,
      ]
        .join("\n")
        .slice(0, 4096),
    )
    .setFooter({ text: `Cup: ${params.competition.slug} · Warfork Ranked` })
    .setTimestamp(params.dm.completedAt ?? new Date());

  const buttons: ButtonBuilder[] = [
    new ButtonBuilder()
      .setLabel("View Cup")
      .setStyle(ButtonStyle.Link)
      .setURL(cupUrl),
  ];
  if (params.dm.matchId) {
    buttons.push(
      new ButtonBuilder()
        .setLabel("Match Stats")
        .setStyle(ButtonStyle.Link)
        .setURL(`${baseUrl}/matches/${params.dm.matchId}`),
    );
  }

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons);

  return {
    embeds: [embed],
    components: [row],
    allowedMentions: NO_MENTIONS,
  };
}

export async function claimCompetitionDelivery(
  db: Database,
  competitionId: number,
  eventKey: string,
  channelId: string,
): Promise<boolean> {
  const inserted = await db
    .insert(competitionEventDeliveries)
    .values({
      competitionId,
      eventKey,
      channelId,
      deliveredAt: new Date(),
    })
    .onConflictDoNothing()
    .returning({ channelId: competitionEventDeliveries.channelId });

  return inserted.length > 0;
}

export async function releaseCompetitionDelivery(
  db: Database,
  competitionId: number,
  eventKey: string,
  channelId: string,
): Promise<void> {
  await db
    .delete(competitionEventDeliveries)
    .where(
      and(
        eq(competitionEventDeliveries.competitionId, competitionId),
        eq(competitionEventDeliveries.eventKey, eventKey),
        eq(competitionEventDeliveries.channelId, channelId),
      ),
    );
}

async function loadBoundChannelIds(
  db: Database,
  competitionId: number,
): Promise<string[]> {
  const rows = await db
    .select({ channelId: competitionDiscordChannels.channelId })
    .from(competitionDiscordChannels)
    .where(eq(competitionDiscordChannels.competitionId, competitionId))
    .orderBy(asc(competitionDiscordChannels.createdAt));
  return Array.from(new Set(rows.map((r) => r.channelId)));
}

async function loadDiscordUserMapBySteamIds(
  db: Database,
  steamIds: readonly string[],
): Promise<Map<string, string>> {
  const uniqueIds = Array.from(new Set(steamIds.filter(Boolean)));
  if (uniqueIds.length === 0) {
    return new Map();
  }
  const rows = await db
    .select({
      steamId: discordLinks.steamId,
      discordUserId: discordLinks.discordUserId,
    })
    .from(discordLinks)
    .where(inArray(discordLinks.steamId, uniqueIds));
  return new Map(rows.map((r) => [r.steamId, r.discordUserId]));
}

async function loadServerInfoById(
  db: Database,
  serverId: number | null,
): Promise<ProvisionedServerInfo | null> {
  if (!serverId) {
    return null;
  }
  const rows = await db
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

async function sendToChannelIdempotent(params: {
  db: Database;
  discordClient: DiscordClient;
  competitionId: number;
  eventKey: string;
  channelId: string;
  payload: MessageCreateOptions;
  logger: Logger;
  onSentMessage?: (messageId: string) => void;
}): Promise<boolean> {
  const claimed = await claimCompetitionDelivery(
    params.db,
    params.competitionId,
    params.eventKey,
    params.channelId,
  );
  if (!claimed) {
    return true;
  }

  try {
    const channel = await params.discordClient.channels.fetch(params.channelId);
    if (isSendableChannel(channel)) {
      const sent = await channel.send(params.payload);
      if (
        params.onSentMessage &&
        sent &&
        typeof sent === "object" &&
        typeof (sent as { id?: unknown }).id === "string"
      ) {
        params.onSentMessage((sent as { id: string }).id);
      }
    }
    return true;
  } catch (err: unknown) {
    if (isPermanentChannelError(err)) {
      params.logger.warn("competition_channel_send_permanent_error", {
        competitionId: params.competitionId,
        eventKey: params.eventKey,
        channelId: params.channelId,
        error: serializeError(err),
      });
      return true;
    }
    await releaseCompetitionDelivery(
      params.db,
      params.competitionId,
      params.eventKey,
      params.channelId,
    ).catch(() => {});
    params.logger.warn("competition_channel_send_transient_error", {
      competitionId: params.competitionId,
      eventKey: params.eventKey,
      channelId: params.channelId,
      error: serializeError(err),
    });
    return false;
  }
}

async function sendDmIdempotent(params: {
  db: Database;
  discordClient: DiscordClient;
  competitionId: number;
  eventKey: string;
  discordUserId: string;
  payload: MessageCreateOptions;
  logger: Logger;
}): Promise<boolean> {
  const deliveryChannelKey = `dm:${params.discordUserId}`;
  const claimed = await claimCompetitionDelivery(
    params.db,
    params.competitionId,
    params.eventKey,
    deliveryChannelKey,
  );
  if (!claimed) {
    return true;
  }

  try {
    const user = await params.discordClient.users.fetch(params.discordUserId);
    await user.send(params.payload);
    return true;
  } catch (err: unknown) {
    if (isClosedDmError(err) || isPermanentChannelError(err)) {
      // Gracefully ignore users with closed DMs or unreachable DM channels
      return true;
    }
    await releaseCompetitionDelivery(
      params.db,
      params.competitionId,
      params.eventKey,
      deliveryChannelKey,
    ).catch(() => {});
    params.logger.warn("competition_dm_send_transient_error", {
      competitionId: params.competitionId,
      eventKey: params.eventKey,
      discordUserId: params.discordUserId,
      error: serializeError(err),
    });
    return false;
  }
}

function normalizeProvisionRegions(regions: readonly string[]): RegionSlug[] {
  const out: RegionSlug[] = [];
  for (const r of regions) {
    const norm = normalizeRegionSlug(r);
    if (norm) {
      out.push(norm);
    }
  }
  return out;
}

export async function provisionCupMatchServerFromDb(
  deps: {
    workerClient: WorkerBotClient;
    logger: Logger;
  },
  params: {
    competition: Pick<Competition, "id" | "slug" | "regions" | "mappoolSlugs">;
    cupMatch: Pick<CupMatch, "id"> & {
      bestOf?: number;
      player1MapAdvantage?: number;
    };
    player1SteamId: string;
    player2SteamId: string;
    playerContexts: ReadonlyMap<string, ResolvedPlayerContext>;
    initialMapSlug?: string | null;
    vetoMode?: CupVetoMode;
    vetoVenue?: CupVetoVenue;
  },
): Promise<CupManualProvisionResult> {
  if (inFlightCupProvisions.has(params.cupMatch.id)) {
    return {
      ok: false,
      server: null,
      mapSlug: null,
      alreadyInProgress: true,
      warning: "Server provisioning is already in progress for this match.",
    };
  }

  const regions = normalizeProvisionRegions(params.competition.regions);
  if (regions.length === 0 || params.competition.mappoolSlugs.length === 0) {
    return {
      ok: false,
      server: null,
      mapSlug: null,
      warning: "Competition regions or mappool are not configured for auto-provisioning.",
    };
  }

  const p1Name =
    params.playerContexts.get(params.player1SteamId)?.rconName ?? "Player 1";
  const p2Name =
    params.playerContexts.get(params.player2SteamId)?.rconName ?? "Player 2";

  const bestOf =
    params.cupMatch.bestOf === 1 ||
    params.cupMatch.bestOf === 3 ||
    params.cupMatch.bestOf === 5 ||
    params.cupMatch.bestOf === 7
      ? (params.cupMatch.bestOf as CupBestOf)
      : undefined;
  const player1MapAdvantage =
    params.cupMatch.player1MapAdvantage === 0 ||
    params.cupMatch.player1MapAdvantage === 1
      ? (params.cupMatch.player1MapAdvantage as 0 | 1)
      : undefined;

  inFlightCupProvisions.add(params.cupMatch.id);
  try {
    const res = await deps.workerClient.provisionCupMatchServer({
      competitionId: params.competition.id,
      cupMatchId: params.cupMatch.id,
      poolSlug: params.competition.slug,
      regions,
      mappoolSlugs: [...params.competition.mappoolSlugs],
      playerNames: [p1Name, p2Name],
      reservedServerIds: [],
      ...(params.initialMapSlug ? { initialMapSlug: params.initialMapSlug } : {}),
      ...(bestOf !== undefined ? { bestOf } : {}),
      ...(player1MapAdvantage !== undefined ? { player1MapAdvantage } : {}),
      ...(params.vetoMode !== undefined ? { vetoMode: params.vetoMode } : {}),
      ...(params.vetoVenue !== undefined ? { vetoVenue: params.vetoVenue } : {}),
    });

    deps.logger.info("cup_match_server_provision_attempt", {
      competitionId: params.competition.id,
      cupMatchId: params.cupMatch.id,
      ok: res.ok,
      serverId: res.server?.id ?? null,
      poolSwitched: res.poolSwitched,
      mapSwitched: res.mapSwitched,
      initialMapSlug: params.initialMapSlug ?? null,
      warning: res.warning,
    });

    return {
      ok: res.ok,
      server: res.server,
      mapSlug: res.mapSlug,
      ...(res.warning ? { warning: res.warning } : {}),
    };
  } catch (err: unknown) {
    deps.logger.error("cup_match_server_provision_threw", {
      competitionId: params.competition.id,
      cupMatchId: params.cupMatch.id,
      error: serializeError(err),
    });
    return {
      ok: false,
      server: null,
      mapSlug: null,
      warning: "Server assignment failed temporarily. Use Retry Server Assign shortly.",
    };
  } finally {
    inFlightCupProvisions.delete(params.cupMatch.id);
  }
}

export async function provisionCeremonialDmServerFromDb(
  deps: {
    workerClient: WorkerBotClient;
    logger: Logger;
  },
  params: {
    competition: Pick<Competition, "id" | "title" | "regions">;
    dm: Pick<CupCeremonialDm, "mapName" | "timeLimitMin">;
  },
): Promise<CupManualProvisionResult> {
  if (inFlightDmProvisions.has(params.competition.id)) {
    return {
      ok: false,
      server: null,
      mapSlug: null,
      alreadyInProgress: true,
      warning: "Ceremonial DM server provisioning is already in progress.",
    };
  }

  if (!deps.workerClient.provisionCeremonialDm) {
    return {
      ok: false,
      server: null,
      mapSlug: null,
      warning: "Ceremonial DM server provisioning is not configured.",
    };
  }

  const regions = normalizeProvisionRegions(params.competition.regions);
  if (regions.length === 0) {
    return {
      ok: false,
      server: null,
      mapSlug: null,
      warning: "Competition regions are not configured for DM provisioning.",
    };
  }

  inFlightDmProvisions.add(params.competition.id);
  try {
    const res = await deps.workerClient.provisionCeremonialDm({
      competitionId: params.competition.id,
      regions,
      mapSlug: params.dm.mapName,
      timeLimitMin: params.dm.timeLimitMin,
      competitionTitle: params.competition.title,
      reservedServerIds: [],
    });

    deps.logger.info("cup_ceremonial_dm_server_provision_attempt", {
      competitionId: params.competition.id,
      ok: res.ok,
      serverId: res.server?.id ?? null,
      mapSwitched: res.mapSwitched,
      mapSlug: res.mapSlug,
      warning: res.warning,
    });

    return {
      ok: res.ok,
      server: res.server,
      mapSlug: res.mapSlug,
      ...(res.warning ? { warning: res.warning } : {}),
    };
  } catch (err: unknown) {
    deps.logger.error("cup_ceremonial_dm_server_provision_threw", {
      competitionId: params.competition.id,
      error: serializeError(err),
    });
    return {
      ok: false,
      server: null,
      mapSlug: null,
      warning: "Ceremonial DM server assignment failed temporarily. Try again shortly.",
    };
  } finally {
    inFlightDmProvisions.delete(params.competition.id);
  }
}

export async function provisionCeremonialDmAndNotify(
  deps: {
    db: Database;
    discordClient: DiscordClient;
    workerClient: WorkerBotClient;
    env: Pick<BotEnv, "publicSiteUrl">;
    logger?: Logger;
  },
  competitionId: number,
): Promise<CupManualProvisionResult> {
  const logger = deps.logger ?? defaultLogger;

  const [compRows, settingsRows, dmRows] = await Promise.all([
    deps.db
      .select()
      .from(competitions)
      .where(eq(competitions.id, competitionId))
      .limit(1),
    deps.db
      .select()
      .from(cupSettings)
      .where(eq(cupSettings.competitionId, competitionId))
      .limit(1),
    deps.db
      .select()
      .from(cupCeremonialDm)
      .where(eq(cupCeremonialDm.competitionId, competitionId))
      .limit(1),
  ]);

  const comp = compRows[0];
  const settings = settingsRows[0];
  const dm = dmRows[0];
  if (
    !comp ||
    comp.type !== "cup" ||
    comp.status !== "ceremonial_dm" ||
    !settings ||
    !dm ||
    (dm.status !== "pending" && dm.status !== "provisioned")
  ) {
    return {
      ok: false,
      server: null,
      mapSlug: null,
      notActive: true,
      warning: "Ceremonial DM is not currently active for this cup.",
    };
  }

  if (dm.serverId !== null) {
    const existingServer = await loadServerInfoById(deps.db, dm.serverId);
    return {
      ok: existingServer !== null,
      server: existingServer,
      mapSlug: dm.mapName,
      alreadyAssigned: true,
      warning: existingServer
        ? undefined
        : "A server ID is already recorded for this Ceremonial DM.",
    };
  }

  const provRes = await provisionCeremonialDmServerFromDb(
    { workerClient: deps.workerClient, logger },
    { competition: comp, dm },
  );

  if (!provRes.server) {
    return provRes;
  }

  const eventKey = `ceremonial_dm_server:${comp.id}:${provRes.server.id}`;
  const [channelIds, checkedInRows] = await Promise.all([
    loadBoundChannelIds(deps.db, comp.id),
    deps.db
      .select({ steamId: cupRegistrations.steamId })
      .from(cupRegistrations)
      .where(
        and(
          eq(cupRegistrations.competitionId, comp.id),
          eq(cupRegistrations.status, "checked_in"),
        ),
      ),
  ]);

  const channelPayload = buildCeremonialDmStartMessage({
    competition: comp,
    dm,
    determinesSeeding: settings.ceremonialDmDeterminesSeeding,
    server: provRes.server,
    serverWarning: provRes.warning ?? null,
    publicSiteUrl: deps.env.publicSiteUrl,
    isDm: false,
    isServerUpdate: dm.notifiedAt !== null,
  });

  let allHandled = true;
  for (const channelId of channelIds) {
    const ok = await sendToChannelIdempotent({
      db: deps.db,
      discordClient: deps.discordClient,
      competitionId: comp.id,
      eventKey,
      channelId,
      payload: channelPayload,
      logger,
    });
    if (!ok) {
      allHandled = false;
    }
  }

  const discordMap = await loadDiscordUserMapBySteamIds(
    deps.db,
    checkedInRows.map((r) => r.steamId),
  );
  const dmPayload = buildCeremonialDmStartMessage({
    competition: comp,
    dm,
    determinesSeeding: settings.ceremonialDmDeterminesSeeding,
    server: provRes.server,
    serverWarning: provRes.warning ?? null,
    publicSiteUrl: deps.env.publicSiteUrl,
    isDm: true,
    isServerUpdate: dm.notifiedAt !== null,
  });

  for (const discordUserId of new Set(discordMap.values())) {
    const ok = await sendDmIdempotent({
      db: deps.db,
      discordClient: deps.discordClient,
      competitionId: comp.id,
      eventKey,
      discordUserId,
      payload: dmPayload,
      logger,
    });
    if (!ok) {
      allHandled = false;
    }
  }

  if (allHandled && dm.notifiedAt === null) {
    await deps.db
      .update(cupCeremonialDm)
      .set({ notifiedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(cupCeremonialDm.competitionId, comp.id),
          isNull(cupCeremonialDm.notifiedAt),
        ),
      );
  }

  return provRes;
}

export async function provisionCupMatchAndNotify(
  deps: {
    db: Database;
    discordClient: DiscordClient;
    workerClient: WorkerBotClient;
    env: Pick<BotEnv, "publicSiteUrl">;
    logger?: Logger;
  },
  competitionId: number,
  cupMatchId: number,
  options?: { initialMapSlug?: string | null },
): Promise<CupManualProvisionResult> {
  const logger = deps.logger ?? defaultLogger;

  const [compRows, settingsRows, matchRows, vetoRows] = await Promise.all([
    deps.db
      .select()
      .from(competitions)
      .where(eq(competitions.id, competitionId))
      .limit(1),
    deps.db
      .select()
      .from(cupSettings)
      .where(eq(cupSettings.competitionId, competitionId))
      .limit(1),
    deps.db
      .select()
      .from(cupMatches)
      .where(
        and(
          eq(cupMatches.id, cupMatchId),
          eq(cupMatches.competitionId, competitionId),
        ),
      )
      .limit(1),
    deps.db
      .select()
      .from(cupMatchVetoes)
      .where(eq(cupMatchVetoes.cupMatchId, cupMatchId))
      .limit(1),
  ]);
  const comp = compRows[0];
  const settings = settingsRows[0];
  if (!comp || comp.type !== "cup") {
    return {
      ok: false,
      server: null,
      mapSlug: null,
      notActive: true,
      warning: "Competition not found.",
    };
  }

  const match = matchRows[0];
  if (
    !match ||
    (match.status !== "ready" && match.status !== "in_progress") ||
    !match.player1SteamId ||
    !match.player2SteamId
  ) {
    return {
      ok: false,
      server: null,
      mapSlug: null,
      notActive: true,
      warning: "Match is not currently ready or in progress.",
    };
  }

  if (match.serverId !== null) {
    const existingServer = await loadServerInfoById(deps.db, match.serverId);
    return {
      ok: existingServer !== null,
      server: existingServer,
      mapSlug: null,
      alreadyAssigned: true,
      warning: existingServer
        ? undefined
        : "A server ID is already recorded for this match.",
    };
  }

  const veto = vetoRows[0] ?? null;
  const resolvedInitialMap =
    options?.initialMapSlug ??
    (veto?.status === "completed" ? (veto.pickedMaps[0] ?? null) : null);

  const [playerContexts, discordMap] = await Promise.all([
    resolvePlayerContexts(
      deps.db,
      [match.player1SteamId, match.player2SteamId],
      { region: comp.regions[0] },
    ),
    loadDiscordUserMapBySteamIds(deps.db, [
      match.player1SteamId,
      match.player2SteamId,
    ]),
  ]);

  const provRes = await provisionCupMatchServerFromDb(
    { workerClient: deps.workerClient, logger },
    {
      competition: comp,
      cupMatch: match,
      player1SteamId: match.player1SteamId,
      player2SteamId: match.player2SteamId,
      playerContexts,
      initialMapSlug: resolvedInitialMap,
      vetoMode: (settings?.vetoMode as CupVetoMode | undefined) ?? undefined,
      vetoVenue: (settings?.vetoVenue as CupVetoVenue | undefined) ?? undefined,
    },
  );

  if (!provRes.server) {
    return provRes;
  }

  const eventKey = `match_server:${match.id}:${provRes.server.id}`;
  const player1: CupPlayerDisplay = {
    steamId: match.player1SteamId,
    seed: match.player1Seed,
    escapedDisplayName:
      playerContexts.get(match.player1SteamId)?.escapedDisplayName ?? "Player 1",
    discordUserId: discordMap.get(match.player1SteamId) ?? null,
  };
  const player2: CupPlayerDisplay = {
    steamId: match.player2SteamId,
    seed: match.player2Seed,
    escapedDisplayName:
      playerContexts.get(match.player2SteamId)?.escapedDisplayName ?? "Player 2",
    discordUserId: discordMap.get(match.player2SteamId) ?? null,
  };

  const payload = buildCupMatchReadyMessage({
    competition: comp,
    cupMatch: match,
    player1,
    player2,
    server: provRes.server,
    mapSlug: provRes.mapSlug,
    serverWarning: provRes.warning ?? null,
    vetoMode: (settings?.vetoMode as CupVetoMode | undefined) ?? "none",
    vetoVenue: (settings?.vetoVenue as CupVetoVenue | undefined) ?? "either",
    vetoState: veto,
    publicSiteUrl: deps.env.publicSiteUrl,
    includePings: true,
    isServerUpdate: match.readyNotifiedAt !== null,
  });

  const channelIds = await loadBoundChannelIds(deps.db, comp.id);
  let allHandled = true;
  for (const channelId of channelIds) {
    const ok = await sendToChannelIdempotent({
      db: deps.db,
      discordClient: deps.discordClient,
      competitionId: comp.id,
      eventKey,
      channelId,
      payload,
      logger,
    });
    if (!ok) {
      allHandled = false;
    }
  }

  const dmPayload = buildCupMatchReadyMessage({
    competition: comp,
    cupMatch: match,
    player1,
    player2,
    server: provRes.server,
    mapSlug: provRes.mapSlug,
    serverWarning: provRes.warning ?? null,
    vetoMode: (settings?.vetoMode as CupVetoMode | undefined) ?? "none",
    vetoVenue: (settings?.vetoVenue as CupVetoVenue | undefined) ?? "either",
    vetoState: veto,
    publicSiteUrl: deps.env.publicSiteUrl,
    includePings: false,
    isServerUpdate: match.readyNotifiedAt !== null,
  });

  for (const discordUserId of new Set(
    [player1.discordUserId, player2.discordUserId].filter(
      (id): id is string => typeof id === "string" && id.length > 0,
    ),
  )) {
    const ok = await sendDmIdempotent({
      db: deps.db,
      discordClient: deps.discordClient,
      competitionId: comp.id,
      eventKey,
      discordUserId,
      payload: dmPayload,
      logger,
    });
    if (!ok) {
      allHandled = false;
    }
  }

  if (allHandled && match.readyNotifiedAt === null) {
    await deps.db
      .update(cupMatches)
      .set({ readyNotifiedAt: new Date(), updatedAt: new Date() })
      .where(
        and(eq(cupMatches.id, match.id), isNull(cupMatches.readyNotifiedAt)),
      );
  }

  return provRes;
}

export class CompetitionCoordinator {
  private sweepInFlight = false;
  private readonly inFlightKeys = new Set<string>();

  constructor(
    private readonly db: Database,
    private readonly discordClient: DiscordClient,
    private readonly workerClient: WorkerBotClient,
    private readonly env: Pick<BotEnv, "publicSiteUrl">,
    private readonly logger: Logger = defaultLogger,
  ) {}

  async handleEvent(event: CompetitionEventPayload): Promise<void> {
    if (event.eventType === "match_game_pulled") {
      return;
    }

    const dedupeKey = event.manualProvisionRequest
      ? `manual_prov:${event.competitionId}:${event.cupMatchId ?? 0}`
      : `${event.eventType}:${event.competitionId}:${event.cupMatchId ?? 0}`;

    if (this.inFlightKeys.has(dedupeKey)) {
      return;
    }
    this.inFlightKeys.add(dedupeKey);
    try {
      switch (event.eventType) {
        case "check_in_opened":
          await this.notifyCheckInOpened(event.competitionId);
          return;
        case "ceremonial_dm_started":
          if (event.manualProvisionRequest) {
            await provisionCeremonialDmAndNotify(
              {
                db: this.db,
                discordClient: this.discordClient,
                workerClient: this.workerClient,
                env: this.env,
                logger: this.logger,
              },
              event.competitionId,
            );
            return;
          }
          await this.notifyCeremonialDmStarted(event.competitionId);
          return;
        case "ceremonial_dm_completed":
          await this.notifyCeremonialDmCompleted(event.competitionId);
          return;
        case "veto_started":
        case "veto_completed":
          if (!event.cupMatchId) {
            return;
          }
          await this.notifyVetoUpdated(
            event.competitionId,
            event.cupMatchId,
            event.eventType,
          );
          return;
        case "match_ready":
          if (!event.cupMatchId) {
            return;
          }
          if (event.manualProvisionRequest) {
            await provisionCupMatchAndNotify(
              {
                db: this.db,
                discordClient: this.discordClient,
                workerClient: this.workerClient,
                env: this.env,
                logger: this.logger,
              },
              event.competitionId,
              event.cupMatchId,
            );
            return;
          }
          await this.notifyMatchReady(event.competitionId, event.cupMatchId);
          return;
        case "match_completed":
          if (!event.cupMatchId) {
            return;
          }
          await this.notifyMatchCompleted(event.competitionId, event.cupMatchId);
          return;
        case "competition_completed":
          await this.notifyCompetitionCompleted(event.competitionId);
          return;
      }
    } catch (err: unknown) {
      this.logger.error("competition_event_handle_error", {
        event,
        error: serializeError(err),
      });
    } finally {
      this.inFlightKeys.delete(dedupeKey);
    }
  }

  async sweepPendingEvents(): Promise<void> {
    if (this.sweepInFlight) {
      return;
    }
    this.sweepInFlight = true;
    try {
      // 1. Check-in open reminders for cups currently in `check_in`
      const checkInCups = await this.db
        .select({ id: competitions.id })
        .from(competitions)
        .where(
          and(
            eq(competitions.type, "cup"),
            eq(competitions.status, "check_in"),
          ),
        );

      for (const comp of checkInCups) {
        await this.handleEvent({
          competitionType: "cup",
          eventType: "check_in_opened",
          competitionId: comp.id,
        });
      }

      // 1b. Ceremonial DM start reminders for cups in `ceremonial_dm`
      const pendingDmStarts = await this.db
        .select({ competitionId: cupCeremonialDm.competitionId })
        .from(cupCeremonialDm)
        .innerJoin(
          competitions,
          eq(cupCeremonialDm.competitionId, competitions.id),
        )
        .where(
          and(
            eq(competitions.type, "cup"),
            eq(competitions.status, "ceremonial_dm"),
            inArray(cupCeremonialDm.status, [
              "pending",
              "provisioned",
              "in_progress",
            ]),
            isNull(cupCeremonialDm.notifiedAt),
          ),
        );

      for (const row of pendingDmStarts) {
        await this.handleEvent({
          competitionType: "cup",
          eventType: "ceremonial_dm_started",
          competitionId: row.competitionId,
        });
      }

      // 1c. Ceremonial DM completed notifications catch-up (S7-04)
      const pendingDmCompletions = await this.db
        .selectDistinct({ competitionId: cupCeremonialDm.competitionId })
        .from(cupCeremonialDm)
        .innerJoin(
          competitions,
          eq(cupCeremonialDm.competitionId, competitions.id),
        )
        .innerJoin(
          competitionDiscordChannels,
          eq(competitionDiscordChannels.competitionId, competitions.id),
        )
        .where(
          and(
            eq(competitions.type, "cup"),
            eq(cupCeremonialDm.status, "completed"),
            sql`NOT EXISTS (
              SELECT 1 FROM competition_event_deliveries d
              WHERE d.competition_id = ${competitions.id}
                AND d.event_key = ('ceremonial_dm_completed:' || ${competitions.id}::text)
                AND d.channel_id = ${competitionDiscordChannels.channelId}
            )`,
          ),
        );

      for (const row of pendingDmCompletions) {
        await this.handleEvent({
          competitionType: "cup",
          eventType: "ceremonial_dm_completed",
          competitionId: row.competitionId,
        });
      }

      // 2. Match-ready notifications (auto-provision + channel pings + DMs)
      const pendingReady = await this.db
        .select({
          competitionId: cupMatches.competitionId,
          cupMatchId: cupMatches.id,
        })
        .from(cupMatches)
        .innerJoin(competitions, eq(cupMatches.competitionId, competitions.id))
        .where(
          and(
            eq(competitions.type, "cup"),
            eq(competitions.status, "in_progress"),
            inArray(cupMatches.status, ["ready", "in_progress"]),
            isNull(cupMatches.readyNotifiedAt),
            isNotNull(cupMatches.player1SteamId),
            isNotNull(cupMatches.player2SteamId),
          ),
        )
        .orderBy(asc(cupMatches.id));

      for (const row of pendingReady) {
        await this.handleEvent({
          competitionType: "cup",
          eventType: "match_ready",
          competitionId: row.competitionId,
          cupMatchId: row.cupMatchId,
        });
      }

      // 3. Match result notifications
      const pendingResults = await this.db
        .select({
          competitionId: cupMatches.competitionId,
          cupMatchId: cupMatches.id,
        })
        .from(cupMatches)
        .innerJoin(competitions, eq(cupMatches.competitionId, competitions.id))
        .where(
          and(
            eq(competitions.type, "cup"),
            eq(cupMatches.status, "completed"),
            isNull(cupMatches.resultNotifiedAt),
          ),
        )
        .orderBy(asc(cupMatches.id));

      for (const row of pendingResults) {
        await this.handleEvent({
          competitionType: "cup",
          eventType: "match_completed",
          competitionId: row.competitionId,
          cupMatchId: row.cupMatchId,
        });
      }

      // 4. Champion podium notifications for completed cups with undelivered bound channels
      const pendingPodiums = await this.db
        .selectDistinct({ id: competitions.id })
        .from(competitions)
        .innerJoin(
          competitionDiscordChannels,
          eq(competitionDiscordChannels.competitionId, competitions.id),
        )
        .where(
          and(
            eq(competitions.type, "cup"),
            eq(competitions.status, "completed"),
            isNotNull(competitions.winnerSteamId),
            sql`NOT EXISTS (
              SELECT 1 FROM competition_event_deliveries d
              WHERE d.competition_id = ${competitions.id}
                AND d.event_key = ${EVENT_KEY_CUP_COMPLETED}
                AND d.channel_id = ${competitionDiscordChannels.channelId}
            )`,
          ),
        );

      for (const row of pendingPodiums) {
        await this.handleEvent({
          competitionType: "cup",
          eventType: "competition_completed",
          competitionId: row.id,
        });
      }
    } catch (err: unknown) {
      this.logger.error("competition_sweeper_error", {
        error: serializeError(err),
      });
    } finally {
      this.sweepInFlight = false;
    }
  }

  async notifyCheckInOpened(competitionId: number): Promise<void> {
    const compRows = await this.db
      .select()
      .from(competitions)
      .where(eq(competitions.id, competitionId))
      .limit(1);
    const comp = compRows[0];
    if (!comp || comp.type !== "cup" || comp.status !== "check_in") {
      return;
    }

    const [settingsRows, regRows, channelIds, existingDeliveries] =
      await Promise.all([
        this.db
          .select()
          .from(cupSettings)
          .where(eq(cupSettings.competitionId, competitionId))
          .limit(1),
        this.db
          .select({
            steamId: cupRegistrations.steamId,
            status: cupRegistrations.status,
            wasWaitlisted: cupRegistrations.wasWaitlisted,
          })
          .from(cupRegistrations)
          .where(eq(cupRegistrations.competitionId, competitionId)),
        loadBoundChannelIds(this.db, competitionId),
        this.db
          .select({ channelId: competitionEventDeliveries.channelId })
          .from(competitionEventDeliveries)
          .where(
            and(
              eq(competitionEventDeliveries.competitionId, competitionId),
              eq(competitionEventDeliveries.eventKey, EVENT_KEY_CHECKIN_OPEN),
            ),
          ),
      ]);

    const settings = settingsRows[0];
    if (!settings) {
      return;
    }

    const deliveredSet = new Set(existingDeliveries.map((d) => d.channelId));
    const pendingChannelIds = channelIds.filter((id) => !deliveredSet.has(id));

    const eligibleDmSteamIds = regRows
      .filter((r) => r.status === "registered" || r.status === "waitlisted")
      .map((r) => r.steamId);

    const discordMap = await loadDiscordUserMapBySteamIds(
      this.db,
      eligibleDmSteamIds,
    );
    const pendingDmUserIds = Array.from(new Set(discordMap.values())).filter(
      (uid) => !deliveredSet.has(`dm:${uid}`),
    );

    if (pendingChannelIds.length === 0 && pendingDmUserIds.length === 0) {
      return;
    }

    const counts: CupRegistrationCounts = {
      mainCount: regRows.filter(
        (r) =>
          !r.wasWaitlisted &&
          (r.status === "registered" || r.status === "checked_in"),
      ).length,
      waitlistCount: regRows.filter(
        (r) =>
          r.wasWaitlisted &&
          (r.status === "waitlisted" || r.status === "checked_in"),
      ).length,
      checkedInCount: regRows.filter((r) => r.status === "checked_in").length,
    };

    const channelPayload = buildCupCheckInOpenMessage({
      competition: comp,
      settings,
      counts,
      publicSiteUrl: this.env.publicSiteUrl,
      isDm: false,
    });

    for (const channelId of pendingChannelIds) {
      await sendToChannelIdempotent({
        db: this.db,
        discordClient: this.discordClient,
        competitionId: comp.id,
        eventKey: EVENT_KEY_CHECKIN_OPEN,
        channelId,
        payload: channelPayload,
        logger: this.logger,
      });
    }

    const dmPayload = buildCupCheckInOpenMessage({
      competition: comp,
      settings,
      counts,
      publicSiteUrl: this.env.publicSiteUrl,
      isDm: true,
    });

    for (const discordUserId of pendingDmUserIds) {
      await sendDmIdempotent({
        db: this.db,
        discordClient: this.discordClient,
        competitionId: comp.id,
        eventKey: EVENT_KEY_CHECKIN_OPEN,
        discordUserId,
        payload: dmPayload,
        logger: this.logger,
      });
    }
  }

  async notifyMatchReady(
    competitionId: number,
    cupMatchId: number,
  ): Promise<void> {
    const [compRows, settingsRows, matchRows, vetoRows] = await Promise.all([
      this.db
        .select()
        .from(competitions)
        .where(eq(competitions.id, competitionId))
        .limit(1),
      this.db
        .select()
        .from(cupSettings)
        .where(eq(cupSettings.competitionId, competitionId))
        .limit(1),
      this.db
        .select()
        .from(cupMatches)
        .where(
          and(
            eq(cupMatches.id, cupMatchId),
            eq(cupMatches.competitionId, competitionId),
          ),
        )
        .limit(1),
      this.db
        .select()
        .from(cupMatchVetoes)
        .where(eq(cupMatchVetoes.cupMatchId, cupMatchId))
        .limit(1),
    ]);

    const comp = compRows[0];
    const settings = settingsRows[0];
    const match = matchRows[0];
    const veto = vetoRows[0] ?? null;
    if (
      !comp ||
      comp.type !== "cup" ||
      comp.status !== "in_progress" ||
      !settings ||
      !match ||
      match.readyNotifiedAt !== null ||
      (match.status !== "ready" && match.status !== "in_progress") ||
      !match.player1SteamId ||
      !match.player2SteamId
    ) {
      return;
    }

    const [playerContexts, discordMap, channelIds] = await Promise.all([
      resolvePlayerContexts(
        this.db,
        [match.player1SteamId, match.player2SteamId],
        { region: comp.regions[0] },
      ),
      loadDiscordUserMapBySteamIds(this.db, [
        match.player1SteamId,
        match.player2SteamId,
      ]),
      loadBoundChannelIds(this.db, comp.id),
    ]);

    const vetoMode = (settings.vetoMode ?? "none") as CupVetoMode;
    const vetoVenue = (settings.vetoVenue ?? "either") as CupVetoVenue;
    const delayProvisioning =
      shouldDelayCupMatchProvisioning(vetoMode, vetoVenue) &&
      veto?.status !== "completed";

    let serverInfo: ProvisionedServerInfo | null = null;
    let mapSlug: string | null = null;
    let serverWarning: string | null = null;

    if (match.serverId !== null) {
      serverInfo = await loadServerInfoById(this.db, match.serverId);
    } else if (settings.autoProvisionServers && !delayProvisioning) {
      const initialMapSlug =
        veto?.status === "completed" ? (veto.pickedMaps[0] ?? null) : null;
      const provRes = await provisionCupMatchServerFromDb(
        { workerClient: this.workerClient, logger: this.logger },
        {
          competition: comp,
          cupMatch: match,
          player1SteamId: match.player1SteamId,
          player2SteamId: match.player2SteamId,
          playerContexts,
          initialMapSlug,
          vetoMode,
          vetoVenue,
        },
      );
      if (provRes.alreadyInProgress) {
        return;
      }
      serverInfo = provRes.server;
      mapSlug = provRes.mapSlug;
      serverWarning = provRes.warning ?? null;
      // CB-G3-01: If the HTTP call timed out after Worker already committed server_id in PG,
      // re-read cup_matches.server_id so the Match-Ready card still shows the live server address.
      if (!serverInfo) {
        const refreshed = await this.db
          .select({ serverId: cupMatches.serverId })
          .from(cupMatches)
          .where(eq(cupMatches.id, match.id))
          .limit(1);
        const claimedServerId = refreshed[0]?.serverId ?? null;
        if (claimedServerId !== null) {
          serverInfo = await loadServerInfoById(this.db, claimedServerId);
          if (serverInfo) {
            serverWarning = null;
          }
        }
      }
    }

    const eventKey = `match_ready:${match.id}`;
    const player1: CupPlayerDisplay = {
      steamId: match.player1SteamId,
      seed: match.player1Seed,
      escapedDisplayName:
        playerContexts.get(match.player1SteamId)?.escapedDisplayName ??
        "Player 1",
      discordUserId: discordMap.get(match.player1SteamId) ?? null,
    };
    const player2: CupPlayerDisplay = {
      steamId: match.player2SteamId,
      seed: match.player2Seed,
      escapedDisplayName:
        playerContexts.get(match.player2SteamId)?.escapedDisplayName ??
        "Player 2",
      discordUserId: discordMap.get(match.player2SteamId) ?? null,
    };

    const channelPayload = buildCupMatchReadyMessage({
      competition: comp,
      cupMatch: match,
      player1,
      player2,
      server: serverInfo,
      mapSlug,
      serverWarning,
      vetoMode,
      vetoVenue,
      vetoState: veto,
      publicSiteUrl: this.env.publicSiteUrl,
      includePings: true,
    });

    let allHandled = true;
    let firstCardChannelId: string | null = null;
    let firstCardMessageId: string | null = null;

    for (const channelId of channelIds) {
      const ok = await sendToChannelIdempotent({
        db: this.db,
        discordClient: this.discordClient,
        competitionId: comp.id,
        eventKey,
        channelId,
        payload: channelPayload,
        logger: this.logger,
        onSentMessage: (messageId) => {
          if (!firstCardMessageId) {
            firstCardChannelId = channelId;
            firstCardMessageId = messageId;
          }
        },
      });
      if (!ok) {
        allHandled = false;
      }
    }

    // Track the primary Match-Ready card so veto_started / veto_completed events
    // can update the embed and disable buttons in-place.
    if (
      vetoMode !== "none" &&
      firstCardChannelId &&
      firstCardMessageId
    ) {
      const maxMaps = getMaxMapsForMatch(
        (match.bestOf === 1 ||
        match.bestOf === 3 ||
        match.bestOf === 5 ||
        match.bestOf === 7
          ? match.bestOf
          : 3) as CupBestOf,
        match.player1MapAdvantage === 1 ? 1 : 0,
      );
      const now = new Date();
      await this.db
        .insert(cupMatchVetoes)
        .values({
          cupMatchId: match.id,
          competitionId: comp.id,
          mode: vetoMode,
          venue: null,
          status: "pending",
          poolMaps: [...comp.mappoolSlugs],
          maxMaps,
          discordChannelId: firstCardChannelId,
          discordMessageId: firstCardMessageId,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: cupMatchVetoes.cupMatchId,
          set: {
            discordChannelId: firstCardChannelId,
            discordMessageId: firstCardMessageId,
            updatedAt: now,
          },
        })
        .catch((err: unknown) => {
          this.logger.warn("cup_veto_card_ref_persist_failed", {
            competitionId: comp.id,
            cupMatchId: match.id,
            error: serializeError(err),
          });
        });
    }

    const dmPayload = buildCupMatchReadyMessage({
      competition: comp,
      cupMatch: match,
      player1,
      player2,
      server: serverInfo,
      mapSlug,
      serverWarning,
      vetoMode,
      vetoVenue,
      vetoState: veto,
      publicSiteUrl: this.env.publicSiteUrl,
      includePings: false,
    });

    const linkedUserIds = Array.from(
      new Set(
        [player1.discordUserId, player2.discordUserId].filter(
          (id): id is string => typeof id === "string" && id.length > 0,
        ),
      ),
    );
    for (const discordUserId of linkedUserIds) {
      const ok = await sendDmIdempotent({
        db: this.db,
        discordClient: this.discordClient,
        competitionId: comp.id,
        eventKey,
        discordUserId,
        payload: dmPayload,
        logger: this.logger,
      });
      if (!ok) {
        allHandled = false;
      }
    }

    if (allHandled) {
      await this.db
        .update(cupMatches)
        .set({ readyNotifiedAt: new Date(), updatedAt: new Date() })
        .where(
          and(eq(cupMatches.id, match.id), isNull(cupMatches.readyNotifiedAt)),
        );
    }
  }

  async notifyCeremonialDmStarted(competitionId: number): Promise<void> {
    const [compRows, settingsRows, dmRows] = await Promise.all([
      this.db
        .select()
        .from(competitions)
        .where(eq(competitions.id, competitionId))
        .limit(1),
      this.db
        .select()
        .from(cupSettings)
        .where(eq(cupSettings.competitionId, competitionId))
        .limit(1),
      this.db
        .select()
        .from(cupCeremonialDm)
        .where(eq(cupCeremonialDm.competitionId, competitionId))
        .limit(1),
    ]);

    const comp = compRows[0];
    const settings = settingsRows[0];
    const dm = dmRows[0];
    if (
      !comp ||
      comp.type !== "cup" ||
      comp.status !== "ceremonial_dm" ||
      !settings ||
      !dm ||
      dm.status === "completed" ||
      dm.status === "skipped"
    ) {
      return;
    }

    let serverInfo: ProvisionedServerInfo | null = null;
    let serverWarning: string | null = null;

    if (dm.serverId !== null) {
      serverInfo = await loadServerInfoById(this.db, dm.serverId);
    } else if (settings.autoProvisionServers) {
      const provRes = await provisionCeremonialDmServerFromDb(
        { workerClient: this.workerClient, logger: this.logger },
        { competition: comp, dm },
      );
      if (provRes.alreadyInProgress) {
        return;
      }
      serverInfo = provRes.server;
      serverWarning = provRes.warning ?? null;
      if (!serverInfo) {
        const refreshed = await this.db
          .select({ serverId: cupCeremonialDm.serverId })
          .from(cupCeremonialDm)
          .where(eq(cupCeremonialDm.competitionId, comp.id))
          .limit(1);
        const claimedServerId = refreshed[0]?.serverId ?? null;
        if (claimedServerId !== null) {
          serverInfo = await loadServerInfoById(this.db, claimedServerId);
          if (serverInfo) {
            serverWarning = null;
          }
        }
      }
    }

    const [channelIds, checkedInRows] = await Promise.all([
      loadBoundChannelIds(this.db, comp.id),
      this.db
        .select({ steamId: cupRegistrations.steamId })
        .from(cupRegistrations)
        .where(
          and(
            eq(cupRegistrations.competitionId, comp.id),
            eq(cupRegistrations.status, "checked_in"),
          ),
        ),
    ]);

    const eventKey = `ceremonial_dm_start:${comp.id}`;
    const channelPayload = buildCeremonialDmStartMessage({
      competition: comp,
      dm,
      determinesSeeding: settings.ceremonialDmDeterminesSeeding,
      server: serverInfo,
      serverWarning,
      publicSiteUrl: this.env.publicSiteUrl,
      isDm: false,
    });

    let allHandled = true;
    for (const channelId of channelIds) {
      const ok = await sendToChannelIdempotent({
        db: this.db,
        discordClient: this.discordClient,
        competitionId: comp.id,
        eventKey,
        channelId,
        payload: channelPayload,
        logger: this.logger,
      });
      if (!ok) {
        allHandled = false;
      }
    }

    const discordMap = await loadDiscordUserMapBySteamIds(
      this.db,
      checkedInRows.map((r) => r.steamId),
    );
    const dmPayload = buildCeremonialDmStartMessage({
      competition: comp,
      dm,
      determinesSeeding: settings.ceremonialDmDeterminesSeeding,
      server: serverInfo,
      serverWarning,
      publicSiteUrl: this.env.publicSiteUrl,
      isDm: true,
    });

    for (const discordUserId of new Set(discordMap.values())) {
      const ok = await sendDmIdempotent({
        db: this.db,
        discordClient: this.discordClient,
        competitionId: comp.id,
        eventKey,
        discordUserId,
        payload: dmPayload,
        logger: this.logger,
      });
      if (!ok) {
        allHandled = false;
      }
    }

    if (allHandled && dm.notifiedAt === null) {
      await this.db
        .update(cupCeremonialDm)
        .set({ notifiedAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            eq(cupCeremonialDm.competitionId, comp.id),
            isNull(cupCeremonialDm.notifiedAt),
          ),
        );
    }
  }

  async notifyCeremonialDmCompleted(competitionId: number): Promise<void> {
    const [compRows, settingsRows, dmRows, resultRows, channelIds] =
      await Promise.all([
        this.db
          .select()
          .from(competitions)
          .where(eq(competitions.id, competitionId))
          .limit(1),
        this.db
          .select()
          .from(cupSettings)
          .where(eq(cupSettings.competitionId, competitionId))
          .limit(1),
        this.db
          .select()
          .from(cupCeremonialDm)
          .where(eq(cupCeremonialDm.competitionId, competitionId))
          .limit(1),
        this.db
          .select()
          .from(cupCeremonialDmResults)
          .where(eq(cupCeremonialDmResults.competitionId, competitionId))
          .orderBy(asc(cupCeremonialDmResults.placement)),
        loadBoundChannelIds(this.db, competitionId),
      ]);

    const comp = compRows[0];
    const settings = settingsRows[0];
    const dm = dmRows[0];
    if (!comp || comp.type !== "cup" || !settings || !dm || dm.status !== "completed") {
      return;
    }

    const playerContexts = await resolvePlayerContexts(
      this.db,
      resultRows.map((r) => r.steamId),
      { region: comp.regions[0] },
    );

    const payload = buildCeremonialDmCompletedMessage({
      competition: comp,
      dm,
      determinesSeeding: settings.ceremonialDmDeterminesSeeding,
      results: resultRows.map((r) => ({
        ...r,
        escapedDisplayName:
          playerContexts.get(r.steamId)?.escapedDisplayName ?? r.steamId,
      })),
      publicSiteUrl: this.env.publicSiteUrl,
    });

    const eventKey = `ceremonial_dm_completed:${comp.id}`;
    for (const channelId of channelIds) {
      await sendToChannelIdempotent({
        db: this.db,
        discordClient: this.discordClient,
        competitionId: comp.id,
        eventKey,
        channelId,
        payload,
        logger: this.logger,
      });
    }
  }

  async notifyVetoUpdated(
    competitionId: number,
    cupMatchId: number,
    eventType: "veto_started" | "veto_completed",
  ): Promise<void> {
    const [compRows, settingsRows, matchRows, vetoRows] = await Promise.all([
      this.db
        .select()
        .from(competitions)
        .where(eq(competitions.id, competitionId))
        .limit(1),
      this.db
        .select()
        .from(cupSettings)
        .where(eq(cupSettings.competitionId, competitionId))
        .limit(1),
      this.db
        .select()
        .from(cupMatches)
        .where(
          and(
            eq(cupMatches.id, cupMatchId),
            eq(cupMatches.competitionId, competitionId),
          ),
        )
        .limit(1),
      this.db
        .select()
        .from(cupMatchVetoes)
        .where(eq(cupMatchVetoes.cupMatchId, cupMatchId))
        .limit(1),
    ]);

    const comp = compRows[0];
    const settings = settingsRows[0];
    const match = matchRows[0];
    const veto = vetoRows[0];
    if (
      !comp ||
      comp.type !== "cup" ||
      !settings ||
      !match ||
      !veto ||
      !match.player1SteamId ||
      !match.player2SteamId
    ) {
      return;
    }

    const [playerContexts, discordMap, serverInfo] = await Promise.all([
      resolvePlayerContexts(
        this.db,
        [match.player1SteamId, match.player2SteamId],
        { region: comp.regions[0] },
      ),
      loadDiscordUserMapBySteamIds(this.db, [
        match.player1SteamId,
        match.player2SteamId,
      ]),
      loadServerInfoById(this.db, match.serverId),
    ]);

    const player1: CupPlayerDisplay = {
      steamId: match.player1SteamId,
      seed: match.player1Seed,
      escapedDisplayName:
        playerContexts.get(match.player1SteamId)?.escapedDisplayName ??
        "Player 1",
      discordUserId: discordMap.get(match.player1SteamId) ?? null,
    };
    const player2: CupPlayerDisplay = {
      steamId: match.player2SteamId,
      seed: match.player2Seed,
      escapedDisplayName:
        playerContexts.get(match.player2SteamId)?.escapedDisplayName ??
        "Player 2",
      discordUserId: discordMap.get(match.player2SteamId) ?? null,
    };

    const updatedCard = buildCupMatchReadyMessage({
      competition: comp,
      cupMatch: match,
      player1,
      player2,
      server: serverInfo,
      mapSlug: veto.status === "completed" ? (veto.pickedMaps[0] ?? null) : null,
      vetoMode: (settings.vetoMode ?? "none") as CupVetoMode,
      vetoVenue: (settings.vetoVenue ?? "either") as CupVetoVenue,
      vetoState: veto,
      publicSiteUrl: this.env.publicSiteUrl,
      includePings: false,
    });

    let editedExistingCard = false;
    if (veto.discordChannelId && veto.discordMessageId) {
      try {
        const channel = await this.discordClient.channels.fetch(
          veto.discordChannelId,
        );
        if (
          channel &&
          typeof channel === "object" &&
          "messages" in channel &&
          channel.messages &&
          typeof (channel.messages as { fetch?: unknown }).fetch === "function"
        ) {
          const msg = await (
            channel.messages as {
              fetch: (id: string) => Promise<{
                edit: (opts: unknown) => Promise<unknown>;
              }>;
            }
          ).fetch(veto.discordMessageId);
          await msg.edit({
            embeds: updatedCard.embeds,
            components: updatedCard.components,
            allowedMentions: NO_MENTIONS,
          });
          editedExistingCard = true;
        }
      } catch (err: unknown) {
        this.logger.warn("cup_veto_card_edit_failed", {
          competitionId: comp.id,
          cupMatchId: match.id,
          eventType,
          error: serializeError(err),
        });
      }
    }

    if (eventType === "veto_completed" && !editedExistingCard) {
      const channelIds = await loadBoundChannelIds(this.db, comp.id);
      const eventKey = `veto_completed:${match.id}`;
      for (const channelId of channelIds) {
        await sendToChannelIdempotent({
          db: this.db,
          discordClient: this.discordClient,
          competitionId: comp.id,
          eventKey,
          channelId,
          payload: updatedCard,
          logger: this.logger,
        });
      }
    }
  }

  async notifyMatchCompleted(
    competitionId: number,
    cupMatchId: number,
  ): Promise<void> {
    const [compRows, matchRows] = await Promise.all([
      this.db
        .select()
        .from(competitions)
        .where(eq(competitions.id, competitionId))
        .limit(1),
      this.db
        .select()
        .from(cupMatches)
        .where(
          and(
            eq(cupMatches.id, cupMatchId),
            eq(cupMatches.competitionId, competitionId),
          ),
        )
        .limit(1),
    ]);

    const comp = compRows[0];
    const match = matchRows[0];
    if (
      !comp ||
      comp.type !== "cup" ||
      !match ||
      match.status !== "completed" ||
      match.resultNotifiedAt !== null
    ) {
      return;
    }

    const steamIds = [match.player1SteamId, match.player2SteamId].filter(
      (id): id is string => typeof id === "string" && id.length > 0,
    );

    const [playerContexts, gameRows, channelIds] = await Promise.all([
      resolvePlayerContexts(this.db, steamIds, { region: comp.regions[0] }),
      this.db
        .select()
        .from(cupMatchGames)
        .where(eq(cupMatchGames.cupMatchId, match.id))
        .orderBy(asc(cupMatchGames.gameNumber)),
      loadBoundChannelIds(this.db, comp.id),
    ]);

    const p1Name = match.player1SteamId
      ? (playerContexts.get(match.player1SteamId)?.escapedDisplayName ??
        "Player 1")
      : "TBD";
    const p2Name = match.player2SteamId
      ? (playerContexts.get(match.player2SteamId)?.escapedDisplayName ??
        "Player 2")
      : "TBD";

    const payload = buildCupMatchResultMessage({
      competition: comp,
      cupMatch: match,
      player1EscapedName: p1Name,
      player2EscapedName: p2Name,
      games: gameRows,
      publicSiteUrl: this.env.publicSiteUrl,
    });

    const eventKey = `match_result:${match.id}`;
    let allHandled = true;
    for (const channelId of channelIds) {
      const ok = await sendToChannelIdempotent({
        db: this.db,
        discordClient: this.discordClient,
        competitionId: comp.id,
        eventKey,
        channelId,
        payload,
        logger: this.logger,
      });
      if (!ok) {
        allHandled = false;
      }
    }

    if (allHandled) {
      await this.db
        .update(cupMatches)
        .set({ resultNotifiedAt: new Date(), updatedAt: new Date() })
        .where(
          and(eq(cupMatches.id, match.id), isNull(cupMatches.resultNotifiedAt)),
        );
    }
  }

  async notifyCompetitionCompleted(competitionId: number): Promise<void> {
    const compRows = await this.db
      .select()
      .from(competitions)
      .where(eq(competitions.id, competitionId))
      .limit(1);
    const comp = compRows[0];
    if (
      !comp ||
      comp.type !== "cup" ||
      comp.status !== "completed" ||
      !comp.winnerSteamId
    ) {
      return;
    }

    const podiumSteamIds = [
      comp.winnerSteamId,
      comp.runnerUpSteamId,
      comp.thirdPlaceSteamId,
    ].filter((id): id is string => typeof id === "string" && id.length > 0);

    const [settingsRows, playerContexts, regRows, channelIds] =
      await Promise.all([
        this.db
          .select({ format: cupSettings.format })
          .from(cupSettings)
          .where(eq(cupSettings.competitionId, competitionId))
          .limit(1),
        resolvePlayerContexts(this.db, podiumSteamIds, {
          region: comp.regions[0],
        }),
        this.db
          .select({ status: cupRegistrations.status })
          .from(cupRegistrations)
          .where(eq(cupRegistrations.competitionId, competitionId)),
        loadBoundChannelIds(this.db, comp.id),
      ]);

    const format = settingsRows[0]?.format ?? "single_elim";
    const participantCount = regRows.filter(
      (r) => r.status === "checked_in",
    ).length;

    const payload = buildCupPodiumMessage({
      competition: comp,
      format,
      winnerEscapedName:
        playerContexts.get(comp.winnerSteamId)?.escapedDisplayName ??
        "Champion",
      runnerUpEscapedName: comp.runnerUpSteamId
        ? (playerContexts.get(comp.runnerUpSteamId)?.escapedDisplayName ??
          "Runner-Up")
        : null,
      thirdPlaceEscapedName: comp.thirdPlaceSteamId
        ? (playerContexts.get(comp.thirdPlaceSteamId)?.escapedDisplayName ??
          "3rd Place")
        : null,
      participantCount,
      publicSiteUrl: this.env.publicSiteUrl,
    });

    for (const channelId of channelIds) {
      await sendToChannelIdempotent({
        db: this.db,
        discordClient: this.discordClient,
        competitionId: comp.id,
        eventKey: EVENT_KEY_CUP_COMPLETED,
        channelId,
        payload,
        logger: this.logger,
      });
    }
  }
}
