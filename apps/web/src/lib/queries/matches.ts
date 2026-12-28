import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  ilike,
  inArray,
  isNull,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  maps,
  matches,
  matchParticipants,
  playerAliases,
  playerProfiles,
  players,
  ratingHistory,
  servers,
  type Database,
} from "@warfork-ranked/db";
import {
  ALL_MAPS_SCOPE,
  isEnabledRegion,
  normalizeMapSlug,
  normalizeSteamAvatarHash,
  resolveEffectiveCountryCode,
  type PlayerItems,
  type PlayerWeapons,
} from "@warfork-ranked/shared";
import {
  resolvePublicDemoMetadata,
  type DemoPrivacyParticipant,
} from "../demoPrivacy.js";
import {
  escapeLikePattern,
  MIN_SEARCH_QUERY_LENGTH,
  sanitizeSearchQuery,
} from "../format.js";
import { TtlCache } from "../ttlCache.js";
import {
  getMatchAchievements,
  type MatchAchievementItem,
} from "./achievements.js";
import {
  loadPublicModerationContext,
  notHiddenProfileSql,
} from "./moderation.js";
import { getMatchXpEvents, type MatchParticipantXpGain } from "./xp.js";

export interface MatchParticipantSummary {
  id: number;
  steamId: string | null;
  teamIndex: number;
  nameClean: string;
  nameRaw: string;
  isBot: boolean;
  profileHidden: boolean;
  score: number;
  frags: number;
  deaths: number;
  suicides: number;
  ratingDelta: {
    region: string;
    displayBefore: number;
    displayAfter: number;
    displayDelta: number;
    muBefore: number;
    sigmaBefore: number;
    muAfter: number;
    sigmaAfter: number;
  } | null;
}

export interface MatchListItem {
  id: number;
  matchUuid: string;
  region: string;
  gametype: string;
  gametypeVariant: string;
  mapName: string;
  startedAt: Date;
  endedAt: Date;
  durationSeconds: number;
  overtimeSeconds: number;
  forfeit: boolean;
  winnerTeam: number | null;
  isRanked: boolean;
  unrankedReason: string | null;
  demoFilename: string | null;
  demoR2Key: string | null;
  demoUrl: string | null;
  demoSizeBytes: number | null;
  server: {
    id: number;
    slug: string;
    name: string;
    region: string;
  };
  participants: MatchParticipantSummary[];
}

export interface MatchListQueryOptions {
  gametype?: string;
  region?: string;
  map?: string;
  player?: string;
  rankedOnly?: boolean;
  includeHidden?: boolean;
  limit?: number;
  offset?: number;
}

export interface MatchListResult {
  items: MatchListItem[];
  total: number;
  gametype: string;
  region: string;
  map: string;
  player: string;
  rankedOnly: boolean;
  limit: number;
  offset: number;
}

export interface MatchDetailParticipant extends MatchParticipantSummary {
  countryCode: string | null;
  steamAvatarHash: string | null;
  damageGiven: number;
  damageTaken: number;
  healthTaken: number;
  armorTaken: number;
  items: Partial<PlayerItems>;
  weapons: PlayerWeapons;
  mapRatingDelta: MatchParticipantSummary["ratingDelta"];
  xpGain: MatchParticipantXpGain | null;
}

export interface MatchDetail {
  id: number;
  matchUuid: string;
  region: string;
  gametype: string;
  gametypeVariant: string;
  mapName: string;
  mapDisplayName: string | null;
  startedAt: Date;
  endedAt: Date;
  durationSeconds: number;
  overtimeSeconds: number;
  forfeit: boolean;
  winnerTeam: number | null;
  isRanked: boolean;
  unrankedReason: string | null;
  demoFilename: string | null;
  demoR2Key: string | null;
  demoUrl: string | null;
  demoSizeBytes: number | null;
  server: {
    id: number;
    slug: string;
    name: string;
    host: string;
    udpPort: number;
    region: string;
  };
  participants: MatchDetailParticipant[];
  achievementsUnlocked: MatchAchievementItem[];
}

export interface AvailableMapOption {
  slug: string;
  displayName: string;
}

export const MAX_PLAYER_SEARCH_CANDIDATES = 500;
const AVAILABLE_MATCH_MAPS_CACHE_TTL_MS = 30_000;
const availableMatchMapsCache = new TtlCache<AvailableMapOption[]>({
  ttlMs: AVAILABLE_MATCH_MAPS_CACHE_TTL_MS,
  maxEntries: 8,
});

export function clearAvailableMatchMapsCache(): void {
  availableMatchMapsCache.clear();
}

export function notBotMatchCondition(): SQL {
  return sql`(${matches.unrankedReason} IS DISTINCT FROM 'bot_present' AND NOT EXISTS (SELECT 1 FROM match_participants bot_mp WHERE bot_mp.match_id = ${matches.id} AND bot_mp.is_bot = true))`;
}

export async function getMatches(
  db: Database,
  options: MatchListQueryOptions = {},
): Promise<MatchListResult> {
  const gametype = options.gametype?.trim().toLowerCase() || "duel";
  const regionFilter = options.region?.trim().toLowerCase() ?? "";
  if (regionFilter.length > 0 && !isEnabledRegion(regionFilter)) {
    throw new Error(`Invalid region "${options.region}"`);
  }
  const mapFilter = sanitizeSearchQuery(options.map).toLowerCase();
  const playerFilter = sanitizeSearchQuery(options.player);
  const rankedOnly = options.rankedOnly ?? false;
  const includeHidden = options.includeHidden ?? false;
  const limit = Math.min(100, Math.max(1, options.limit ?? 25));
  const offset = Math.min(10_000, Math.max(0, options.offset ?? 0));

  const conditions = [eq(matches.gametype, gametype), notBotMatchCondition()];
  if (!includeHidden) {
    conditions.push(eq(matches.isHidden, false));
  }

  if (regionFilter.length > 0) {
    conditions.push(eq(matches.region, regionFilter));
  }

  if (mapFilter.length > 0) {
    conditions.push(eq(matches.mapName, mapFilter));
  }

  if (rankedOnly) {
    conditions.push(eq(matches.isRanked, true));
  }

  if (playerFilter.length > 0) {
    if (playerFilter.length < MIN_SEARCH_QUERY_LENGTH) {
      return {
        items: [],
        total: 0,
        gametype,
        region: regionFilter,
        map: mapFilter,
        player: playerFilter,
        rankedOnly,
        limit,
        offset,
      };
    }

    const searchModCtx = await loadPublicModerationContext(db, []);
    if (searchModCtx.isTextSlur(playerFilter)) {
      return {
        items: [],
        total: 0,
        gametype,
        region: regionFilter,
        map: mapFilter,
        player: playerFilter,
        rankedOnly,
        limit,
        offset,
      };
    }

    const pattern = `%${escapeLikePattern(playerFilter)}%`;
    // Pre-filter candidate preferred/latest/alias/match-time names against active slur rules
    // at read time so slur-redacted names can never be matched even via a non-slur substring.
    // Queries are backed by pg_trgm GIN indexes and strictly capped so bound IN (...) lists
    // never approach PostgreSQL's 65,535 parameter limit.
    const [
      candidateProfiles,
      candidatePlayers,
      candidateAliases,
      candidatePartNames,
    ] = await Promise.all([
      db
        .select({
          steamId: playerProfiles.steamId,
          preferredNameRaw: playerProfiles.preferredNameRaw,
          preferredNameClean: playerProfiles.preferredNameClean,
        })
        .from(playerProfiles)
        .where(ilike(playerProfiles.preferredNameClean, pattern))
        .limit(MAX_PLAYER_SEARCH_CANDIDATES),
      db
        .select({
          steamId: players.steamId,
          latestName: players.latestName,
          latestNameRaw: players.latestNameRaw,
        })
        .from(players)
        .where(ilike(players.latestName, pattern))
        .limit(MAX_PLAYER_SEARCH_CANDIDATES),
      db
        .select({
          steamId: playerAliases.steamId,
          name: playerAliases.name,
          nameRaw: playerAliases.nameRaw,
        })
        .from(playerAliases)
        .where(ilike(playerAliases.name, pattern))
        .limit(MAX_PLAYER_SEARCH_CANDIDATES),
      db
        .selectDistinct({
          nameRaw: matchParticipants.nameRaw,
          nameClean: matchParticipants.nameClean,
        })
        .from(matchParticipants)
        .where(ilike(matchParticipants.nameClean, pattern))
        .limit(MAX_PLAYER_SEARCH_CANDIDATES),
    ]);

    const validIdentitySteamIds = new Set<string>();
    for (const row of candidateProfiles) {
      if (
        row.preferredNameRaw &&
        row.preferredNameClean &&
        !searchModCtx.isTextSlur(row.preferredNameRaw) &&
        !searchModCtx.isTextSlur(row.preferredNameClean)
      ) {
        validIdentitySteamIds.add(row.steamId);
      }
    }
    for (const row of candidatePlayers) {
      if (
        !searchModCtx.isTextSlur(row.latestNameRaw) &&
        !searchModCtx.isTextSlur(row.latestName)
      ) {
        validIdentitySteamIds.add(row.steamId);
      }
    }
    for (const row of candidateAliases) {
      if (
        !searchModCtx.isTextSlur(row.nameRaw) &&
        !searchModCtx.isTextSlur(row.name)
      ) {
        validIdentitySteamIds.add(row.steamId);
      }
    }

    const validParticipantCleanNames = Array.from(
      new Set(
        candidatePartNames
          .filter(
            (row) =>
              !searchModCtx.isTextSlur(row.nameRaw) &&
              !searchModCtx.isTextSlur(row.nameClean),
          )
          .map((row) => row.nameClean),
      ),
    ).slice(0, MAX_PLAYER_SEARCH_CANDIDATES);
    const validSteamIdList = Array.from(validIdentitySteamIds).slice(
      0,
      MAX_PLAYER_SEARCH_CANDIDATES,
    );

    // Exclude hidden-profile banned players and obscured original names/aliases from public match search.
    const notObscuredSql = sql`NOT EXISTS (
      SELECT 1 FROM player_moderation pm
      WHERE pm.steam_id = ${matchParticipants.steamId}
        AND pm.obscure_name = true
    )`;
    const obscuredOverrideMatchSql = sql`EXISTS (
      SELECT 1 FROM player_moderation pm
      WHERE pm.steam_id = ${matchParticipants.steamId}
        AND pm.obscure_name = true
        AND COALESCE(NULLIF(btrim(pm.display_name_override), ''), '[Redacted]') ILIKE ${pattern}
    )`;

    const nonObscuredNamePreds: SQL[] = [];
    if (validSteamIdList.length > 0) {
      nonObscuredNamePreds.push(
        inArray(matchParticipants.steamId, validSteamIdList),
      );
    }
    if (validParticipantCleanNames.length > 0) {
      nonObscuredNamePreds.push(
        inArray(matchParticipants.nameClean, validParticipantCleanNames),
      );
    }

    const matchPreds: SQL[] = [
      ilike(matchParticipants.steamId, pattern),
      obscuredOverrideMatchSql,
    ];
    if (nonObscuredNamePreds.length > 0) {
      matchPreds.push(and(notObscuredSql, or(...nonObscuredNamePreds)) as SQL);
    }

    conditions.push(
      exists(
        db
          .select({ one: sql`1` })
          .from(matchParticipants)
          .where(
            and(
              eq(matchParticipants.matchId, matches.id),
              or(
                isNull(matchParticipants.steamId),
                notHiddenProfileSql(matchParticipants.steamId),
              ),
              or(...matchPreds),
            ),
          ),
      ),
    );
  }

  const whereClause = and(...conditions);

  const [countRows, matchRows] = await Promise.all([
    db.select({ total: count() }).from(matches).where(whereClause),
    db
      .select({
        id: matches.id,
        matchUuid: matches.matchUuid,
        region: matches.region,
        gametype: matches.gametype,
        gametypeVariant: matches.gametypeVariant,
        mapName: matches.mapName,
        startedAt: matches.startedAt,
        endedAt: matches.endedAt,
        durationSeconds: matches.durationSeconds,
        overtimeSeconds: matches.overtimeSeconds,
        forfeit: matches.forfeit,
        winnerTeam: matches.winnerTeam,
        isRanked: matches.isRanked,
        unrankedReason: matches.unrankedReason,
        demoFilename: matches.demoFilename,
        demoR2Key: matches.demoR2Key,
        demoSizeBytes: matches.demoSizeBytes,
        serverId: servers.id,
        serverSlug: servers.slug,
        serverName: servers.name,
        serverRegion: servers.region,
      })
      .from(matches)
      .innerJoin(servers, eq(matches.serverId, servers.id))
      .where(whereClause)
      .orderBy(desc(matches.endedAt), desc(matches.id))
      .limit(limit)
      .offset(offset),
  ]);

  const total = Number(countRows[0]?.total ?? 0);
  const matchIds = matchRows.map((row) => row.id);

  const [participantRows, historyRows] =
    matchIds.length > 0
      ? await Promise.all([
          db
            .select({
              id: matchParticipants.id,
              matchId: matchParticipants.matchId,
              steamId: matchParticipants.steamId,
              teamIndex: matchParticipants.teamIndex,
              nameClean: matchParticipants.nameClean,
              nameRaw: matchParticipants.nameRaw,
              isBot: matchParticipants.isBot,
              score: matchParticipants.score,
              frags: matchParticipants.frags,
              deaths: matchParticipants.deaths,
              suicides: matchParticipants.suicides,
            })
            .from(matchParticipants)
            .where(inArray(matchParticipants.matchId, matchIds))
            .orderBy(asc(matchParticipants.teamIndex), asc(matchParticipants.id)),
          db
            .select()
            .from(ratingHistory)
            .where(
              and(
                inArray(ratingHistory.matchId, matchIds),
                eq(ratingHistory.mapName, ALL_MAPS_SCOPE),
              ),
            ),
        ])
      : [[], []];

  const historyByMatchAndSteam = new Map<
    string,
    MatchParticipantSummary["ratingDelta"]
  >();
  for (const h of historyRows) {
    historyByMatchAndSteam.set(`${h.matchId}:${h.steamId}`, {
      region: h.region,
      displayBefore: h.displayBefore,
      displayAfter: h.displayAfter,
      displayDelta: h.displayDelta,
      muBefore: h.muBefore,
      sigmaBefore: h.sigmaBefore,
      muAfter: h.muAfter,
      sigmaAfter: h.sigmaAfter,
    });
  }

  const modCtx = await loadPublicModerationContext(
    db,
    participantRows.map((p) => p.steamId),
  );

  // If the search term itself triggers an active slur rule, return no matches so
  // users cannot discover auto-redacted slurs via /matches?player=<slur>.
  if (playerFilter.length > 0 && modCtx.isTextSlur(playerFilter)) {
    return {
      items: [],
      total: 0,
      gametype,
      region: regionFilter,
      map: mapFilter,
      player: playerFilter,
      rankedOnly,
      limit,
      offset,
    };
  }

  const participantsByMatch = new Map<number, MatchParticipantSummary[]>();
  const privacyParticipantsByMatch = new Map<
    number,
    DemoPrivacyParticipant[]
  >();
  for (const p of participantRows) {
    const resolved = modCtx.resolveName(p.steamId, p.nameRaw, p.nameClean);
    const profileHidden = modCtx.isProfileHidden(p.steamId);
    const list = participantsByMatch.get(p.matchId) ?? [];
    list.push({
      id: p.id,
      steamId: profileHidden ? null : p.steamId,
      teamIndex: p.teamIndex,
      nameClean: resolved.nameClean,
      nameRaw: resolved.nameRaw,
      isBot: p.isBot,
      profileHidden,
      score: p.score,
      frags: p.frags,
      deaths: p.deaths,
      suicides: p.suicides,
      ratingDelta:
        p.steamId !== null
          ? (historyByMatchAndSteam.get(`${p.matchId}:${p.steamId}`) ?? null)
          : null,
    });
    participantsByMatch.set(p.matchId, list);

    const pList = privacyParticipantsByMatch.get(p.matchId) ?? [];
    pList.push({
      nameClean: resolved.nameClean,
      isObscured: resolved.isObscured,
      isSlurRedacted: resolved.isSlurRedacted,
      profileHidden,
    });
    privacyParticipantsByMatch.set(p.matchId, pList);
  }

  const items: MatchListItem[] = matchRows.map((row) => {
    const normalizedMap = normalizeMapSlug(row.mapName);
    const demoMeta = resolvePublicDemoMetadata({
      matchId: row.id,
      matchUuid: row.matchUuid,
      startedAt: row.startedAt,
      gametype: row.gametype,
      mapName: normalizedMap,
      rawDemoFilename: row.demoFilename,
      rawDemoR2Key: row.demoR2Key,
      participants: privacyParticipantsByMatch.get(row.id) ?? [],
      isTextSlur: (t) => modCtx.isTextSlur(t),
    });

    return {
      id: row.id,
      matchUuid: row.matchUuid,
      region: row.region,
      gametype: row.gametype,
      gametypeVariant: row.gametypeVariant,
      mapName: normalizedMap,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      durationSeconds: row.durationSeconds,
      overtimeSeconds: row.overtimeSeconds,
      forfeit: row.forfeit,
      winnerTeam: row.winnerTeam,
      isRanked: row.isRanked,
      unrankedReason: row.unrankedReason,
      demoFilename: demoMeta.demoFilename,
      demoR2Key: demoMeta.isSanitized ? null : row.demoR2Key,
      demoUrl: demoMeta.demoUrl,
      demoSizeBytes: row.demoSizeBytes,
      server: {
        id: row.serverId,
        slug: row.serverSlug,
        name: row.serverName,
        region: row.serverRegion,
      },
      participants: participantsByMatch.get(row.id) ?? [],
    };
  });

  return {
    items,
    total,
    gametype,
    region: regionFilter,
    map: mapFilter,
    player: playerFilter,
    rankedOnly,
    limit,
    offset,
  };
}

export async function getAvailableMatchMaps(
  db: Database,
): Promise<AvailableMapOption[]> {
  const cached = availableMatchMapsCache.get("duel");
  if (cached) {
    return cached;
  }

  const [seededMaps, playedMaps] = await Promise.all([
    db
      .select({ slug: maps.slug, displayName: maps.displayName })
      .from(maps)
      .where(and(eq(maps.isActive, true), sql`'duel' = ANY(${maps.gametypes})`))
      .orderBy(asc(maps.slug)),
    db
      .selectDistinct({ mapName: matches.mapName })
      .from(matches)
      .where(
        and(
          eq(matches.gametype, "duel"),
          eq(matches.isHidden, false),
          notBotMatchCondition(),
        ),
      )
      .orderBy(asc(matches.mapName)),
  ]);

  const bySlug = new Map<string, AvailableMapOption>();
  for (const m of seededMaps) {
    const slug = normalizeMapSlug(m.slug);
    bySlug.set(slug, {
      slug,
      displayName: normalizeMapSlug(m.displayName) || slug,
    });
  }
  for (const p of playedMaps) {
    const slug = normalizeMapSlug(p.mapName);
    if (!bySlug.has(slug)) {
      bySlug.set(slug, { slug, displayName: slug });
    }
  }

  const result = [...bySlug.values()].sort((a, b) =>
    a.slug.localeCompare(b.slug, undefined, { numeric: true }),
  );
  availableMatchMapsCache.set("duel", result);
  return result;
}

export async function getMatchDetail(
  db: Database,
  matchId: number,
): Promise<MatchDetail | null> {
  if (!Number.isInteger(matchId) || matchId <= 0) {
    return null;
  }

  const rows = await db
    .select({
      id: matches.id,
      matchUuid: matches.matchUuid,
      region: matches.region,
      gametype: matches.gametype,
      gametypeVariant: matches.gametypeVariant,
      mapName: matches.mapName,
      mapDisplayName: maps.displayName,
      startedAt: matches.startedAt,
      endedAt: matches.endedAt,
      durationSeconds: matches.durationSeconds,
      overtimeSeconds: matches.overtimeSeconds,
      forfeit: matches.forfeit,
      winnerTeam: matches.winnerTeam,
      isRanked: matches.isRanked,
      unrankedReason: matches.unrankedReason,
      demoFilename: matches.demoFilename,
      demoR2Key: matches.demoR2Key,
      demoSizeBytes: matches.demoSizeBytes,
      serverId: servers.id,
      serverSlug: servers.slug,
      serverName: servers.name,
      serverHost: servers.host,
      serverUdpPort: servers.udpPort,
      serverRegion: servers.region,
    })
    .from(matches)
    .innerJoin(servers, eq(matches.serverId, servers.id))
    .leftJoin(maps, eq(matches.mapName, maps.slug))
    .where(
      and(
        eq(matches.id, matchId),
        eq(matches.isHidden, false),
        notBotMatchCondition(),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (!row) {
    return null;
  }

  const [participantRows, historyRows, achievementsUnlocked, xpBySteamId] =
    await Promise.all([
      db
        .select()
        .from(matchParticipants)
        .where(eq(matchParticipants.matchId, matchId))
        .orderBy(asc(matchParticipants.teamIndex), asc(matchParticipants.id)),
      db
        .select()
        .from(ratingHistory)
        .where(
          and(
            eq(ratingHistory.matchId, matchId),
            eq(ratingHistory.region, row.region),
          ),
        ),
      getMatchAchievements(db, matchId),
      getMatchXpEvents(db, matchId),
    ]);

  const normalizedMapName = normalizeMapSlug(row.mapName);

  const historyBySteamId = new Map<
    string,
    MatchParticipantSummary["ratingDelta"]
  >();
  const mapHistoryBySteamId = new Map<
    string,
    MatchParticipantSummary["ratingDelta"]
  >();

  for (const h of historyRows) {
    const delta = {
      region: h.region,
      displayBefore: h.displayBefore,
      displayAfter: h.displayAfter,
      displayDelta: h.displayDelta,
      muBefore: h.muBefore,
      sigmaBefore: h.sigmaBefore,
      muAfter: h.muAfter,
      sigmaAfter: h.sigmaAfter,
    };

    const historyMap = normalizeMapSlug(h.mapName) || ALL_MAPS_SCOPE;
    if (historyMap === ALL_MAPS_SCOPE) {
      historyBySteamId.set(h.steamId, delta);
    } else if (historyMap === normalizedMapName) {
      mapHistoryBySteamId.set(h.steamId, delta);
    }
  }

  const participantSteamIds = participantRows
    .map((p) => p.steamId)
    .filter((id): id is string => id !== null);

  const [detailModCtx, playerMetaRows] = await Promise.all([
    loadPublicModerationContext(db, participantSteamIds),
    participantSteamIds.length > 0
      ? db
          .select({
            steamId: players.steamId,
            countryCode: players.countryCode,
            steamAvatarHash: players.steamAvatarHash,
          })
          .from(players)
          .where(inArray(players.steamId, participantSteamIds))
      : Promise.resolve([]),
  ]);

  const fallbackMetaBySteam = new Map(
    playerMetaRows.map((r) => [r.steamId, r] as const),
  );

  const detailPrivacyParticipants: DemoPrivacyParticipant[] = [];
  const participants: MatchDetailParticipant[] = participantRows.map((p) => {
    const resolved = detailModCtx.resolveName(p.steamId, p.nameRaw, p.nameClean);
    const profileHidden = detailModCtx.isProfileHidden(p.steamId);
    detailPrivacyParticipants.push({
      nameClean: resolved.nameClean,
      isObscured: resolved.isObscured,
      isSlurRedacted: resolved.isSlurRedacted,
      profileHidden,
    });
    const profile = detailModCtx.getProfile(p.steamId);
    const fallbackMeta = p.steamId
      ? (fallbackMetaBySteam.get(p.steamId) ?? null)
      : null;
    const safeAvatarHash =
      p.isBot || profileHidden || resolved.isObscured
        ? null
        : normalizeSteamAvatarHash(fallbackMeta?.steamAvatarHash);
    return {
      id: p.id,
      steamId: profileHidden ? null : p.steamId,
      teamIndex: p.teamIndex,
      nameClean: resolved.nameClean,
      nameRaw: resolved.nameRaw,
      countryCode: profileHidden
        ? null
        : resolveEffectiveCountryCode(
            profile?.countryCode,
            profile?.countryCodeOverridden,
            fallbackMeta?.countryCode ?? null,
          ),
      steamAvatarHash: safeAvatarHash,
      isBot: p.isBot,
      profileHidden,
      score: p.score,
      frags: p.frags,
      deaths: p.deaths,
      suicides: p.suicides,
      damageGiven: p.damageGiven,
      damageTaken: p.damageTaken,
      healthTaken: p.healthTaken,
      armorTaken: p.armorTaken,
      items: p.itemsJson ?? {},
      weapons: p.weaponsJson ?? {},
      ratingDelta:
        p.steamId !== null ? (historyBySteamId.get(p.steamId) ?? null) : null,
      mapRatingDelta:
        p.steamId !== null ? (mapHistoryBySteamId.get(p.steamId) ?? null) : null,
      xpGain:
        p.steamId !== null ? (xpBySteamId.get(p.steamId) ?? null) : null,
    };
  });

  const detailDemoMeta = resolvePublicDemoMetadata({
    matchId: row.id,
    matchUuid: row.matchUuid,
    startedAt: row.startedAt,
    gametype: row.gametype,
    mapName: normalizedMapName,
    rawDemoFilename: row.demoFilename,
    rawDemoR2Key: row.demoR2Key,
    participants: detailPrivacyParticipants,
    isTextSlur: (t) => detailModCtx.isTextSlur(t),
  });

  return {
    id: row.id,
    matchUuid: row.matchUuid,
    region: row.region,
    gametype: row.gametype,
    gametypeVariant: row.gametypeVariant,
    mapName: normalizedMapName,
    mapDisplayName: row.mapDisplayName ? normalizeMapSlug(row.mapDisplayName) : null,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    durationSeconds: row.durationSeconds,
    overtimeSeconds: row.overtimeSeconds,
    forfeit: row.forfeit,
    winnerTeam: row.winnerTeam,
    isRanked: row.isRanked,
    unrankedReason: row.unrankedReason,
    demoFilename: detailDemoMeta.demoFilename,
    demoR2Key: detailDemoMeta.isSanitized ? null : row.demoR2Key,
    demoUrl: detailDemoMeta.demoUrl,
    demoSizeBytes: row.demoSizeBytes,
    server: {
      id: row.serverId,
      slug: row.serverSlug,
      name: row.serverName,
      host: row.serverHost,
      udpPort: row.serverUdpPort,
      region: row.serverRegion,
    },
    participants,
    achievementsUnlocked,
  };
}
