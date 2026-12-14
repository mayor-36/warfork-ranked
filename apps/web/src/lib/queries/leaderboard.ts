import { and, asc, count, eq, exists, ilike, or, sql } from "drizzle-orm";
import {
  ALL_MAPS_SCOPE,
  DEFAULT_REGION,
  getProvisionalMatchThreshold,
  isEnabledRegion,
  normalizeMapSlug,
  type EnabledRegionSlug,
} from "@warfork-ranked/shared";
import {
  playerAliases,
  playerRatings,
  players,
  type Database,
} from "@warfork-ranked/db";
import { escapeLikePattern, sanitizeSearchQuery } from "../format.js";

export const DEFAULT_GAMETYPE = "duel";
export const DEFAULT_SEASON_ID = "all-time";

export interface LeaderboardQueryOptions {
  gametype?: string;
  seasonId?: string;
  region?: string;
  map?: string;
  includeProvisional?: boolean;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface LeaderboardEntry {
  rank: number;
  steamId: string;
  latestName: string;
  latestNameRaw: string;
  countryCode: string | null;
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
  includeProvisional: boolean;
  q: string;
  limit: number;
  offset: number;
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
  const includeProvisional = options.includeProvisional ?? false;
  const q = sanitizeSearchQuery(options.q);
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const offset = Math.min(10_000, Math.max(0, options.offset ?? 0));

  const baseConditions = [
    eq(playerRatings.gametype, gametype),
    eq(playerRatings.seasonId, seasonId),
    eq(playerRatings.region, region),
    eq(playerRatings.mapName, mapScope),
  ];

  if (!includeProvisional) {
    baseConditions.push(eq(playerRatings.isProvisional, false));
  }

  const rankedSubquery = db
    .select({
      rank: sql<number>`row_number() over (order by ${playerRatings.displayRating} desc, ${playerRatings.wins} desc, ${playerRatings.steamId} asc)::int`.as(
        "rank",
      ),
      steamId: playerRatings.steamId,
      latestName: players.latestName,
      latestNameRaw: players.latestNameRaw,
      countryCode: players.countryCode,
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
    .where(and(...baseConditions))
    .as("ranked_leaderboard");

  const searchCondition =
    q.length > 0
      ? (() => {
          const pattern = `%${escapeLikePattern(q)}%`;
          return or(
            ilike(rankedSubquery.latestName, pattern),
            ilike(rankedSubquery.steamId, pattern),
            exists(
              db
                .select({ one: sql`1` })
                .from(playerAliases)
                .where(
                  and(
                    eq(playerAliases.steamId, rankedSubquery.steamId),
                    ilike(playerAliases.name, pattern),
                  ),
                ),
            ),
          );
        })()
      : undefined;

  const [countRows, rows] = await Promise.all([
    db
      .select({ total: count() })
      .from(rankedSubquery)
      .where(searchCondition),
    db
      .select()
      .from(rankedSubquery)
      .where(searchCondition)
      .orderBy(asc(rankedSubquery.rank))
      .limit(limit)
      .offset(offset),
  ]);

  const total = Number(countRows[0]?.total ?? 0);

  const items: LeaderboardEntry[] = rows.map((row) => ({
    rank: Number(row.rank),
    steamId: row.steamId,
    latestName: row.latestName,
    latestNameRaw: row.latestNameRaw,
    countryCode: row.countryCode,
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
  }));

  return {
    items,
    total,
    gametype,
    seasonId,
    region,
    map: mapScope,
    provisionalThreshold,
    includeProvisional,
    q,
    limit,
    offset,
  };
}
