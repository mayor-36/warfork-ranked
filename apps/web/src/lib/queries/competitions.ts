import { and, asc, count, desc, eq, inArray, ne, sql, type SQL } from "drizzle-orm";
import {
  COMPETITION_STATUSES,
  COMPETITION_TYPES,
  SUPER_REGION_LABELS,
  competitionSlugSchema,
  isValidCompetitionSuperRegion,
  isValidRegion,
  normalizeMapSlug,
  normalizeSteamAvatarHash,
  resolveEffectiveCountryCode,
  type CompetitionStatus,
  type CompetitionSuperRegion,
  type CompetitionType,
  type CountryCode,
  type CupBestOfRules,
  type CupCeremonialDmStatus,
  type CupFormat,
  type CupGrandFinalMode,
  type CupMatchBracketSection,
  type CupMatchGameSource,
  type CupMatchStatus,
  type CupRegistrationStatus,
  type CupSeedingMode,
  type CupVetoMode,
  type CupVetoStatus,
  type CupVetoStepRecord,
  type CupVetoVenue,
  type CupVodChapter,
  type CupVodCodec,
  type CupVodPovMode,
  type CupVodStatus,
  type CupVodTier,
} from "@warfork-ranked/shared";
import {
  competitions,
  cupCeremonialDm,
  cupCeremonialDmResults,
  cupMatchGames,
  cupMatches,
  cupMatchVetoes,
  cupRegistrations,
  cupSettings,
  cupVods,
  maps,
  matches,
  matchParticipants,
  players,
  servers,
  steamPlayerSummaries,
  type Database,
} from "@warfork-ranked/db";
import {
  resolvePublicDemoMetadata,
  type DemoPrivacyParticipant,
} from "../demoPrivacy.js";
import { buildR2PublicUrl, getWebEnv, type WebEnv } from "../env.js";
import { resolveMapImageUrl } from "../mapImages.js";
import { getSafeExternalVodHref } from "../competitions/messages.js";
import {
  loadPublicModerationContext,
  type PublicModerationContext,
} from "./moderation.js";
import { getActiveServersWithSnapshots } from "./servers.js";

export interface PublicPlayerIdentity {
  steamId: string;
  nameRaw: string;
  nameClean: string;
  countryCode: CountryCode | null;
  steamAvatarHash: string | null;
  profileHidden: boolean;
}

export interface PublicCupSummary {
  format: CupFormat;
  checkInOpensAt: string;
  checkInClosesAt: string;
  minPlayers: number;
  maxPlayers: number;
  seedingMode: CupSeedingMode;
  allowAnyMapAutoPull: boolean;
  hasThirdPlaceMatch: boolean;
  grandFinalMode: CupGrandFinalMode;
  ceremonialDmEnabled: boolean;
  ceremonialDmDeterminesSeeding: boolean;
  ceremonialDmMap: string | null;
  ceremonialDmTimeLimitMin: number;
  ceremonialDmMinPlayersGt: number | null;
  vetoMode: CupVetoMode;
  vetoVenue: CupVetoVenue;
  bestOfRules: CupBestOfRules;
  autoProvisionServers: boolean;
  bracketGeneratedAt: string | null;
  mainCount: number;
  registeredCount: number;
  checkedInCount: number;
  waitlistCount: number;
}

export interface PublicCompetitionSummary {
  id: number;
  slug: string;
  type: CompetitionType;
  title: string;
  description: string | null;
  gametype: string;
  superRegion: CompetitionSuperRegion;
  superRegionLabel: string;
  regions: string[];
  mappoolSlugs: string[];
  startsAt: string;
  endsAt: string | null;
  status: CompetitionStatus;
  startedAt: string | null;
  completedAt: string | null;
  winner: PublicPlayerIdentity | null;
  runnerUp: PublicPlayerIdentity | null;
  thirdPlace: PublicPlayerIdentity | null;
  cup: PublicCupSummary | null;
}

export interface PublicCupRegistrationItem {
  id: number;
  player: PublicPlayerIdentity;
  status: CupRegistrationStatus;
  wasWaitlisted: boolean;
  waitlistPosition: number | null;
  seed: number | null;
  seedOrdinalSnapshot: number | null;
  seedRatingSnapshot: number | null;
  seedRegionSnapshot: string | null;
  registeredAt: string;
  checkedInAt: string | null;
}

export interface PublicCupMatchGameItem {
  id: number;
  cupMatchId: number;
  cupMatchKey: string;
  stageLabel: string;
  gameNumber: number;
  matchId: number | null;
  mapName: string | null;
  mapImageUrl: string | null;
  player1: PublicPlayerIdentity | null;
  player2: PublicPlayerIdentity | null;
  player1Score: number | null;
  player2Score: number | null;
  winner: PublicPlayerIdentity | null;
  forfeit: boolean;
  source: CupMatchGameSource;
  demoFilename: string | null;
  demoUrl: string | null;
  demoSizeBytes: number | null;
  playedAt: string;
}

export interface PublicCupVodItem {
  id: number;
  cupMatchId: number;
  povMode: CupVodPovMode;
  povSteamId: string | null;
  tier: CupVodTier;
  codec: CupVodCodec;
  includeTitleCards: boolean;
  status: CupVodStatus;
  progressPct: number;
  stageText: string | null;
  downloadUrl: string | null;
  fileSizeBytes: number | null;
  durationSec: number | null;
  chapters: CupVodChapter[];
  chaptersText: string;
  expiresAt: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface PublicCupServerConnectInfo {
  id: number;
  slug: string;
  name: string;
  region: string;
  connectAddress: string;
  steamUrl: string | null;
}

export interface PublicCupMatchVetoStep {
  stepIndex: number;
  action: "ban" | "pick" | "decider";
  actor: "A" | "B" | "auto";
  actorPlayer: PublicPlayerIdentity | null;
  mapSlug: string;
  at: string | null;
}

export interface PublicCupMatchVetoSummary {
  mode: Exclude<CupVetoMode, "none">;
  venue: string | null;
  status: CupVetoStatus;
  poolMaps: string[];
  maxMaps: number;
  coinTossWinner: PublicPlayerIdentity | null;
  firstActor: PublicPlayerIdentity | null;
  secondActor: PublicPlayerIdentity | null;
  currentStepIndex: number;
  steps: PublicCupMatchVetoStep[];
  pickedMaps: string[];
  bannedMaps: string[];
  startedAt: string | null;
  completedAt: string | null;
}

export interface PublicCeremonialDmResultItem {
  id: number;
  player: PublicPlayerIdentity;
  placement: number;
  score: number;
  frags: number;
  deaths: number;
  suicides: number;
  damageGiven: number;
  source: CupMatchGameSource;
}

export interface PublicCeremonialDmDetail {
  status: CupCeremonialDmStatus;
  mapName: string;
  timeLimitMin: number;
  matchId: number | null;
  demoFilename: string | null;
  demoUrl: string | null;
  demoSizeBytes: number | null;
  server: PublicCupServerConnectInfo | null;
  startedAt: string | null;
  completedAt: string | null;
  results: PublicCeremonialDmResultItem[];
}

export interface PublicCupMatchItem {
  id: number;
  matchKey: string;
  bracketSection: CupMatchBracketSection;
  roundNumber: number;
  matchOrder: number;
  stageLabel: string;
  bestOf: number;
  player1MapAdvantage: 0 | 1;
  status: CupMatchStatus;
  player1: PublicPlayerIdentity | null;
  player1Seed: number | null;
  player1Wins: number;
  player2: PublicPlayerIdentity | null;
  player2Seed: number | null;
  player2Wins: number;
  winnerSteamId: string | null;
  loserSteamId: string | null;
  isWalkover: boolean;
  manualOverride: boolean;
  nextWinnerMatchId: number | null;
  nextWinnerSlot: number | null;
  nextLoserMatchId: number | null;
  nextLoserSlot: number | null;
  externalVodUrl: string | null;
  readyAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  server: PublicCupServerConnectInfo | null;
  veto: PublicCupMatchVetoSummary | null;
  games: PublicCupMatchGameItem[];
  vods: PublicCupVodItem[];
}

export interface PublicCompetitionMapItem {
  slug: string;
  displayName: string;
  imageUrl: string | null;
}

export interface PublicCompetitionServerItem {
  id: number;
  slug: string;
  name: string;
  hostnameRaw: string | null;
  region: string;
  connectAddress: string;
  steamUrl: string | null;
  mapName: string | null;
  mapImageUrl: string | null;
  playerCount: number;
  maxPlayers: number;
  polledAt: string;
}

export interface PublicCompetitionDetail {
  competition: PublicCompetitionSummary;
  ceremonialDm: PublicCeremonialDmDetail | null;
  registrations: PublicCupRegistrationItem[];
  matches: PublicCupMatchItem[];
  matchHistory: PublicCupMatchGameItem[];
  mappool: PublicCompetitionMapItem[];
  servers: PublicCompetitionServerItem[];
  hasActiveVodRender: boolean;
}

export interface ListPublicCompetitionsOptions {
  type?: string;
  status?: string;
  superRegion?: string;
  page?: number;
  limit?: number;
}

export interface ListPublicCompetitionsResult {
  total: number;
  page: number;
  limit: number;
  items: PublicCompetitionSummary[];
}

const PUBLIC_STATUS_SET: ReadonlySet<string> = new Set(
  COMPETITION_STATUSES.filter((s) => s !== "draft"),
);
const COMPETITION_TYPE_SET: ReadonlySet<string> = new Set(COMPETITION_TYPES);
const SAFE_CONNECT_ADDR_REGEX = /^[A-Za-z0-9._-]+:\d{1,5}$/;

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function buildSteamConnectUrl(connectAddress: string): string | null {
  return SAFE_CONNECT_ADDR_REGEX.test(connectAddress)
    ? `steam://connect/${connectAddress}`
    : null;
}

function sortMapSlugs(slugs: readonly string[]): string[] {
  return [...slugs]
    .map((s) => normalizeMapSlug(s))
    .filter((s) => s.length > 0)
    .sort((a, b) => a.localeCompare(b));
}

function resolveIdentity(
  steamId: string | null | undefined,
  rawNamesBySteam: ReadonlyMap<
    string,
    {
      latestName: string;
      latestNameRaw: string;
      countryCode: string | null;
      steamAvatarHash: string | null;
    }
  >,
  modCtx: PublicModerationContext,
): PublicPlayerIdentity | null {
  if (!steamId) return null;
  const row = rawNamesBySteam.get(steamId);
  const profile = modCtx.getProfile(steamId);
  const isObscured = modCtx.isNameObscured(steamId);
  const profileHidden = modCtx.isProfileHidden(steamId);
  const fallbackRaw = profileHidden
    ? "[Redacted]"
    : (row?.latestNameRaw ?? row?.latestName ?? steamId);
  const fallbackClean = profileHidden
    ? "[Redacted]"
    : (row?.latestName ?? steamId);
  const resolved = modCtx.resolveIdentityName(steamId, fallbackRaw, fallbackClean);
  return {
    steamId,
    nameRaw: profileHidden ? "[Redacted]" : resolved.nameRaw,
    nameClean: profileHidden ? "[Redacted]" : resolved.nameClean,
    countryCode:
      isObscured || profileHidden
        ? null
        : resolveEffectiveCountryCode(
            profile?.countryCode,
            profile?.countryCodeOverridden,
            row?.countryCode,
          ),
    steamAvatarHash:
      isObscured || profileHidden
        ? null
        : normalizeSteamAvatarHash(row?.steamAvatarHash),
    profileHidden,
  };
}

function formatChaptersText(chapters: readonly CupVodChapter[]): string {
  if (!Array.isArray(chapters) || chapters.length === 0) return "";
  return chapters
    .filter(
      (c) =>
        typeof c?.timestamp === "string" &&
        typeof c?.title === "string" &&
        c.timestamp.trim().length > 0 &&
        c.title.trim().length > 0,
    )
    .map((c) => `${c.timestamp.trim()} ${c.title.trim()}`)
    .join("\n");
}

function buildStatusCondition(rawStatus: string | undefined): SQL | "empty" | null {
  if (!rawStatus) return null;
  const normalized = rawStatus.trim().toLowerCase();
  if (normalized === "" || normalized === "all") return null;
  if (normalized === "upcoming" || normalized === "open") {
    return inArray(competitions.status, ["registration", "check_in", "check_in_closed"]);
  }
  if (normalized === "live") {
    return inArray(competitions.status, ["ceremonial_dm", "in_progress"]);
  }
  if (PUBLIC_STATUS_SET.has(normalized)) {
    return eq(competitions.status, normalized);
  }
  return "empty";
}

function normalizeCompetitionListCounts(
  rows: ReadonlyArray<{
    competitionId: number;
    status: string;
    wasWaitlisted: boolean;
    cnt: number;
  }>,
): Map<number, { mainCount: number; registeredCount: number; checkedInCount: number; waitlistCount: number }> {
  const map = new Map<
    number,
    { mainCount: number; registeredCount: number; checkedInCount: number; waitlistCount: number }
  >();
  for (const row of rows) {
    const entry = map.get(row.competitionId) ?? {
      mainCount: 0,
      registeredCount: 0,
      checkedInCount: 0,
      waitlistCount: 0,
    };
    const n = Number(row.cnt) || 0;
    if (row.status === "registered") {
      entry.registeredCount += n;
      if (!row.wasWaitlisted) entry.mainCount += n;
    } else if (row.status === "checked_in") {
      entry.checkedInCount += n;
      if (!row.wasWaitlisted) {
        entry.mainCount += n;
      } else {
        entry.waitlistCount += n;
      }
    } else if (row.status === "waitlisted") {
      entry.waitlistCount += n;
    }
    map.set(row.competitionId, entry);
  }
  return map;
}

async function fetchPlayerNamesMap(
  db: Database,
  steamIds: readonly string[],
): Promise<
  Map<
    string,
    {
      latestName: string;
      latestNameRaw: string;
      countryCode: string | null;
      steamAvatarHash: string | null;
    }
  >
> {
  const unique = [...new Set(steamIds.filter((id) => id.trim().length > 0))];
  const map = new Map<
    string,
    {
      latestName: string;
      latestNameRaw: string;
      countryCode: string | null;
      steamAvatarHash: string | null;
    }
  >();
  if (unique.length === 0) return map;

  const [rows, summaryRows] = await Promise.all([
    db
      .select({
        steamId: players.steamId,
        latestName: players.latestName,
        latestNameRaw: players.latestNameRaw,
        countryCode: players.countryCode,
        steamAvatarHash: players.steamAvatarHash,
      })
      .from(players)
      .where(inArray(players.steamId, unique)),
    db
      .select({
        steamId: steamPlayerSummaries.steamId,
        personaName: steamPlayerSummaries.personaName,
        countryCode: steamPlayerSummaries.countryCode,
        steamAvatarHash: steamPlayerSummaries.steamAvatarHash,
      })
      .from(steamPlayerSummaries)
      .where(inArray(steamPlayerSummaries.steamId, unique)),
  ]);

  const summaryBySteam = new Map(summaryRows.map((s) => [s.steamId, s]));

  for (const row of rows) {
    const summary = summaryBySteam.get(row.steamId);
    map.set(row.steamId, {
      latestName: row.latestName,
      latestNameRaw: row.latestNameRaw,
      countryCode: row.countryCode ?? summary?.countryCode ?? null,
      steamAvatarHash: row.steamAvatarHash ?? summary?.steamAvatarHash ?? null,
    });
  }

  for (const summary of summaryRows) {
    if (map.has(summary.steamId)) continue;
    const fallbackName = summary.personaName?.trim() || summary.steamId;
    map.set(summary.steamId, {
      latestName: fallbackName,
      latestNameRaw: fallbackName,
      countryCode: summary.countryCode,
      steamAvatarHash: summary.steamAvatarHash,
    });
  }
  return map;
}

export async function listPublicCompetitions(
  db: Database,
  options: ListPublicCompetitionsOptions = {},
): Promise<ListPublicCompetitionsResult> {
  const page = Math.max(1, Math.floor(options.page ?? 1));
  const limit = Math.min(50, Math.max(1, Math.floor(options.limit ?? 20)));
  const offset = (page - 1) * limit;

  const conditions: SQL[] = [ne(competitions.status, "draft")];

  const rawType = options.type?.trim().toLowerCase() ?? "";
  if (rawType && rawType !== "all") {
    if (!COMPETITION_TYPE_SET.has(rawType)) {
      return { total: 0, page, limit, items: [] };
    }
    conditions.push(eq(competitions.type, rawType));
  }

  const statusCond = buildStatusCondition(options.status);
  if (statusCond === "empty") {
    return { total: 0, page, limit, items: [] };
  }
  if (statusCond) {
    conditions.push(statusCond);
  }

  const rawRegion = options.superRegion?.trim().toLowerCase() ?? "";
  if (rawRegion && rawRegion !== "all") {
    if (isValidCompetitionSuperRegion(rawRegion)) {
      conditions.push(eq(competitions.superRegion, rawRegion));
    } else if (isValidRegion(rawRegion)) {
      conditions.push(sql`${rawRegion} = ANY(${competitions.regions})`);
    } else {
      return { total: 0, page, limit, items: [] };
    }
  }

  const whereClause = conditions.length === 1 ? conditions[0]! : and(...conditions)!;

  const [countRows, compRows] = await Promise.all([
    db.select({ total: count() }).from(competitions).where(whereClause),
    db
      .select({
        id: competitions.id,
        slug: competitions.slug,
        type: competitions.type,
        title: competitions.title,
        description: competitions.description,
        gametype: competitions.gametype,
        superRegion: competitions.superRegion,
        regions: competitions.regions,
        mappoolSlugs: competitions.mappoolSlugs,
        startsAt: competitions.startsAt,
        endsAt: competitions.endsAt,
        status: competitions.status,
        winnerSteamId: competitions.winnerSteamId,
        runnerUpSteamId: competitions.runnerUpSteamId,
        thirdPlaceSteamId: competitions.thirdPlaceSteamId,
        startedAt: competitions.startedAt,
        completedAt: competitions.completedAt,
      })
      .from(competitions)
      .where(whereClause)
      .orderBy(
        sql`CASE ${competitions.status}
          WHEN 'in_progress' THEN 0
          WHEN 'ceremonial_dm' THEN 1
          WHEN 'check_in' THEN 2
          WHEN 'check_in_closed' THEN 3
          WHEN 'registration' THEN 4
          WHEN 'completed' THEN 5
          ELSE 6
        END`,
        desc(competitions.startsAt),
        desc(competitions.id),
      )
      .limit(limit)
      .offset(offset),
  ]);

  const total = Number(countRows[0]?.total ?? 0);
  if (compRows.length === 0) {
    return { total, page, limit, items: [] };
  }

  const compIds = compRows.map((c) => c.id);
  const podiumSteamIds = compRows.flatMap((c) =>
    [c.winnerSteamId, c.runnerUpSteamId, c.thirdPlaceSteamId].filter(
      (id): id is string => typeof id === "string" && id.length > 0,
    ),
  );

  const [settingsRows, regCountRows, playerNames, modCtx] = await Promise.all([
    db
      .select()
      .from(cupSettings)
      .where(inArray(cupSettings.competitionId, compIds)),
    db
      .select({
        competitionId: cupRegistrations.competitionId,
        status: cupRegistrations.status,
        wasWaitlisted: cupRegistrations.wasWaitlisted,
        cnt: count(),
      })
      .from(cupRegistrations)
      .where(inArray(cupRegistrations.competitionId, compIds))
      .groupBy(
        cupRegistrations.competitionId,
        cupRegistrations.status,
        cupRegistrations.wasWaitlisted,
      ),
    fetchPlayerNamesMap(db, podiumSteamIds),
    loadPublicModerationContext(db, podiumSteamIds),
  ]);

  const settingsByComp = new Map(settingsRows.map((s) => [s.competitionId, s]));
  const countsByComp = normalizeCompetitionListCounts(regCountRows);

  const items: PublicCompetitionSummary[] = compRows.map((c) => {
    const s = settingsByComp.get(c.id);
    const cnt = countsByComp.get(c.id) ?? {
      mainCount: 0,
      registeredCount: 0,
      checkedInCount: 0,
      waitlistCount: 0,
    };
    const superRegion = isValidCompetitionSuperRegion(c.superRegion)
      ? c.superRegion
      : "eu";

    return {
      id: c.id,
      slug: c.slug,
      type: c.type as CompetitionType,
      title: c.title,
      description: c.description,
      gametype: c.gametype,
      superRegion,
      superRegionLabel: SUPER_REGION_LABELS[superRegion],
      regions: c.regions,
      mappoolSlugs: sortMapSlugs(c.mappoolSlugs),
      startsAt: toIso(c.startsAt) ?? "",
      endsAt: toIso(c.endsAt),
      status: c.status as CompetitionStatus,
      startedAt: toIso(c.startedAt),
      completedAt: toIso(c.completedAt),
      winner: resolveIdentity(c.winnerSteamId, playerNames, modCtx),
      runnerUp: resolveIdentity(c.runnerUpSteamId, playerNames, modCtx),
      thirdPlace: resolveIdentity(c.thirdPlaceSteamId, playerNames, modCtx),
      cup:
        c.type === "cup" && s
          ? {
              format: s.format as CupFormat,
              checkInOpensAt: toIso(s.checkInOpensAt) ?? "",
              checkInClosesAt: toIso(s.checkInClosesAt) ?? "",
              minPlayers: s.minPlayers,
              maxPlayers: s.maxPlayers,
              seedingMode: s.seedingMode as CupSeedingMode,
              allowAnyMapAutoPull: s.allowAnyMapAutoPull,
              hasThirdPlaceMatch: s.hasThirdPlaceMatch,
              grandFinalMode: s.grandFinalMode as CupGrandFinalMode,
              ceremonialDmEnabled: s.ceremonialDmEnabled,
              ceremonialDmDeterminesSeeding: s.ceremonialDmDeterminesSeeding,
              ceremonialDmMap: s.ceremonialDmMap,
              ceremonialDmTimeLimitMin: s.ceremonialDmTimeLimitMin,
              ceremonialDmMinPlayersGt: s.ceremonialDmMinPlayersGt,
              vetoMode: s.vetoMode as CupVetoMode,
              vetoVenue: s.vetoVenue as CupVetoVenue,
              bestOfRules: s.bestOfRulesJson,
              autoProvisionServers: s.autoProvisionServers,
              bracketGeneratedAt: toIso(s.bracketGeneratedAt),
              mainCount: cnt.mainCount,
              registeredCount: cnt.registeredCount,
              checkedInCount: cnt.checkedInCount,
              waitlistCount: cnt.waitlistCount,
            }
          : null,
    };
  });

  return { total, page, limit, items };
}

export function computeWaitlistPositions<
  T extends { id: number; status: string; wasWaitlisted: boolean; registeredAt: Date | string },
>(rows: readonly T[]): Map<number, number> {
  const positions = new Map<number, number>();
  const waitlisted = rows
    .filter(
      (r) =>
        r.status === "waitlisted" ||
        (r.status === "checked_in" && r.wasWaitlisted),
    )
    .sort((a, b) => {
      const ta = a.registeredAt instanceof Date ? a.registeredAt.getTime() : Date.parse(a.registeredAt);
      const tb = b.registeredAt instanceof Date ? b.registeredAt.getTime() : Date.parse(b.registeredAt);
      if (ta !== tb) return ta - tb;
      return a.id - b.id;
    });
  waitlisted.forEach((row, idx) => {
    positions.set(row.id, idx + 1);
  });
  return positions;
}

const SECTION_SORT_ORDER: Readonly<Record<string, number>> = {
  winners: 0,
  losers: 1,
  grand_final: 2,
  third_place: 3,
};

export async function getPublicCompetitionDetail(
  db: Database,
  rawSlug: string,
  env: WebEnv = getWebEnv(),
): Promise<PublicCompetitionDetail | null> {
  const parsedSlug = competitionSlugSchema.safeParse(rawSlug);
  if (!parsedSlug.success) {
    return null;
  }
  const slug = parsedSlug.data;

  const compRows = await db
    .select({
      id: competitions.id,
      slug: competitions.slug,
      type: competitions.type,
      title: competitions.title,
      description: competitions.description,
      gametype: competitions.gametype,
      superRegion: competitions.superRegion,
      regions: competitions.regions,
      mappoolSlugs: competitions.mappoolSlugs,
      startsAt: competitions.startsAt,
      endsAt: competitions.endsAt,
      status: competitions.status,
      winnerSteamId: competitions.winnerSteamId,
      runnerUpSteamId: competitions.runnerUpSteamId,
      thirdPlaceSteamId: competitions.thirdPlaceSteamId,
      startedAt: competitions.startedAt,
      completedAt: competitions.completedAt,
    })
    .from(competitions)
    .where(and(eq(competitions.slug, slug), ne(competitions.status, "draft")))
    .limit(1);

  const comp = compRows[0];
  if (!comp) {
    return null;
  }

  const [
    settingsRows,
    regRows,
    matchRows,
    gameRows,
    vetoRows,
    dmRows,
    dmResultRows,
    vodRows,
    mapRows,
    liveServers,
  ] = await Promise.all([
    db
      .select()
      .from(cupSettings)
      .where(eq(cupSettings.competitionId, comp.id))
      .limit(1),
    db
      .select({
        id: cupRegistrations.id,
        steamId: cupRegistrations.steamId,
        status: cupRegistrations.status,
        wasWaitlisted: cupRegistrations.wasWaitlisted,
        seed: cupRegistrations.seed,
        seedOrdinalSnapshot: cupRegistrations.seedOrdinalSnapshot,
        seedRatingSnapshot: cupRegistrations.seedRatingSnapshot,
        seedRegionSnapshot: cupRegistrations.seedRegionSnapshot,
        registeredAt: cupRegistrations.registeredAt,
        checkedInAt: cupRegistrations.checkedInAt,
      })
      .from(cupRegistrations)
      .where(
        and(
          eq(cupRegistrations.competitionId, comp.id),
          ne(cupRegistrations.status, "withdrawn"),
        ),
      )
      .orderBy(asc(cupRegistrations.registeredAt), asc(cupRegistrations.id)),
    db
      .select({
        id: cupMatches.id,
        matchKey: cupMatches.matchKey,
        bracketSection: cupMatches.bracketSection,
        roundNumber: cupMatches.roundNumber,
        matchOrder: cupMatches.matchOrder,
        stageLabel: cupMatches.stageLabel,
        bestOf: cupMatches.bestOf,
        player1MapAdvantage: cupMatches.player1MapAdvantage,
        status: cupMatches.status,
        player1SteamId: cupMatches.player1SteamId,
        player1Seed: cupMatches.player1Seed,
        player1Wins: cupMatches.player1Wins,
        player2SteamId: cupMatches.player2SteamId,
        player2Seed: cupMatches.player2Seed,
        player2Wins: cupMatches.player2Wins,
        winnerSteamId: cupMatches.winnerSteamId,
        loserSteamId: cupMatches.loserSteamId,
        isWalkover: cupMatches.isWalkover,
        manualOverride: cupMatches.manualOverride,
        nextWinnerMatchId: cupMatches.nextWinnerMatchId,
        nextWinnerSlot: cupMatches.nextWinnerSlot,
        nextLoserMatchId: cupMatches.nextLoserMatchId,
        nextLoserSlot: cupMatches.nextLoserSlot,
        serverId: cupMatches.serverId,
        externalVodUrl: cupMatches.externalVodUrl,
        readyAt: cupMatches.readyAt,
        startedAt: cupMatches.startedAt,
        completedAt: cupMatches.completedAt,
      })
      .from(cupMatches)
      .where(eq(cupMatches.competitionId, comp.id)),
    db
      .select({
        id: cupMatchGames.id,
        cupMatchId: cupMatchGames.cupMatchId,
        gameNumber: cupMatchGames.gameNumber,
        matchId: cupMatchGames.matchId,
        mapName: cupMatchGames.mapName,
        player1Score: cupMatchGames.player1Score,
        player2Score: cupMatchGames.player2Score,
        winnerSteamId: cupMatchGames.winnerSteamId,
        forfeit: cupMatchGames.forfeit,
        source: cupMatchGames.source,
        playedAt: cupMatchGames.playedAt,
      })
      .from(cupMatchGames)
      .where(eq(cupMatchGames.competitionId, comp.id))
      .orderBy(desc(cupMatchGames.playedAt), asc(cupMatchGames.gameNumber)),
    db
      .select({
        cupMatchId: cupMatchVetoes.cupMatchId,
        mode: cupMatchVetoes.mode,
        venue: cupMatchVetoes.venue,
        status: cupMatchVetoes.status,
        poolMaps: cupMatchVetoes.poolMaps,
        maxMaps: cupMatchVetoes.maxMaps,
        coinTossWinnerSteamId: cupMatchVetoes.coinTossWinnerSteamId,
        firstActorSteamId: cupMatchVetoes.firstActorSteamId,
        secondActorSteamId: cupMatchVetoes.secondActorSteamId,
        currentStepIndex: cupMatchVetoes.currentStepIndex,
        stepsJson: cupMatchVetoes.stepsJson,
        pickedMaps: cupMatchVetoes.pickedMaps,
        bannedMaps: cupMatchVetoes.bannedMaps,
        startedAt: cupMatchVetoes.startedAt,
        completedAt: cupMatchVetoes.completedAt,
      })
      .from(cupMatchVetoes)
      .where(eq(cupMatchVetoes.competitionId, comp.id)),
    db
      .select({
        status: cupCeremonialDm.status,
        mapName: cupCeremonialDm.mapName,
        timeLimitMin: cupCeremonialDm.timeLimitMin,
        serverId: cupCeremonialDm.serverId,
        matchId: cupCeremonialDm.matchId,
        startedAt: cupCeremonialDm.startedAt,
        completedAt: cupCeremonialDm.completedAt,
      })
      .from(cupCeremonialDm)
      .where(eq(cupCeremonialDm.competitionId, comp.id))
      .limit(1),
    db
      .select({
        id: cupCeremonialDmResults.id,
        steamId: cupCeremonialDmResults.steamId,
        placement: cupCeremonialDmResults.placement,
        score: cupCeremonialDmResults.score,
        frags: cupCeremonialDmResults.frags,
        deaths: cupCeremonialDmResults.deaths,
        suicides: cupCeremonialDmResults.suicides,
        damageGiven: cupCeremonialDmResults.damageGiven,
        source: cupCeremonialDmResults.source,
      })
      .from(cupCeremonialDmResults)
      .where(eq(cupCeremonialDmResults.competitionId, comp.id))
      .orderBy(asc(cupCeremonialDmResults.placement), asc(cupCeremonialDmResults.id)),
    db
      .select({
        id: cupVods.id,
        cupMatchId: cupVods.cupMatchId,
        povMode: cupVods.povMode,
        povSteamId: cupVods.povSteamId,
        tier: cupVods.tier,
        codec: cupVods.codec,
        includeTitleCards: cupVods.includeTitleCards,
        status: cupVods.status,
        progressPct: cupVods.progressPct,
        stageText: cupVods.stageText,
        r2Key: cupVods.r2Key,
        fileSizeBytes: cupVods.fileSizeBytes,
        durationSec: cupVods.durationSec,
        chaptersJson: cupVods.chaptersJson,
        expiresAt: cupVods.expiresAt,
        createdAt: cupVods.createdAt,
        completedAt: cupVods.completedAt,
      })
      .from(cupVods)
      .where(eq(cupVods.competitionId, comp.id))
      .orderBy(desc(cupVods.createdAt), desc(cupVods.id)),
    comp.mappoolSlugs.length > 0
      ? db
          .select({
            slug: maps.slug,
            displayName: maps.displayName,
            thumbnailR2Key: maps.thumbnailR2Key,
          })
          .from(maps)
          .where(inArray(maps.slug, comp.mappoolSlugs))
      : Promise.resolve([]),
    getActiveServersWithSnapshots(db),
  ]);

  const dmRow = dmRows[0] ?? null;

  const linkedMatchIds = [
    ...new Set(
      [
        ...gameRows.map((g) => g.matchId),
        dmRow?.matchId ?? null,
      ].filter((id): id is number => typeof id === "number" && id > 0),
    ),
  ];

  const assignedServerIds = [
    ...new Set(
      [
        ...matchRows
          .filter(
            (m) =>
              (m.status === "ready" || m.status === "in_progress") &&
              typeof m.serverId === "number" &&
              m.serverId > 0,
          )
          .map((m) => m.serverId!),
        ...(dmRow &&
        (dmRow.status === "provisioned" || dmRow.status === "in_progress") &&
        typeof dmRow.serverId === "number" &&
        dmRow.serverId > 0
          ? [dmRow.serverId]
          : []),
      ],
    ),
  ];

  const [linkedMatchRows, linkedParticipantRows, assignedServerRows] =
    await Promise.all([
      linkedMatchIds.length > 0
        ? db
            .select({
              id: matches.id,
              matchUuid: matches.matchUuid,
              gametype: matches.gametype,
              mapName: matches.mapName,
              startedAt: matches.startedAt,
              isHidden: matches.isHidden,
              demoFilename: matches.demoFilename,
              demoR2Key: matches.demoR2Key,
              demoSizeBytes: matches.demoSizeBytes,
            })
            .from(matches)
            .where(inArray(matches.id, linkedMatchIds))
        : Promise.resolve([]),
      linkedMatchIds.length > 0
        ? db
            .select({
              matchId: matchParticipants.matchId,
              steamId: matchParticipants.steamId,
              nameRaw: matchParticipants.nameRaw,
              nameClean: matchParticipants.nameClean,
            })
            .from(matchParticipants)
            .where(inArray(matchParticipants.matchId, linkedMatchIds))
        : Promise.resolve([]),
      assignedServerIds.length > 0
        ? db
            .select({
              id: servers.id,
              slug: servers.slug,
              name: servers.name,
              host: servers.host,
              udpPort: servers.udpPort,
              region: servers.region,
            })
            .from(servers)
            .where(inArray(servers.id, assignedServerIds))
        : Promise.resolve([]),
    ]);

  const allSteamIds = [
    ...[comp.winnerSteamId, comp.runnerUpSteamId, comp.thirdPlaceSteamId],
    ...regRows.map((r) => r.steamId),
    ...matchRows.flatMap((m) => [m.player1SteamId, m.player2SteamId, m.winnerSteamId]),
    ...gameRows.map((g) => g.winnerSteamId),
    ...dmResultRows.map((r) => r.steamId),
    ...vetoRows.flatMap((v) => [
      v.coinTossWinnerSteamId,
      v.firstActorSteamId,
      v.secondActorSteamId,
    ]),
    ...linkedParticipantRows.map((p) => p.steamId),
  ].filter((id): id is string => typeof id === "string" && id.length > 0);

  const [playerNames, modCtx] = await Promise.all([
    fetchPlayerNamesMap(db, allSteamIds),
    loadPublicModerationContext(db, allSteamIds),
  ]);

  const mapMetaBySlug = new Map<string, { displayName: string; thumbnailR2Key: string | null }>();
  for (const m of mapRows) {
    mapMetaBySlug.set(normalizeMapSlug(m.slug), {
      displayName: m.displayName || m.slug,
      thumbnailR2Key: m.thumbnailR2Key,
    });
  }

  const sortedMappoolSlugs = sortMapSlugs(comp.mappoolSlugs);
  const mappool: PublicCompetitionMapItem[] = sortedMappoolSlugs.map((slug) => {
    const meta = mapMetaBySlug.get(slug);
    return {
      slug,
      displayName: meta?.displayName ?? slug,
      imageUrl: resolveMapImageUrl(slug, meta?.thumbnailR2Key ?? null, env),
    };
  });

  const serverById = new Map<number, PublicCupServerConnectInfo>();
  for (const s of assignedServerRows) {
    const connectAddress = `${s.host}:${s.udpPort}`;
    serverById.set(s.id, {
      id: s.id,
      slug: s.slug,
      name: s.name,
      region: s.region,
      connectAddress,
      steamUrl: buildSteamConnectUrl(connectAddress),
    });
  }

  const compRegionSet = new Set(comp.regions);
  const publicServers: PublicCompetitionServerItem[] = liveServers
    .filter((s) => s.snapshot?.isOnline === true && compRegionSet.has(s.region))
    .map((s) => ({
      id: s.id,
      slug: s.slug,
      name: s.name,
      hostnameRaw: s.snapshot?.hostnameRaw ?? null,
      region: s.region,
      connectAddress: s.connectAddress,
      steamUrl: buildSteamConnectUrl(s.connectAddress),
      mapName: s.snapshot?.mapName ?? null,
      mapImageUrl: s.snapshot?.mapImageUrl ?? null,
      playerCount: s.snapshot?.playerCount ?? 0,
      maxPlayers: s.snapshot?.maxPlayers ?? 0,
      polledAt: toIso(s.snapshot?.polledAt) ?? "",
    }));

  const linkedMatchById = new Map(linkedMatchRows.map((m) => [m.id, m]));
  const participantsByLinkedMatch = new Map<number, DemoPrivacyParticipant[]>();
  for (const p of linkedParticipantRows) {
    const resolved = modCtx.resolveName(p.steamId, p.nameRaw, p.nameClean);
    const list = participantsByLinkedMatch.get(p.matchId) ?? [];
    list.push({
      nameClean: resolved.nameClean,
      isObscured: modCtx.isNameObscured(p.steamId),
      isSlurRedacted: resolved.isSlurRedacted,
      profileHidden: modCtx.isProfileHidden(p.steamId),
    });
    participantsByLinkedMatch.set(p.matchId, list);
  }

  const cupMatchRawById = new Map(matchRows.map((m) => [m.id, m]));

  const gamesByCupMatchId = new Map<number, PublicCupMatchGameItem[]>();
  const matchHistory: PublicCupMatchGameItem[] = [];

  for (const g of gameRows) {
    const parent = cupMatchRawById.get(g.cupMatchId);
    const linked = g.matchId !== null ? linkedMatchById.get(g.matchId) : null;
    const isLinkedVisible = Boolean(linked && !linked.isHidden);

    let demoFilename: string | null = null;
    let demoUrl: string | null = null;
    let demoSizeBytes: number | null = null;
    if (linked && isLinkedVisible) {
      const privacyParticipants = participantsByLinkedMatch.get(linked.id) ?? [];
      const demo = resolvePublicDemoMetadata({
        matchId: linked.id,
        matchUuid: linked.matchUuid,
        startedAt: linked.startedAt,
        gametype: linked.gametype,
        mapName: linked.mapName,
        rawDemoFilename: linked.demoFilename,
        rawDemoR2Key: linked.demoR2Key,
        participants: privacyParticipants,
        isTextSlur: (text) => modCtx.isTextSlur(text),
        env,
      });
      demoFilename = demo.demoFilename;
      demoUrl = demo.demoUrl;
      demoSizeBytes = demo.isDownloadSuppressed ? null : linked.demoSizeBytes;
    }

    const mapSlug = g.mapName ? normalizeMapSlug(g.mapName) : null;
    const mapMeta = mapSlug ? mapMetaBySlug.get(mapSlug) : undefined;
    const item: PublicCupMatchGameItem = {
      id: g.id,
      cupMatchId: g.cupMatchId,
      cupMatchKey: parent?.matchKey ?? "",
      stageLabel: parent?.stageLabel ?? "",
      gameNumber: g.gameNumber,
      matchId: isLinkedVisible ? g.matchId : null,
      mapName: mapSlug,
      mapImageUrl: mapSlug
        ? resolveMapImageUrl(mapSlug, mapMeta?.thumbnailR2Key ?? null, env)
        : null,
      player1: resolveIdentity(parent?.player1SteamId, playerNames, modCtx),
      player2: resolveIdentity(parent?.player2SteamId, playerNames, modCtx),
      player1Score: g.player1Score,
      player2Score: g.player2Score,
      winner: resolveIdentity(g.winnerSteamId, playerNames, modCtx),
      forfeit: g.forfeit,
      source: g.source as CupMatchGameSource,
      demoFilename,
      demoUrl,
      demoSizeBytes,
      playedAt: toIso(g.playedAt) ?? "",
    };

    matchHistory.push(item);
    const list = gamesByCupMatchId.get(g.cupMatchId) ?? [];
    list.push(item);
    gamesByCupMatchId.set(g.cupMatchId, list);
  }

  for (const list of gamesByCupMatchId.values()) {
    list.sort((a, b) => a.gameNumber - b.gameNumber);
  }

  const nowMs = Date.now();
  const vodsByCupMatchId = new Map<number, PublicCupVodItem[]>();
  let hasActiveVodRender = false;
  for (const v of vodRows) {
    if (v.status === "queued" || v.status === "rendering") {
      hasActiveVodRender = true;
    }
    const isExpired = v.expiresAt !== null && v.expiresAt.getTime() <= nowMs;
    const effectiveStatus: CupVodStatus =
      v.status === "ready" && isExpired ? "expired" : (v.status as CupVodStatus);
    const downloadUrl =
      effectiveStatus === "ready" ? buildR2PublicUrl(v.r2Key, env) : null;
    const chapters = Array.isArray(v.chaptersJson) ? v.chaptersJson : [];

    const item: PublicCupVodItem = {
      id: v.id,
      cupMatchId: v.cupMatchId,
      povMode: v.povMode as CupVodPovMode,
      povSteamId: v.povSteamId,
      tier: v.tier as CupVodTier,
      codec: v.codec as CupVodCodec,
      includeTitleCards: v.includeTitleCards,
      status: effectiveStatus,
      progressPct: v.progressPct,
      stageText: v.stageText,
      downloadUrl,
      fileSizeBytes: v.fileSizeBytes,
      durationSec: v.durationSec,
      chapters,
      chaptersText: formatChaptersText(chapters),
      expiresAt: toIso(v.expiresAt),
      createdAt: toIso(v.createdAt) ?? "",
      completedAt: toIso(v.completedAt),
    };
    const list = vodsByCupMatchId.get(v.cupMatchId) ?? [];
    list.push(item);
    vodsByCupMatchId.set(v.cupMatchId, list);
  }

  const sortedMatches = [...matchRows].sort((a, b) => {
    const secDiff =
      (SECTION_SORT_ORDER[a.bracketSection] ?? 9) -
      (SECTION_SORT_ORDER[b.bracketSection] ?? 9);
    if (secDiff !== 0) return secDiff;
    if (a.roundNumber !== b.roundNumber) return a.roundNumber - b.roundNumber;
    return a.matchOrder - b.matchOrder;
  });

  const vetoByCupMatchId = new Map<number, PublicCupMatchVetoSummary>();
  for (const v of vetoRows) {
    const rawSteps: CupVetoStepRecord[] = Array.isArray(v.stepsJson) ? v.stepsJson : [];
    vetoByCupMatchId.set(v.cupMatchId, {
      mode: v.mode as Exclude<CupVetoMode, "none">,
      venue: v.venue,
      status: v.status as CupVetoStatus,
      poolMaps: v.poolMaps,
      maxMaps: v.maxMaps,
      coinTossWinner: resolveIdentity(v.coinTossWinnerSteamId, playerNames, modCtx),
      firstActor: resolveIdentity(v.firstActorSteamId, playerNames, modCtx),
      secondActor: resolveIdentity(v.secondActorSteamId, playerNames, modCtx),
      currentStepIndex: v.currentStepIndex,
      steps: rawSteps.map((st) => ({
        stepIndex: st.stepIndex,
        action: st.action,
        actor: st.actor,
        actorPlayer: resolveIdentity(st.actorSteamId, playerNames, modCtx),
        mapSlug: st.mapSlug,
        at: st.at ?? null,
      })),
      pickedMaps: v.pickedMaps,
      bannedMaps: v.bannedMaps,
      startedAt: toIso(v.startedAt),
      completedAt: toIso(v.completedAt),
    });
  }

  let publicCeremonialDm: PublicCeremonialDmDetail | null = null;
  if (dmRow) {
    const dmLinked = dmRow.matchId !== null ? linkedMatchById.get(dmRow.matchId) : null;
    const isDmLinkedVisible = Boolean(dmLinked && !dmLinked.isHidden);
    let dmDemoFilename: string | null = null;
    let dmDemoUrl: string | null = null;
    let dmDemoSizeBytes: number | null = null;
    if (dmLinked && isDmLinkedVisible) {
      const privacyParticipants = participantsByLinkedMatch.get(dmLinked.id) ?? [];
      const demo = resolvePublicDemoMetadata({
        matchId: dmLinked.id,
        matchUuid: dmLinked.matchUuid,
        startedAt: dmLinked.startedAt,
        gametype: dmLinked.gametype,
        mapName: dmLinked.mapName,
        rawDemoFilename: dmLinked.demoFilename,
        rawDemoR2Key: dmLinked.demoR2Key,
        participants: privacyParticipants,
        isTextSlur: (text) => modCtx.isTextSlur(text),
        env,
      });
      dmDemoFilename = demo.demoFilename;
      dmDemoUrl = demo.demoUrl;
      dmDemoSizeBytes = demo.isDownloadSuppressed ? null : dmLinked.demoSizeBytes;
    }

    publicCeremonialDm = {
      status: dmRow.status as CupCeremonialDmStatus,
      mapName: dmRow.mapName,
      timeLimitMin: dmRow.timeLimitMin,
      matchId: isDmLinkedVisible ? dmRow.matchId : null,
      demoFilename: dmDemoFilename,
      demoUrl: dmDemoUrl,
      demoSizeBytes: dmDemoSizeBytes,
      server:
        (dmRow.status === "provisioned" || dmRow.status === "in_progress") &&
        dmRow.serverId !== null
          ? (serverById.get(dmRow.serverId) ?? null)
          : null,
      startedAt: toIso(dmRow.startedAt),
      completedAt: toIso(dmRow.completedAt),
      results: dmResultRows.map((r) => ({
        id: r.id,
        player: resolveIdentity(r.steamId, playerNames, modCtx)!,
        placement: r.placement,
        score: r.score,
        frags: r.frags,
        deaths: r.deaths,
        suicides: r.suicides,
        damageGiven: r.damageGiven,
        source: r.source as CupMatchGameSource,
      })),
    };
  }

  const publicMatches: PublicCupMatchItem[] = sortedMatches.map((m) => ({
    id: m.id,
    matchKey: m.matchKey,
    bracketSection: m.bracketSection as CupMatchBracketSection,
    roundNumber: m.roundNumber,
    matchOrder: m.matchOrder,
    stageLabel: m.stageLabel,
    bestOf: m.bestOf,
    player1MapAdvantage: (m.player1MapAdvantage === 1 ? 1 : 0) as 0 | 1,
    status: m.status as CupMatchStatus,
    player1: resolveIdentity(m.player1SteamId, playerNames, modCtx),
    player1Seed: m.player1Seed,
    player1Wins: m.player1Wins,
    player2: resolveIdentity(m.player2SteamId, playerNames, modCtx),
    player2Seed: m.player2Seed,
    player2Wins: m.player2Wins,
    winnerSteamId: m.winnerSteamId,
    loserSteamId: m.loserSteamId,
    isWalkover: m.isWalkover,
    manualOverride: m.manualOverride,
    nextWinnerMatchId: m.nextWinnerMatchId,
    nextWinnerSlot: m.nextWinnerSlot,
    nextLoserMatchId: m.nextLoserMatchId,
    nextLoserSlot: m.nextLoserSlot,
    externalVodUrl: getSafeExternalVodHref(m.externalVodUrl),
    readyAt: toIso(m.readyAt),
    startedAt: toIso(m.startedAt),
    completedAt: toIso(m.completedAt),
    server:
      (m.status === "ready" || m.status === "in_progress") && m.serverId !== null
        ? (serverById.get(m.serverId) ?? null)
        : null,
    veto: vetoByCupMatchId.get(m.id) ?? null,
    games: gamesByCupMatchId.get(m.id) ?? [],
    vods: vodsByCupMatchId.get(m.id) ?? [],
  }));

  const activeRegRows = regRows.filter((r) => r.status !== "withdrawn");
  const waitlistPositions = computeWaitlistPositions(activeRegRows);
  const publicRegistrations: PublicCupRegistrationItem[] = activeRegRows.map((r) => ({
    id: r.id,
    player: resolveIdentity(r.steamId, playerNames, modCtx)!,
    status: r.status as CupRegistrationStatus,
    wasWaitlisted: r.wasWaitlisted,
    waitlistPosition: waitlistPositions.get(r.id) ?? null,
    seed: r.seed,
    seedOrdinalSnapshot: r.seedOrdinalSnapshot,
    seedRatingSnapshot: r.seedRatingSnapshot,
    seedRegionSnapshot: r.seedRegionSnapshot,
    registeredAt: toIso(r.registeredAt) ?? "",
    checkedInAt: toIso(r.checkedInAt),
  }));

  const s = settingsRows[0] ?? null;
  let mainCount = 0;
  let registeredCount = 0;
  let checkedInCount = 0;
  let waitlistCount = 0;
  for (const r of activeRegRows) {
    if (r.status === "registered") {
      registeredCount++;
      if (!r.wasWaitlisted) mainCount++;
    } else if (r.status === "checked_in") {
      checkedInCount++;
      if (!r.wasWaitlisted) mainCount++;
      else waitlistCount++;
    } else if (r.status === "waitlisted") {
      waitlistCount++;
    }
  }

  const superRegion = isValidCompetitionSuperRegion(comp.superRegion)
    ? comp.superRegion
    : "eu";

  return {
    competition: {
      id: comp.id,
      slug: comp.slug,
      type: comp.type as CompetitionType,
      title: comp.title,
      description: comp.description,
      gametype: comp.gametype,
      superRegion,
      superRegionLabel: SUPER_REGION_LABELS[superRegion],
      regions: comp.regions,
      mappoolSlugs: sortedMappoolSlugs,
      startsAt: toIso(comp.startsAt) ?? "",
      endsAt: toIso(comp.endsAt),
      status: comp.status as CompetitionStatus,
      startedAt: toIso(comp.startedAt),
      completedAt: toIso(comp.completedAt),
      winner: resolveIdentity(comp.winnerSteamId, playerNames, modCtx),
      runnerUp: resolveIdentity(comp.runnerUpSteamId, playerNames, modCtx),
      thirdPlace: resolveIdentity(comp.thirdPlaceSteamId, playerNames, modCtx),
      cup:
        comp.type === "cup" && s
          ? {
              format: s.format as CupFormat,
              checkInOpensAt: toIso(s.checkInOpensAt) ?? "",
              checkInClosesAt: toIso(s.checkInClosesAt) ?? "",
              minPlayers: s.minPlayers,
              maxPlayers: s.maxPlayers,
              seedingMode: s.seedingMode as CupSeedingMode,
              allowAnyMapAutoPull: s.allowAnyMapAutoPull,
              hasThirdPlaceMatch: s.hasThirdPlaceMatch,
              grandFinalMode: s.grandFinalMode as CupGrandFinalMode,
              ceremonialDmEnabled: s.ceremonialDmEnabled,
              ceremonialDmDeterminesSeeding: s.ceremonialDmDeterminesSeeding,
              ceremonialDmMap: s.ceremonialDmMap,
              ceremonialDmTimeLimitMin: s.ceremonialDmTimeLimitMin,
              ceremonialDmMinPlayersGt: s.ceremonialDmMinPlayersGt,
              vetoMode: s.vetoMode as CupVetoMode,
              vetoVenue: s.vetoVenue as CupVetoVenue,
              bestOfRules: s.bestOfRulesJson,
              autoProvisionServers: s.autoProvisionServers,
              bracketGeneratedAt: toIso(s.bracketGeneratedAt),
              mainCount,
              registeredCount,
              checkedInCount,
              waitlistCount,
            }
          : null,
    },
    ceremonialDm: publicCeremonialDm,
    registrations: publicRegistrations,
    matches: publicMatches,
    matchHistory,
    mappool,
    servers: publicServers,
    hasActiveVodRender,
  };
}
