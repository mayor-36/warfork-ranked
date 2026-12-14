import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  ALL_MAPS_SCOPE,
  getProvisionalMatchThreshold,
  getRegionLabel,
  normalizeMapSlug,
} from "@warfork-ranked/shared";
import {
  maps,
  playerRatings,
  type Database,
} from "@warfork-ranked/db";
import { DEFAULT_SEASON_ID, type DbTransaction } from "./applyDuelRating.js";

export interface PlayerScopeRating {
  displayRating: number;
  rank: number | null;
  isProvisional: boolean;
  matchesPlayed: number;
  provisionalThreshold: number;
}

export interface RegionRatingsSnapshot {
  version: string;
  region: string;
  regionLabel: string;
  gametype: string;
  seasonId: string;
  registeredMaps: string[];
  players: Record<
    string,
    {
      overall: PlayerScopeRating | null;
      maps: Record<string, PlayerScopeRating>;
    }
  >;
}

export interface ScopeDelta {
  scope: string;
  provisionalThreshold: number;
  displayBefore: number;
  displayAfter: number;
  displayDelta: number;
  rankBefore: number | null;
  rankAfter: number | null;
  rankDelta: number | null;
  wasProvisional: boolean;
  isProvisional: boolean;
  matchesPlayedBefore: number;
  matchesPlayedAfter: number;
}

export interface PlayerMatchRatingDelta {
  steamId: string;
  rawName: string;
  cleanName: string;
  teamIndex: number;
  score: number;
  overall: ScopeDelta;
  map: ScopeDelta | null;
}

export interface RankablePlayerRow {
  steamId: string;
  displayRating: number;
  wins: number;
  isProvisional: boolean;
}

export interface SnapshotRatingRow extends RankablePlayerRow {
  mapName: string;
  matchesPlayed: number;
}

/**
 * Computes 1-based leaderboard ranks among non-provisional players in a scope,
 * matching `apps/web/src/lib/queries/leaderboard.ts` ordering:
 * `displayRating DESC, wins DESC, steamId ASC`.
 */
export function computeLeaderboardRankMap(
  rows: readonly RankablePlayerRow[],
): Map<string, number> {
  const eligible = rows
    .filter((row) => !row.isProvisional)
    .sort(
      (a, b) =>
        b.displayRating - a.displayRating ||
        b.wins - a.wins ||
        a.steamId.localeCompare(b.steamId),
    );

  const ranks = new Map<string, number>();
  eligible.forEach((row, index) => {
    ranks.set(row.steamId, index + 1);
  });
  return ranks;
}

/**
 * Computes a deterministic 16-hex-char SHA-256 version/ETag from canonicalized snapshot data.
 */
export function computeSnapshotVersion(
  payloadWithoutVersion: Omit<RegionRatingsSnapshot, "version">,
): string {
  const sortedPlayers: RegionRatingsSnapshot["players"] = {};
  for (const steamId of Object.keys(payloadWithoutVersion.players).sort()) {
    const entry = payloadWithoutVersion.players[steamId]!;
    const sortedMaps: Record<string, PlayerScopeRating> = {};
    for (const mapSlug of Object.keys(entry.maps).sort()) {
      sortedMaps[mapSlug] = entry.maps[mapSlug]!;
    }
    sortedPlayers[steamId] = {
      overall: entry.overall,
      maps: sortedMaps,
    };
  }

  const canonical = JSON.stringify({
    region: payloadWithoutVersion.region,
    regionLabel: payloadWithoutVersion.regionLabel,
    gametype: payloadWithoutVersion.gametype,
    seasonId: payloadWithoutVersion.seasonId,
    registeredMaps: [...payloadWithoutVersion.registeredMaps].sort(),
    players: sortedPlayers,
  });

  return createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 16);
}

/**
 * Queries exact 1-based leaderboard ranks for specific SteamIDs within a single
 * `(gametype, seasonId, region, mapName)` scope inside an active DB transaction.
 */
export async function queryLeaderboardRanksForScope(
  tx: DbTransaction,
  params: {
    gametype: string;
    seasonId: string;
    region: string;
    mapName: string;
    steamIds: readonly string[];
  },
): Promise<Map<string, number>> {
  if (params.steamIds.length === 0) {
    return new Map();
  }

  const mapScope = normalizeMapSlug(params.mapName) || ALL_MAPS_SCOPE;

  const rankedSubquery = tx
    .select({
      steamId: playerRatings.steamId,
      rank: sql<number>`row_number() over (order by ${playerRatings.displayRating} desc, ${playerRatings.wins} desc, ${playerRatings.steamId} asc)::int`.as(
        "rank",
      ),
    })
    .from(playerRatings)
    .where(
      and(
        eq(playerRatings.gametype, params.gametype),
        eq(playerRatings.seasonId, params.seasonId),
        eq(playerRatings.region, params.region),
        eq(playerRatings.mapName, mapScope),
        eq(playerRatings.isProvisional, false),
      ),
    )
    .as("ranked_scope");

  const rows = await tx
    .select({
      steamId: rankedSubquery.steamId,
      rank: rankedSubquery.rank,
    })
    .from(rankedSubquery)
    .where(inArray(rankedSubquery.steamId, [...params.steamIds]));

  const result = new Map<string, number>();
  for (const row of rows) {
    result.set(row.steamId, Number(row.rank));
  }
  return result;
}

/**
 * Pure builder assembling a `RegionRatingsSnapshot` with deterministic ETag `version`
 * from raw `player_ratings` rows and registered maps.
 */
export function buildRegionRatingsSnapshot(
  rows: readonly SnapshotRatingRow[],
  registeredMaps: readonly string[],
  params: {
    region: string;
    gametype?: string;
    seasonId?: string;
  },
): RegionRatingsSnapshot {
  const gametype = params.gametype ?? "duel";
  const seasonId = params.seasonId ?? DEFAULT_SEASON_ID;
  const normalizedMaps = [...new Set(registeredMaps.map(normalizeMapSlug).filter(Boolean))].sort();
  const registeredMapSet = new Set(normalizedMaps);

  const rowsByScope = new Map<string, SnapshotRatingRow[]>();
  for (const row of rows) {
    const scope = normalizeMapSlug(row.mapName) || ALL_MAPS_SCOPE;
    if (scope !== ALL_MAPS_SCOPE && !registeredMapSet.has(scope)) {
      continue;
    }
    const list = rowsByScope.get(scope);
    if (list) {
      list.push(row);
    } else {
      rowsByScope.set(scope, [row]);
    }
  }

  const players: RegionRatingsSnapshot["players"] = {};

  for (const [scope, scopeRows] of rowsByScope.entries()) {
    const rankMap = computeLeaderboardRankMap(scopeRows);
    const provisionalThreshold = getProvisionalMatchThreshold(scope);

    for (const row of scopeRows) {
      let playerEntry = players[row.steamId];
      if (!playerEntry) {
        playerEntry = { overall: null, maps: {} };
        players[row.steamId] = playerEntry;
      }

      const scopeRating: PlayerScopeRating = {
        displayRating: row.displayRating,
        rank: row.isProvisional ? null : (rankMap.get(row.steamId) ?? null),
        isProvisional: row.isProvisional,
        matchesPlayed: row.matchesPlayed,
        provisionalThreshold,
      };

      if (scope === ALL_MAPS_SCOPE) {
        playerEntry.overall = scopeRating;
      } else {
        playerEntry.maps[scope] = scopeRating;
      }
    }
  }

  const basePayload: Omit<RegionRatingsSnapshot, "version"> = {
    region: params.region,
    regionLabel: getRegionLabel(params.region),
    gametype,
    seasonId,
    registeredMaps: normalizedMaps,
    players,
  };

  return {
    version: computeSnapshotVersion(basePayload),
    ...basePayload,
  };
}

/**
 * Queries PostgreSQL for a region's overall (`all`) and registered-map ratings,
 * returning a deterministic `RegionRatingsSnapshot`.
 */
export async function getRegionRatingsSnapshot(
  db: Database,
  params: {
    region: string;
    gametype?: string;
    seasonId?: string;
  },
): Promise<RegionRatingsSnapshot> {
  const gametype = params.gametype?.trim().toLowerCase() || "duel";
  const seasonId = params.seasonId?.trim() || DEFAULT_SEASON_ID;

  const [registeredMapRows, ratingRows] = await Promise.all([
    db
      .select({ slug: maps.slug })
      .from(maps)
      .where(sql`${gametype} = ANY(${maps.gametypes})`),
    db
      .select({
        steamId: playerRatings.steamId,
        mapName: playerRatings.mapName,
        displayRating: playerRatings.displayRating,
        wins: playerRatings.wins,
        isProvisional: playerRatings.isProvisional,
        matchesPlayed: playerRatings.matchesPlayed,
      })
      .from(playerRatings)
      .where(
        and(
          eq(playerRatings.gametype, gametype),
          eq(playerRatings.seasonId, seasonId),
          eq(playerRatings.region, params.region),
        ),
      ),
  ]);

  return buildRegionRatingsSnapshot(
    ratingRows,
    registeredMapRows.map((row) => row.slug),
    {
      region: params.region,
      gametype,
      seasonId,
    },
  );
}
