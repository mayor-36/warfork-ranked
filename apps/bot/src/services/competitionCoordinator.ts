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
  cupMatches,
  cupMatchGames,
  cupRegistrations,
  cupSettings,
  discordLinks,
  servers,
  type Competition,
  type CupMatch,
  type CupMatchGame,
  type CupSetting,
  type Database,
} from "@warfork-ranked/db";
import {
  escapeDiscordMarkdown,
  getRegionLabel,
  normalizeRegionSlug,
  SUPER_REGION_LABELS,
  type CompetitionSuperRegion,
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
const COLOR_READY = 0x10b981;
const COLOR_RESULT = 0x3b82f6;
const COLOR_PODIUM = 0xeab308;

const PERMANENT_CHANNEL_ERROR_CODES = new Set([10003, 50001, 50013]);
const CLOSED_DM_ERROR_CODES = new Set([10013, 50007]);

const EVENT_KEY_CHECKIN_OPEN = "checkin_open";
const EVENT_KEY_CUP_COMPLETED = "cup_completed";

export const COMPETITION_EVENT_TYPES = [
  "check_in_opened",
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

const inFlightCupProvisions = new Set<number>();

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
  cupMatch: Pick<CupMatch, "id" | "matchKey" | "stageLabel" | "bestOf">;
  player1: CupPlayerDisplay;
  player2: CupPlayerDisplay;
  server: ProvisionedServerInfo | null;
  mapSlug?: string | null;
  serverWarning?: string | null;
  publicSiteUrl: string;
  includePings?: boolean;
  isServerUpdate?: boolean;
}): MessageCreateOptions {
  const cupUrl = buildCupUrl(params.publicSiteUrl, params.competition.slug);
  const safeTitle = escapeDiscordMarkdown(params.competition.title);
  const safeStage = escapeDiscordMarkdown(params.cupMatch.stageLabel);
  const safeMatchKey = sanitizeInlineCode(params.cupMatch.matchKey);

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

  const embed = new EmbedBuilder()
    .setColor(COLOR_READY)
    .setTitle(`${heading} (${safeMatchKey})`.slice(0, 256))
    .setURL(cupUrl)
    .setDescription(
      [
        `**${safeStage}** · **Bo${params.cupMatch.bestOf}**`,
        formatPlayerLine(params.player1),
        formatPlayerLine(params.player2),
      ]
        .join("\n")
        .slice(0, 4096),
    )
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
  >;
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
      await channel.send(params.payload);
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
    cupMatch: Pick<CupMatch, "id">;
    player1SteamId: string;
    player2SteamId: string;
    playerContexts: ReadonlyMap<string, ResolvedPlayerContext>;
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
    });

    deps.logger.info("cup_match_server_provision_attempt", {
      competitionId: params.competition.id,
      cupMatchId: params.cupMatch.id,
      ok: res.ok,
      serverId: res.server?.id ?? null,
      poolSwitched: res.poolSwitched,
      mapSwitched: res.mapSwitched,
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
): Promise<CupManualProvisionResult> {
  const logger = deps.logger ?? defaultLogger;

  const compRows = await deps.db
    .select()
    .from(competitions)
    .where(eq(competitions.id, competitionId))
    .limit(1);
  const comp = compRows[0];
  if (!comp || comp.type !== "cup") {
    return {
      ok: false,
      server: null,
      mapSlug: null,
      notActive: true,
      warning: "Competition not found.",
    };
  }

  const matchRows = await deps.db
    .select()
    .from(cupMatches)
    .where(
      and(
        eq(cupMatches.id, cupMatchId),
        eq(cupMatches.competitionId, competitionId),
      ),
    )
    .limit(1);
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
        await this.notifyCheckInOpened(comp.id);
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
        await this.notifyMatchReady(row.competitionId, row.cupMatchId);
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
        await this.notifyMatchCompleted(row.competitionId, row.cupMatchId);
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
        await this.notifyCompetitionCompleted(row.id);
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
    const [compRows, settingsRows, matchRows] = await Promise.all([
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
    ]);

    const comp = compRows[0];
    const settings = settingsRows[0];
    const match = matchRows[0];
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

    let serverInfo: ProvisionedServerInfo | null = null;
    let mapSlug: string | null = null;
    let serverWarning: string | null = null;

    if (match.serverId !== null) {
      serverInfo = await loadServerInfoById(this.db, match.serverId);
    } else if (settings.autoProvisionServers) {
      const provRes = await provisionCupMatchServerFromDb(
        { workerClient: this.workerClient, logger: this.logger },
        {
          competition: comp,
          cupMatch: match,
          player1SteamId: match.player1SteamId,
          player2SteamId: match.player2SteamId,
          playerContexts,
        },
      );
      if (provRes.alreadyInProgress) {
        return;
      }
      serverInfo = provRes.server;
      mapSlug = provRes.mapSlug;
      serverWarning = provRes.warning ?? null;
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
      publicSiteUrl: this.env.publicSiteUrl,
      includePings: true,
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

    const dmPayload = buildCupMatchReadyMessage({
      competition: comp,
      cupMatch: match,
      player1,
      player2,
      server: serverInfo,
      mapSlug,
      serverWarning,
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
