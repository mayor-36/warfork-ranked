import { and, asc, count, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import {
  ALL_MAPS_SCOPE,
  buildSteamAvatarUrl,
  buildTwitchUrl,
  buildYoutubeUrl,
  DEFAULT_REGION,
  extractYoutubeSlurCheckText,
  getProvisionalMatchThreshold,
  isEnabledRegion,
  normalizeCountryCode,
  normalizeMapSlug,
  normalizeSteamAvatarHash,
  type EnabledRegionSlug,
} from "@warfork-ranked/shared";
import {
  playerAliases,
  playerProfiles,
  playerRatings,
  players,
  type Database,
} from "@warfork-ranked/db";
import {
  escapeLikePattern,
  MIN_SEARCH_QUERY_LENGTH,
  sanitizeSearchQuery,
} from "../format.js";
import {
  loadPublicModerationContext,
  notActivelyBannedSql,
} from "./moderation.js";

export const DEFAULT_GAMETYPE = "duel";
export const DEFAULT_SEASON_ID = "all-time";
export const MAX_LEADERBOARD_SEARCH_CANDIDATES = 500;
export const LEADERBOARD_CACHE_TTL_MS = 30_000;
const MAX_LEADERBOARD_CACHE_ENTRIES = 256;

interface LeaderboardCacheEntry {
  expiresAtMs: number;
  value: LeaderboardResult;
}

const leaderboardCache = new Map<string, LeaderboardCacheEntry>();

export function clearLeaderboardCache(): void {
  leaderboardCache.clear();
}

function getCachedLeaderboard(key: string, nowMs: number): LeaderboardResult | null {
  const entry = leaderboardCache.get(key);
  if (!entry) {
    return null;
  }
  if (entry.expiresAtMs <= nowMs) {
    leaderboardCache.delete(key);
    return null;
  }
  // Refresh LRU recency
  leaderboardCache.delete(key);
  leaderboardCache.set(key, entry);
  return entry.value;
}

function setCachedLeaderboard(
  key: string,
  value: LeaderboardResult,
  nowMs: number,
): void {
  if (leaderboardCache.size >= MAX_LEADERBOARD_CACHE_ENTRIES) {
    for (const [k, entry] of leaderboardCache) {
      if (entry.expiresAtMs <= nowMs) {
        leaderboardCache.delete(k);
      }
    }
    if (leaderboardCache.size >= MAX_LEADERBOARD_CACHE_ENTRIES) {
      const oldestKey = leaderboardCache.keys().next().value;
      if (oldestKey !== undefined) {
        leaderboardCache.delete(oldestKey);
      }
    }
  }
  leaderboardCache.set(key, {
    expiresAtMs: nowMs + LEADERBOARD_CACHE_TTL_MS,
    value,
  });
}

export interface LeaderboardQueryOptions {
  gametype?: string;
  seasonId?: string;
  region?: string;
  map?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface LeaderboardEntry {
  rank: number | null;
  steamId: string;
  latestName: string;
  latestNameRaw: string;
  countryCode: string | null;
  steamAvatarHash: string | null;
  avatarUrl: string | null;
  twitchHandle: string | null;
  twitchUrl: string | null;
  youtubeUrl: string | null;
  defaultRegion: EnabledRegionSlug | null;
  region: string;
  map: string;
  displayRating: number;
  peakDisplayRating: number;
  mu: number;
  sigma: number;
  ordinal: number;
  matchesPlayed: number;
  wins: number;
  losses: number;
  draws: number;
  winRate: number;
  isProvisional: boolean;
  lastMatchAt: Date;
}

export interface LeaderboardResult {
  items: LeaderboardEntry[];
  total: number;
  gametype: string;
  seasonId: string;
  region: EnabledRegionSlug;
  map: string;
  provisionalThreshold: number;
  q: string;
  limit: number;
  offset: number;
}

export function normalizeLeaderboardRank(
  rank: number | string | null | undefined,
  isProvisional: boolean,
): number | null {
  if (isProvisional || rank == null) {
    return null;
  }
  const parsed = Number(rank);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export async function getLeaderboard(
  db: Database,
  options: LeaderboardQueryOptions = {},
): Promise<LeaderboardResult> {
  const gametype = options.gametype?.trim().toLowerCase() || DEFAULT_GAMETYPE;
  const seasonId = options.seasonId?.trim() || DEFAULT_SEASON_ID;
  const rawRegion = options.region?.trim().toLowerCase();
  if (rawRegion && !isEnabledRegion(rawRegion)) {
    throw new Error(`Invalid region "${options.region}"`);
  }
  const region: EnabledRegionSlug =
    rawRegion && isEnabledRegion(rawRegion) ? rawRegion : DEFAULT_REGION;
  const mapScope = normalizeMapSlug(options.map) || ALL_MAPS_SCOPE;
  const provisionalThreshold = getProvisionalMatchThreshold(mapScope);
  const q = sanitizeSearchQuery(options.q);
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const offset = Math.min(10_000, Math.max(0, options.offset ?? 0));

  if (q.length > 0 && q.length < MIN_SEARCH_QUERY_LENGTH) {
    return {
      items: [],
      total: 0,
      gametype,
      seasonId,
      region,
      map: mapScope,
      provisionalThreshold,
      q,
      limit,
      offset,
    };
  }

  const nowMs = Date.now();
  const cacheKey = JSON.stringify([
    gametype,
    seasonId,
    region,
    mapScope,
    q.toLowerCase(),
    limit,
    offset,
  ]);
  const cached = getCachedLeaderboard(cacheKey, nowMs);
  if (cached) {
    return cached;
  }

  const baseConditions = [
    eq(playerRatings.gametype, gametype),
    eq(playerRatings.seasonId, seasonId),
    eq(playerRatings.region, region),
    eq(playerRatings.mapName, mapScope),
    notActivelyBannedSql(playerRatings.steamId),
  ];

  const rankedSubquery = db
    .select({
      rank: sql<number | null>`case when ${playerRatings.isProvisional} then null else row_number() over (partition by ${playerRatings.isProvisional} order by ${playerRatings.displayRating} desc, ${playerRatings.wins} desc, ${playerRatings.steamId} asc)::int end`.as(
        "rank",
      ),
      steamId: playerRatings.steamId,
      latestName: players.latestName,
      latestNameRaw: players.latestNameRaw,
      steamAvatarHash: players.steamAvatarHash,
      countryCode: sql<string | null>`CASE
        WHEN ${playerProfiles.countryCode} IS NOT NULL THEN ${playerProfiles.countryCode}
        WHEN coalesce(${playerProfiles.countryCodeOverridden}, false) THEN NULL
        ELSE ${players.countryCode}
      END`.as("country_code"),
      region: playerRatings.region,
      map: playerRatings.mapName,
      displayRating: playerRatings.displayRating,
      peakDisplayRating: playerRatings.peakDisplayRating,
      mu: playerRatings.mu,
      sigma: playerRatings.sigma,
      ordinal: playerRatings.ordinal,
      matchesPlayed: playerRatings.matchesPlayed,
      wins: playerRatings.wins,
      losses: playerRatings.losses,
      draws: playerRatings.draws,
      isProvisional: playerRatings.isProvisional,
      lastMatchAt: playerRatings.lastMatchAt,
    })
    .from(playerRatings)
    .innerJoin(players, eq(playerRatings.steamId, players.steamId))
    .leftJoin(playerProfiles, eq(playerRatings.steamId, playerProfiles.steamId))
    .where(and(...baseConditions))
    .as("ranked_leaderboard");

  if (q.length > 0) {
    const searchModCtx = await loadPublicModerationContext(db, []);
    if (searchModCtx.isTextSlur(q)) {
      const emptyResult: LeaderboardResult = {
        items: [],
        total: 0,
        gametype,
        seasonId,
        region,
        map: mapScope,
        provisionalThreshold,
        q,
        limit,
        offset,
      };
      setCachedLeaderboard(cacheKey, emptyResult, nowMs);
      return emptyResult;
    }

    // Filter candidate players in PostgreSQL (backed by pg_trgm GIN indexes) with a hard LIMIT
    // so ?q= never loads the entire ranked player table or all aliases into Node memory.
    const pattern = `%${escapeLikePattern(q)}%`;
    const obscuredOverrideMatchSql = sql`EXISTS (
      SELECT 1 FROM player_moderation pm
      WHERE pm.steam_id = ${rankedSubquery.steamId}
        AND pm.obscure_name = true
        AND COALESCE(NULLIF(btrim(pm.display_name_override), ''), '[Redacted]') ILIKE ${pattern}
    )`;
    const notObscuredSql = sql`NOT EXISTS (
      SELECT 1 FROM player_moderation pm
      WHERE pm.steam_id = ${rankedSubquery.steamId}
        AND pm.obscure_name = true
    )`;
    const preferredNameMatchSql = sql`EXISTS (
      SELECT 1 FROM player_profiles pp
      WHERE pp.steam_id = ${rankedSubquery.steamId}
        AND pp.preferred_name_clean ILIKE ${pattern}
    )`;
    const aliasMatchSql = sql`EXISTS (
      SELECT 1 FROM player_aliases pa
      WHERE pa.steam_id = ${rankedSubquery.steamId}
        AND pa.name ILIKE ${pattern}
    )`;

    const candidateRows = await db
      .select()
      .from(rankedSubquery)
      .where(
        or(
          ilike(rankedSubquery.steamId, pattern),
          obscuredOverrideMatchSql,
          and(
            notObscuredSql,
            or(
              ilike(rankedSubquery.latestName, pattern),
              preferredNameMatchSql,
              aliasMatchSql,
            ),
          ),
        ),
      )
      .orderBy(
        desc(rankedSubquery.displayRating),
        desc(rankedSubquery.wins),
        asc(rankedSubquery.steamId),
      )
      .limit(MAX_LEADERBOARD_SEARCH_CANDIDATES);

    const steamIds = candidateRows.map((r) => r.steamId);
    const [modCtx, aliasRows] = await Promise.all([
      loadPublicModerationContext(db, steamIds),
      steamIds.length > 0
        ? db
            .select({
              steamId: playerAliases.steamId,
              name: playerAliases.name,
              nameRaw: playerAliases.nameRaw,
            })
            .from(playerAliases)
            .where(
              and(
                inArray(playerAliases.steamId, steamIds),
                ilike(playerAliases.name, pattern),
              ),
            )
        : Promise.resolve([]),
    ]);

    const aliasesBySteam = new Map<string, Array<{ name: string; nameRaw: string }>>();
    for (const a of aliasRows) {
      const list = aliasesBySteam.get(a.steamId) ?? [];
      list.push(a);
      aliasesBySteam.set(a.steamId, list);
    }

    const qLower = q.toLowerCase();
    const filtered: LeaderboardEntry[] = [];
    for (const row of candidateRows) {
      const matchesSteamId = row.steamId.toLowerCase().includes(qLower);
      const profile = modCtx.getProfile(row.steamId);
      const playerAliasList = aliasesBySteam.get(row.steamId) ?? [];

      const resolved = modCtx.resolveIdentityName(
        row.steamId,
        row.latestNameRaw,
        row.latestName,
      );
      const matchesDisplayName = resolved.nameClean.toLowerCase().includes(qLower);

      const matchesIngestedLatest =
        !matchesSteamId &&
        !matchesDisplayName &&
        !resolved.isObscured &&
        row.latestName.toLowerCase().includes(qLower) &&
        !modCtx.isTextSlur(row.latestNameRaw) &&
        !modCtx.isTextSlur(row.latestName);

      let matchesVisibleAlias = false;
      if (
        !matchesSteamId &&
        !matchesDisplayName &&
        !matchesIngestedLatest &&
        !resolved.isObscured
      ) {
        for (const a of playerAliasList) {
          if (!a.name.toLowerCase().includes(qLower)) {
            continue;
          }
          if (modCtx.isTextSlur(a.nameRaw) || modCtx.isTextSlur(a.name)) {
            continue;
          }
          matchesVisibleAlias = true;
          break;
        }
      }

      if (
        matchesSteamId ||
        matchesDisplayName ||
        matchesIngestedLatest ||
        matchesVisibleAlias
      ) {
        const socialsSuppressed = modCtx.areSocialsSuppressed(row.steamId);
        const safeTwitchHandle =
          !socialsSuppressed &&
          profile?.twitchHandle &&
          !modCtx.isTextSlur(profile.twitchHandle)
            ? profile.twitchHandle
            : null;
        const safeYoutubeUrl =
          !socialsSuppressed &&
          profile?.youtubeUrl &&
          !modCtx.isTextSlur(extractYoutubeSlurCheckText(profile.youtubeUrl))
            ? buildYoutubeUrl(profile.youtubeUrl)
            : null;
        const profileDefaultRegion: EnabledRegionSlug | null =
          profile?.defaultRegion && isEnabledRegion(profile.defaultRegion)
            ? profile.defaultRegion
            : null;

        const safeAvatarHash = resolved.isObscured
          ? null
          : normalizeSteamAvatarHash(row.steamAvatarHash);

        filtered.push({
          rank: normalizeLeaderboardRank(row.rank, row.isProvisional),
          steamId: row.steamId,
          latestName: resolved.nameClean,
          latestNameRaw: resolved.nameRaw,
          countryCode: normalizeCountryCode(row.countryCode),
          steamAvatarHash: safeAvatarHash,
          avatarUrl: buildSteamAvatarUrl(safeAvatarHash, "md"),
          twitchHandle: safeTwitchHandle,
          twitchUrl: buildTwitchUrl(safeTwitchHandle),
          youtubeUrl: safeYoutubeUrl,
          defaultRegion: profileDefaultRegion,
          region: row.region,
          map: row.map,
          displayRating: row.displayRating,
          peakDisplayRating: row.peakDisplayRating,
          mu: row.mu,
          sigma: row.sigma,
          ordinal: row.ordinal,
          matchesPlayed: row.matchesPlayed,
          wins: row.wins,
          losses: row.losses,
          draws: row.draws,
          winRate: row.matchesPlayed > 0 ? row.wins / row.matchesPlayed : 0,
          isProvisional: row.isProvisional,
          lastMatchAt: row.lastMatchAt,
        });
      }
    }

    const searchResult: LeaderboardResult = {
      items: filtered.slice(offset, offset + limit),
      total: filtered.length,
      gametype,
      seasonId,
      region,
      map: mapScope,
      provisionalThreshold,
      q,
      limit,
      offset,
    };
    setCachedLeaderboard(cacheKey, searchResult, nowMs);
    return searchResult;
  }

  const [countRows, rows] = await Promise.all([
    db.select({ total: count() }).from(rankedSubquery),
    db
      .select()
      .from(rankedSubquery)
      .orderBy(
        desc(rankedSubquery.displayRating),
        desc(rankedSubquery.wins),
        asc(rankedSubquery.steamId),
      )
      .limit(limit)
      .offset(offset),
  ]);

  const total = Number(countRows[0]?.total ?? 0);
  const modCtx = await loadPublicModerationContext(
    db,
    rows.map((r) => r.steamId),
  );

  const items: LeaderboardEntry[] = rows.map((row) => {
    const resolved = modCtx.resolveIdentityName(
      row.steamId,
      row.latestNameRaw,
      row.latestName,
    );
    const profile = modCtx.getProfile(row.steamId);
    const socialsSuppressed = modCtx.areSocialsSuppressed(row.steamId);
    const safeTwitchHandle =
      !socialsSuppressed &&
      profile?.twitchHandle &&
      !modCtx.isTextSlur(profile.twitchHandle)
        ? profile.twitchHandle
        : null;
    const safeYoutubeUrl =
      !socialsSuppressed &&
      profile?.youtubeUrl &&
      !modCtx.isTextSlur(extractYoutubeSlurCheckText(profile.youtubeUrl))
        ? buildYoutubeUrl(profile.youtubeUrl)
        : null;
    const profileDefaultRegion: EnabledRegionSlug | null =
      profile?.defaultRegion && isEnabledRegion(profile.defaultRegion)
        ? profile.defaultRegion
        : null;

    const safeAvatarHash = resolved.isObscured
      ? null
      : normalizeSteamAvatarHash(row.steamAvatarHash);

    return {
      rank: normalizeLeaderboardRank(row.rank, row.isProvisional),
      steamId: row.steamId,
      latestName: resolved.nameClean,
      latestNameRaw: resolved.nameRaw,
      countryCode: normalizeCountryCode(row.countryCode),
      steamAvatarHash: safeAvatarHash,
      avatarUrl: buildSteamAvatarUrl(safeAvatarHash, "md"),
      twitchHandle: safeTwitchHandle,
      twitchUrl: buildTwitchUrl(safeTwitchHandle),
      youtubeUrl: safeYoutubeUrl,
      defaultRegion: profileDefaultRegion,
      region: row.region,
      map: row.map,
      displayRating: row.displayRating,
      peakDisplayRating: row.peakDisplayRating,
      mu: row.mu,
      sigma: row.sigma,
      ordinal: row.ordinal,
      matchesPlayed: row.matchesPlayed,
      wins: row.wins,
      losses: row.losses,
      draws: row.draws,
      winRate: row.matchesPlayed > 0 ? row.wins / row.matchesPlayed : 0,
      isProvisional: row.isProvisional,
      lastMatchAt: row.lastMatchAt,
    };
  });

  const result: LeaderboardResult = {
    items,
    total,
    gametype,
    seasonId,
    region,
    map: mapScope,
    provisionalThreshold,
    q,
    limit,
    offset,
  };
  setCachedLeaderboard(cacheKey, result, nowMs);
  return result;
}
