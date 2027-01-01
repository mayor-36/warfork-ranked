import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  ALL_MAPS_SCOPE,
  createInitialPlayerRating,
  getProvisionalMatchThreshold,
  getRegionLabel,
  normalizeMapSlug,
  rateDuelMatch,
  REGIONS,
  toDisplayRating,
  type PlayerRatingInput,
  type PlayerRatingUpdate,
} from "@warfork-ranked/shared";
import {
  createDb,
  maps,
  matches,
  matchParticipants,
  playerRatings,
  players,
  ratingHistory,
  type Database,
  type MatchParticipant,
  type NewPlayerRating,
  type NewRatingHistory,
} from "@warfork-ranked/db";
import { isMainModule, loadWorkspaceEnv } from "../env.js";
import { invalidateRatingsSnapshotCache } from "../http/snapshotCache.js";
import {
  DEFAULT_SEASON_ID,
  RATING_REPLAY_ADVISORY_LOCK_KEY,
  resolveDuelOutcome,
  type DbTransaction,
} from "../ingest/applyDuelRating.js";
import { recalculateAchievementsTx } from "../ingest/achievements.js";
import { recalculateXpTx } from "../ingest/xp.js";

const REPLAY_INSERT_CHUNK_SIZE = 500;

export interface RecalculateOptions {
  gametype?: string;
  seasonId?: string;
}

export interface RatedPlayerSummary {
  region: string;
  steamId: string;
  latestName: string;
  displayRating: number;
  peakDisplayRating: number;
  mu: number;
  sigma: number;
  matchesPlayed: number;
  wins: number;
  losses: number;
  draws: number;
  isProvisional: boolean;
}

export interface RegionalRecalculateSummary {
  region: string;
  matchesReplayed: number;
  playersRated: number;
  topRatings: RatedPlayerSummary[];
}

export interface RecalculateResult {
  gametype: string;
  seasonId: string;
  matchesReplayed: number;
  playersRated: number;
  overallPlayersRated: number;
  mapRatingsCount: number;
  ratingHistoryRows: number;
  regions: RegionalRecalculateSummary[];
  topRatings: RatedPlayerSummary[];
}

export function parseRecalculateArgs(argv: readonly string[]): {
  gametype: string;
  seasonId: string;
} {
  let gametype = "duel";
  let seasonId = DEFAULT_SEASON_ID;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg || arg === "--") {
      continue;
    }

    if (arg.startsWith("--gametype=")) {
      const value = arg.slice("--gametype=".length).trim();
      if (value) {
        gametype = value;
      }
    } else if (arg === "--gametype" && argv[i + 1]) {
      const value = argv[i + 1]?.trim();
      if (value) {
        gametype = value;
      }
      i += 1;
    } else if (arg.startsWith("--season=")) {
      const value = arg.slice("--season=".length).trim();
      if (value) {
        seasonId = value;
      }
    } else if (arg === "--season" && argv[i + 1]) {
      const value = argv[i + 1]?.trim();
      if (value) {
        seasonId = value;
      }
      i += 1;
    }
  }

  return { gametype, seasonId };
}

/**
 * Rebuilds `player_ratings`, `rating_history`, `player_achievements`, `player_xp`,
 * and `xp_events` for a `(gametype, seasonId)` inside an existing transaction.
 */
export async function recalculateRatingsTx(
  tx: DbTransaction,
  options: RecalculateOptions = {},
): Promise<RecalculateResult> {
  const gametype = options.gametype ?? "duel";
  const seasonId = options.seasonId ?? DEFAULT_SEASON_ID;

  if (gametype !== "duel") {
    throw new Error(
      `Unsupported gametype "${gametype}". Phase 1 replay currently supports "duel" only.`,
    );
  }

  // Prevent concurrent deterministic rating replays and live ingestions from racing
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${RATING_REPLAY_ADVISORY_LOCK_KEY})`,
  );

    // 1. Clear existing ratings & history for (gametype, seasonId) across all regions
    await tx
      .delete(ratingHistory)
      .where(
        and(
          eq(ratingHistory.gametype, gametype),
          eq(ratingHistory.seasonId, seasonId),
        ),
      );

    await tx
      .delete(playerRatings)
      .where(
        and(
          eq(playerRatings.gametype, gametype),
          eq(playerRatings.seasonId, seasonId),
        ),
      );

    // 2. Fetch active registered maps for this gametype and all ranked matches ordered by ended_at ASC, id ASC
    const registeredMapRows = await tx
      .select({ slug: maps.slug })
      .from(maps)
      .where(
        and(
          eq(maps.isActive, true),
          sql`${gametype} = ANY(${maps.gametypes})`,
        ),
      );

    const rankedMatchesWhere = and(
      eq(matches.isRanked, true),
      eq(matches.isHidden, false),
      eq(matches.gametype, gametype),
    );

    const rankedMatches = await tx
      .select({
        id: matches.id,
        matchUuid: matches.matchUuid,
        region: matches.region,
        gametype: matches.gametype,
        mapName: matches.mapName,
        endedAt: matches.endedAt,
        winnerTeam: matches.winnerTeam,
      })
      .from(matches)
      .where(rankedMatchesWhere)
      .orderBy(asc(matches.endedAt), asc(matches.id));

    const registeredMaps = new Set(
      registeredMapRows.map((m) => normalizeMapSlug(m.slug)),
    );

    const participantsByMatch = new Map<number, MatchParticipant[]>();
    const matchCountByRegion = new Map<string, number>();

    for (const match of rankedMatches) {
      matchCountByRegion.set(
        match.region,
        (matchCountByRegion.get(match.region) ?? 0) + 1,
      );
    }

    if (rankedMatches.length > 0) {
      const rankedMatchIdsSubquery = tx
        .select({ id: matches.id })
        .from(matches)
        .where(rankedMatchesWhere);

      const allParticipants = await tx
        .select()
        .from(matchParticipants)
        .where(inArray(matchParticipants.matchId, rankedMatchIdsSubquery))
        .orderBy(asc(matchParticipants.teamIndex), asc(matchParticipants.id));

      for (const participant of allParticipants) {
        const list = participantsByMatch.get(participant.matchId);
        if (list) {
          list.push(participant);
        } else {
          participantsByMatch.set(participant.matchId, [participant]);
        }
      }
    }

    // 3. Replay chronologically in memory and batch-insert into PostgreSQL
    interface ScopedReplayState {
      steamId: string;
      region: string;
      mapName: string;
      mu: number;
      sigma: number;
      ordinal: number;
      displayRating: number;
      peakDisplayRating: number;
      matchesPlayed: number;
      wins: number;
      losses: number;
      draws: number;
      isProvisional: boolean;
      lastMatchAt: Date;
    }

    const stateByRegionAndScope = new Map<
      string,
      Map<string, ScopedReplayState>
    >();
    const historyToInsert: NewRatingHistory[] = [];

    const getScopeMap = (
      region: string,
      mapScope: string,
    ): Map<string, ScopedReplayState> => {
      const key = `${region}:${mapScope}`;
      let map = stateByRegionAndScope.get(key);
      if (!map) {
        map = new Map<string, ScopedReplayState>();
        stateByRegionAndScope.set(key, map);
      }
      return map;
    };

    const applyScope = (
      matchId: number,
      matchGametype: string,
      matchRegion: string,
      mapScope: string,
      endedAt: Date,
      winnerTeam: number | null,
      team0SteamId: string,
      team1SteamId: string,
      team0Index: number,
      team1Index: number,
    ): void => {
      const scopeMap = getScopeMap(matchRegion, mapScope);
      const provisionalThreshold = getProvisionalMatchThreshold(mapScope);
      const existingA = scopeMap.get(team0SteamId);
      const existingB = scopeMap.get(team1SteamId);

      const toBefore = (existing: ScopedReplayState | undefined) => {
        if (existing) {
          return {
            input: {
              mu: existing.mu,
              sigma: existing.sigma,
              matchesPlayed: existing.matchesPlayed,
              lastMatchAt: existing.lastMatchAt,
            } satisfies PlayerRatingInput,
            displayBefore: existing.displayRating,
            wins: existing.wins,
            losses: existing.losses,
            draws: existing.draws,
          };
        }
        const initial = createInitialPlayerRating();
        return {
          input: initial,
          displayBefore: toDisplayRating(initial.mu, initial.sigma),
          wins: 0,
          losses: 0,
          draws: 0,
        };
      };

      const stateA = toBefore(existingA);
      const stateB = toBefore(existingB);
      const outcome = resolveDuelOutcome(winnerTeam, team0Index, team1Index);
      const rated = rateDuelMatch(stateA.input, stateB.input, outcome, {
        provisionalThreshold,
        matchEndedAt: endedAt,
      });

      const recordUpdate = (
        steamId: string,
        existing: ScopedReplayState | undefined,
        before: PlayerRatingInput,
        displayBefore: number,
        after: PlayerRatingUpdate,
        wins: number,
        losses: number,
        draws: number,
      ) => {
        const peakDisplayRating = existing
          ? Math.max(existing.peakDisplayRating, after.displayRating)
          : after.displayRating;
        scopeMap.set(steamId, {
          steamId,
          region: matchRegion,
          mapName: mapScope,
          mu: after.mu,
          sigma: after.sigma,
          ordinal: after.ordinal,
          displayRating: after.displayRating,
          peakDisplayRating,
          matchesPlayed: after.matchesPlayed,
          wins,
          losses,
          draws,
          isProvisional: after.isProvisional,
          lastMatchAt: endedAt,
        });
        historyToInsert.push({
          matchId,
          steamId,
          gametype: matchGametype,
          seasonId,
          region: matchRegion,
          mapName: mapScope,
          muBefore: before.mu,
          sigmaBefore: before.sigma,
          muAfter: after.mu,
          sigmaAfter: after.sigma,
          displayBefore,
          displayAfter: after.displayRating,
          displayDelta: after.displayDelta,
          recordedAt: endedAt,
        });
      };

      recordUpdate(
        team0SteamId,
        existingA,
        stateA.input,
        stateA.displayBefore,
        rated.playerA,
        stateA.wins + (outcome === "team0_win" ? 1 : 0),
        stateA.losses + (outcome === "team1_win" ? 1 : 0),
        stateA.draws + (outcome === "draw" ? 1 : 0),
      );
      recordUpdate(
        team1SteamId,
        existingB,
        stateB.input,
        stateB.displayBefore,
        rated.playerB,
        stateB.wins + (outcome === "team1_win" ? 1 : 0),
        stateB.losses + (outcome === "team0_win" ? 1 : 0),
        stateB.draws + (outcome === "draw" ? 1 : 0),
      );
    };

    for (const match of rankedMatches) {
      const participants = participantsByMatch.get(match.id) ?? [];
      if (participants.length !== 2) {
        throw new Error(
          `Ranked duel match id=${match.id} (${match.matchUuid}) expected 2 participants, found ${participants.length}`,
        );
      }

      const [player0, player1] = participants;
      if (
        !player0 ||
        !player1 ||
        player0.steamId === null ||
        player1.steamId === null
      ) {
        throw new Error(
          `Ranked duel match id=${match.id} (${match.matchUuid}) has missing SteamID64 on participant`,
        );
      }

      const normalizedMap = normalizeMapSlug(match.mapName);
      const isMapRegistered =
        Boolean(normalizedMap) &&
        normalizedMap !== ALL_MAPS_SCOPE &&
        registeredMaps.has(normalizedMap);

      applyScope(
        match.id,
        match.gametype,
        match.region,
        ALL_MAPS_SCOPE,
        match.endedAt,
        match.winnerTeam,
        player0.steamId,
        player1.steamId,
        player0.teamIndex,
        player1.teamIndex,
      );

      if (isMapRegistered) {
        applyScope(
          match.id,
          match.gametype,
          match.region,
          normalizedMap,
          match.endedAt,
          match.winnerTeam,
          player0.steamId,
          player1.steamId,
          player0.teamIndex,
          player1.teamIndex,
        );
      }
    }

    const now = new Date();
    const ratingsToInsert: NewPlayerRating[] = [];
    for (const scopeMap of stateByRegionAndScope.values()) {
      for (const entry of scopeMap.values()) {
        ratingsToInsert.push({
          steamId: entry.steamId,
          gametype,
          seasonId,
          region: entry.region,
          mapName: entry.mapName,
          mu: entry.mu,
          sigma: entry.sigma,
          ordinal: entry.ordinal,
          displayRating: entry.displayRating,
          peakDisplayRating: entry.peakDisplayRating,
          matchesPlayed: entry.matchesPlayed,
          wins: entry.wins,
          losses: entry.losses,
          draws: entry.draws,
          isProvisional: entry.isProvisional,
          lastMatchAt: entry.lastMatchAt,
          updatedAt: now,
        });
      }
    }

    for (let i = 0; i < ratingsToInsert.length; i += REPLAY_INSERT_CHUNK_SIZE) {
      await tx
        .insert(playerRatings)
        .values(ratingsToInsert.slice(i, i + REPLAY_INSERT_CHUNK_SIZE));
    }

    for (let i = 0; i < historyToInsert.length; i += REPLAY_INSERT_CHUNK_SIZE) {
      await tx
        .insert(ratingHistory)
        .values(historyToInsert.slice(i, i + REPLAY_INSERT_CHUNK_SIZE));
    }

    const ratingHistoryRows = historyToInsert.length;

    // 3b. Rebuild career achievements & XP deterministically inside the same transaction
    await recalculateAchievementsTx(tx, { gametype, seasonId });
    await recalculateXpTx(tx, { gametype, seasonId });

    // 4. Gather per-region overall summary stats and top 5 ratings, plus total map rating entries
    const allRatings = await tx
      .select({
        region: playerRatings.region,
        mapName: playerRatings.mapName,
        steamId: playerRatings.steamId,
        latestName: players.latestName,
        displayRating: playerRatings.displayRating,
        peakDisplayRating: playerRatings.peakDisplayRating,
        mu: playerRatings.mu,
        sigma: playerRatings.sigma,
        matchesPlayed: playerRatings.matchesPlayed,
        wins: playerRatings.wins,
        losses: playerRatings.losses,
        draws: playerRatings.draws,
        isProvisional: playerRatings.isProvisional,
      })
      .from(playerRatings)
      .innerJoin(players, eq(playerRatings.steamId, players.steamId))
      .where(
        and(
          eq(playerRatings.gametype, gametype),
          eq(playerRatings.seasonId, seasonId),
        ),
      )
      .orderBy(
        asc(playerRatings.region),
        desc(playerRatings.displayRating),
        asc(playerRatings.steamId),
      );

    const overallRatings = allRatings.filter(
      (row) => row.mapName === ALL_MAPS_SCOPE,
    );
    const mapRatingsCount = allRatings.length - overallRatings.length;

    const ratingsByRegion = new Map<string, RatedPlayerSummary[]>();
    for (const row of overallRatings) {
      const list = ratingsByRegion.get(row.region);
      if (list) {
        list.push(row);
      } else {
        ratingsByRegion.set(row.region, [row]);
      }
    }

    const regionOrder = (r: string): number => {
      const idx = (REGIONS as readonly string[]).indexOf(r);
      return idx === -1 ? REGIONS.length : idx;
    };

    const activeRegions = [...new Set([...matchCountByRegion.keys(), ...ratingsByRegion.keys()])].sort(
      (a, b) => regionOrder(a) - regionOrder(b) || a.localeCompare(b),
    );

    const regions: RegionalRecalculateSummary[] = activeRegions.map((region) => {
      const regionalRatings = ratingsByRegion.get(region) ?? [];
      return {
        region,
        matchesReplayed: matchCountByRegion.get(region) ?? 0,
        playersRated: regionalRatings.length,
        topRatings: regionalRatings.slice(0, 5),
      };
    });

    const sortedOverallTop = [...overallRatings]
      .sort(
        (a, b) =>
          b.displayRating - a.displayRating ||
          a.steamId.localeCompare(b.steamId),
      )
      .slice(0, 5);

    return {
      gametype,
      seasonId,
      matchesReplayed: rankedMatches.length,
      playersRated: allRatings.length,
      overallPlayersRated: overallRatings.length,
      mapRatingsCount,
      ratingHistoryRows,
      regions,
      topRatings: sortedOverallTop,
    };
}

/**
 * Rebuilds `player_ratings` and `rating_history` for a `(gametype, seasonId)`
 * from scratch inside a single PostgreSQL transaction by replaying all ranked
 * matches strictly ordered by `ended_at ASC, id ASC`, isolated per `match.region`.
 */
export async function recalculateRatings(
  db: Database,
  options: RecalculateOptions = {},
): Promise<RecalculateResult> {
  const gametype = options.gametype ?? "duel";
  const seasonId = options.seasonId ?? DEFAULT_SEASON_ID;

  if (gametype !== "duel") {
    throw new Error(
      `Unsupported gametype "${gametype}". Phase 1 replay currently supports "duel" only.`,
    );
  }

  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = '120000'`);
    return recalculateRatingsTx(tx, { gametype, seasonId });
  });

  invalidateRatingsSnapshotCache();
  return result;
}

async function main(): Promise<void> {
  loadWorkspaceEnv();
  const { gametype, seasonId } = parseRecalculateArgs(process.argv.slice(2));
  const { db, close } = createDb(undefined, { statement_timeout: 120_000 });

  try {
    const result = await recalculateRatings(db, { gametype, seasonId });

    console.log(
      `Recalculated regional ratings for gametype="${result.gametype}", season="${result.seasonId}"`,
    );
    console.log(
      `Matches replayed: ${result.matchesReplayed} | Overall rating entries: ${result.overallPlayersRated} | Map rating entries: ${result.mapRatingsCount} | Rating history rows: ${result.ratingHistoryRows} | Active regions: ${result.regions.length}`,
    );

    for (const regional of result.regions) {
      console.log(
        `\n[${getRegionLabel(regional.region)}] (${regional.region}) — ${regional.matchesReplayed} ranked matches, ${regional.playersRated} rated players:`,
      );
      regional.topRatings.forEach((player, index) => {
        const provisionalTag = player.isProvisional ? " [provisional]" : "";
        console.log(
          `  ${index + 1}. ${player.latestName} (${player.steamId}) — ${player.displayRating} (peak ${player.peakDisplayRating}, mu=${player.mu.toFixed(4)}, sigma=${player.sigma.toFixed(4)}, ${player.wins}W-${player.losses}L-${player.draws}D, ${player.matchesPlayed} played)${provisionalTag}`,
        );
      });
    }
  } finally {
    await close();
  }
}

if (isMainModule(import.meta.url)) {
  main()
    .then(() => {
      process.exit(0);
    })
    .catch((err: unknown) => {
      console.error("Failed to recalculate ratings:", err);
      process.exit(1);
    });
}
