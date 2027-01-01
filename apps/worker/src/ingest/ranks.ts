import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  ACHIEVEMENTS,
  ALL_MAPS_SCOPE,
  calculateLevelProgress,
  getAchievementById,
  getProvisionalMatchThreshold,
  getRegionLabel,
  normalizeMapSlug,
  selectBestAchievementTitle,
} from "@warfork-ranked/shared";
import {
  maps,
  playerAchievements,
  playerRatings,
  players,
  playerXp,
  type Database,
} from "@warfork-ranked/db";
import { DEFAULT_SEASON_ID, type DbTransaction } from "./applyDuelRating.js";

export interface PlayerScopeRating {
  displayRating: number;
  rank: number | null;
  isProvisional: boolean;
  matchesPlayed: number;
  provisionalThreshold: number;
  mu?: number;
  sigma?: number;
}

export interface PlayerAchievementSnapshotSummary {
  unlockedCount: number;
  totalCount: number;
  title: string | null;
  recent: string[];
}

export interface PlayerXpSnapshotSummary {
  level: number;
  totalXp: number;
  xpIntoLevel: number;
  xpToNextLevel: number;
  rank: number | null;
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
      achievements?: PlayerAchievementSnapshotSummary;
      xp?: PlayerXpSnapshotSummary;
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
  mu?: number;
  sigma?: number;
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
      ...(entry.achievements ? { achievements: entry.achievements } : {}),
      ...(entry.xp ? { xp: entry.xp } : {}),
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

const NOT_ACTIVELY_BANNED_SQL = sql`NOT EXISTS (
  SELECT 1
  FROM player_bans pb
  WHERE pb.steam_id = ${playerRatings.steamId}
    AND pb.revoked_at IS NULL
    AND (pb.expires_at IS NULL OR pb.expires_at > NOW())
)`;

const NOT_ACTIVELY_BANNED_XP_SQL = sql`NOT EXISTS (
  SELECT 1
  FROM player_bans pb
  WHERE pb.steam_id = ${playerXp.steamId}
    AND pb.revoked_at IS NULL
    AND (pb.expires_at IS NULL OR pb.expires_at > NOW())
)`;

/**
 * Queries exact 1-based leaderboard ranks for specific SteamIDs within a single
 * `(gametype, seasonId, region, mapName)` scope inside an active DB transaction.
 * Excludes actively banned SteamIDs for 1:1 parity with web leaderboards.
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
        NOT_ACTIVELY_BANNED_SQL,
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
    achievementSummaries?: ReadonlyMap<string, PlayerAchievementSnapshotSummary>;
    xpSummaries?: ReadonlyMap<string, PlayerXpSnapshotSummary>;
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
        ...(typeof row.mu === "number" &&
        Number.isFinite(row.mu) &&
        typeof row.sigma === "number" &&
        Number.isFinite(row.sigma)
          ? {
              mu: Number(row.mu.toFixed(4)),
              sigma: Number(row.sigma.toFixed(4)),
            }
          : {}),
      };

      if (scope === ALL_MAPS_SCOPE) {
        playerEntry.overall = scopeRating;
      } else {
        playerEntry.maps[scope] = scopeRating;
      }
    }
  }

  if (params.achievementSummaries) {
    for (const [steamId, summary] of params.achievementSummaries.entries()) {
      const playerEntry = players[steamId];
      if (playerEntry) {
        playerEntry.achievements = summary;
      }
    }
  }

  if (params.xpSummaries) {
    for (const [steamId, summary] of params.xpSummaries.entries()) {
      let playerEntry = players[steamId];
      if (!playerEntry) {
        playerEntry = { overall: null, maps: {} };
        players[steamId] = playerEntry;
      }
      playerEntry.xp = summary;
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

  const [registeredMapRows, ratingRows, xpRows] = await Promise.all([
    db
      .select({ slug: maps.slug })
      .from(maps)
      .where(
        and(
          eq(maps.isActive, true),
          sql`${gametype} = ANY(${maps.gametypes})`,
        ),
      ),
    db
      .select({
        steamId: playerRatings.steamId,
        mapName: playerRatings.mapName,
        displayRating: playerRatings.displayRating,
        wins: playerRatings.wins,
        isProvisional: playerRatings.isProvisional,
        matchesPlayed: playerRatings.matchesPlayed,
        mu: playerRatings.mu,
        sigma: playerRatings.sigma,
      })
      .from(playerRatings)
      .where(
        and(
          eq(playerRatings.gametype, gametype),
          eq(playerRatings.seasonId, seasonId),
          eq(playerRatings.region, params.region),
          NOT_ACTIVELY_BANNED_SQL,
        ),
      ),
    db
      .select({
        steamId: playerXp.steamId,
        totalXp: playerXp.totalXp,
      })
      .from(playerXp)
      .where(NOT_ACTIVELY_BANNED_XP_SQL)
      .orderBy(
        desc(playerXp.totalXp),
        asc(playerXp.lastXpAt),
        asc(playerXp.steamId),
      ),
  ]);

  const xpSummaries = new Map<string, PlayerXpSnapshotSummary>();
  let globalXpRank = 0;
  for (const row of xpRows) {
    const totalXp = Number(row.totalXp);
    const progress = calculateLevelProgress(totalXp);
    const rank = totalXp > 0 ? ++globalXpRank : null;
    xpSummaries.set(row.steamId, {
      level: progress.level,
      totalXp: progress.totalXp,
      xpIntoLevel: progress.xpIntoLevel,
      xpToNextLevel: progress.xpToNextLevel,
      rank,
    });
  }

  const steamIds = [...new Set(ratingRows.map((r) => r.steamId))];
  const achievementSummaries = new Map<
    string,
    PlayerAchievementSnapshotSummary
  >();

  if (steamIds.length > 0) {
    const [playerFeatureRows, unlockedRows] = await Promise.all([
      db
        .select({
          steamId: players.steamId,
          featuredAchievementId: players.featuredAchievementId,
        })
        .from(players)
        .where(inArray(players.steamId, steamIds)),
      db
        .select({
          steamId: playerAchievements.steamId,
          achievementId: playerAchievements.achievementId,
          unlockedAt: playerAchievements.unlockedAt,
        })
        .from(playerAchievements)
        .where(inArray(playerAchievements.steamId, steamIds))
        .orderBy(desc(playerAchievements.unlockedAt)),
    ]);

    const featuredBySteam = new Map(
      playerFeatureRows.map((p) => [p.steamId, p.featuredAchievementId] as const),
    );
    const unlockedBySteam = new Map<string, string[]>();
    for (const row of unlockedRows) {
      const list = unlockedBySteam.get(row.steamId);
      if (list) {
        list.push(row.achievementId);
      } else {
        unlockedBySteam.set(row.steamId, [row.achievementId]);
      }
    }

    for (const sid of steamIds) {
      const ids = unlockedBySteam.get(sid) ?? [];
      if (ids.length === 0) {
        continue;
      }
      const recentNames = ids
        .slice(0, 3)
        .map((id) => getAchievementById(id)?.name ?? id);
      achievementSummaries.set(sid, {
        unlockedCount: ids.length,
        totalCount: ACHIEVEMENTS.length,
        title: selectBestAchievementTitle(ids, featuredBySteam.get(sid)),
        recent: recentNames,
      });
    }
  }

  return buildRegionRatingsSnapshot(
    ratingRows,
    registeredMapRows.map((row) => row.slug),
    {
      region: params.region,
      gametype,
      seasonId,
      achievementSummaries,
      xpSummaries,
    },
  );
}
