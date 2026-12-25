import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  ALL_MAPS_SCOPE,
  createInitialPlayerRating,
  getProvisionalMatchThreshold,
  normalizeMapSlug,
  rateDuelMatch,
  toDisplayRating,
  type PlayerRatingInput,
  type PlayerRatingUpdate,
} from "@warfork-ranked/shared";
import {
  maps,
  matches,
  matchParticipants,
  playerBans,
  playerRatings,
  ratingHistory,
  type MatchParticipant,
  type NewPlayerRating,
  type NewRatingHistory,
} from "@warfork-ranked/db";
import {
  applyDuelMatchRatingsForScopes,
  resolveDuelOutcome,
  type AppliedPlayerRating,
  type ApplyDuelRatingResult,
  type DbTransaction,
  type DualScopeDuelRatingResult,
} from "./applyDuelRating.js";
import {
  computeLeaderboardRankMap,
  queryLeaderboardRanksForScope,
  type RankablePlayerRow,
} from "./ranks.js";

const REPLAY_INSERT_CHUNK_SIZE = 500;

interface InMemoryReplayPlayerState {
  steamId: string;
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

export interface RecalculateRegionRatingsParams {
  gametype: string;
  seasonId: string;
  region: string;
  targetMatchId?: number;
  captureTargetRanksBefore?: boolean;
  captureTargetRanksAfter?: boolean;
  applyMatchRatingsFn?: typeof applyDuelMatchRatingsForScopes;
  queryRanksFn?: typeof queryLeaderboardRanksForScope;
}

export interface RecalculateRegionRatingsResult {
  matchesReplayed: number;
  targetResult: DualScopeDuelRatingResult | null;
  targetRanksBeforeOverall: Map<string, number>;
  targetRanksBeforeMap: Map<string, number>;
  targetRanksAfterOverall: Map<string, number>;
  targetRanksAfterMap: Map<string, number>;
}

/**
 * Replays all ranked, non-hidden matches strictly for a single
 * `(gametype, seasonId, region)` ordered by `ended_at ASC, id ASC` inside an
 * existing transaction that already holds the exclusive per-region (or global)
 * advisory lock. Guarantees bit-for-bit parity with `rating:recalculate` when
 * matches arrive out of chronological order.
 */
export async function recalculateRegionRatingsTx(
  tx: DbTransaction,
  params: RecalculateRegionRatingsParams,
): Promise<RecalculateRegionRatingsResult> {
  const { gametype, seasonId, region, targetMatchId } = params;

  await tx
    .delete(ratingHistory)
    .where(
      and(
        eq(ratingHistory.gametype, gametype),
        eq(ratingHistory.seasonId, seasonId),
        eq(ratingHistory.region, region),
      ),
    );

  await tx
    .delete(playerRatings)
    .where(
      and(
        eq(playerRatings.gametype, gametype),
        eq(playerRatings.seasonId, seasonId),
        eq(playerRatings.region, region),
      ),
    );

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
    eq(matches.region, region),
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

  let targetResult: DualScopeDuelRatingResult | null = null;
  let targetRanksBeforeOverall = new Map<string, number>();
  let targetRanksBeforeMap = new Map<string, number>();
  let targetRanksAfterOverall = new Map<string, number>();
  let targetRanksAfterMap = new Map<string, number>();

  // Custom callback path (used when unit tests inject custom rating/rank callbacks)
  if (
    params.applyMatchRatingsFn !== undefined ||
    params.queryRanksFn !== undefined
  ) {
    const applyRatings =
      params.applyMatchRatingsFn ?? applyDuelMatchRatingsForScopes;
    const queryRanks = params.queryRanksFn ?? queryLeaderboardRanksForScope;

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
      const isMapRegistered = registeredMaps.has(normalizedMap);
      const isTarget = targetMatchId !== undefined && match.id === targetMatchId;
      const targetSteamIds = isTarget ? [player0.steamId, player1.steamId] : [];

      if (isTarget && params.captureTargetRanksBefore) {
        targetRanksBeforeOverall = await queryRanks(tx, {
          gametype: match.gametype,
          seasonId,
          region: match.region,
          mapName: ALL_MAPS_SCOPE,
          steamIds: targetSteamIds,
        });
        targetRanksBeforeMap = isMapRegistered
          ? await queryRanks(tx, {
              gametype: match.gametype,
              seasonId,
              region: match.region,
              mapName: normalizedMap,
              steamIds: targetSteamIds,
            })
          : new Map<string, number>();
      }

      const dual = await applyRatings(tx, {
        matchId: match.id,
        gametype: match.gametype,
        region: match.region,
        matchMapName: normalizedMap,
        isMapRegistered,
        seasonId,
        endedAt: match.endedAt,
        winnerTeam: match.winnerTeam,
        team0SteamId: player0.steamId,
        team1SteamId: player1.steamId,
        team0Index: player0.teamIndex,
        team1Index: player1.teamIndex,
      });

      if (isTarget) {
        targetResult = dual;
        if (params.captureTargetRanksAfter) {
          targetRanksAfterOverall = await queryRanks(tx, {
            gametype: match.gametype,
            seasonId,
            region: match.region,
            mapName: ALL_MAPS_SCOPE,
            steamIds: targetSteamIds,
          });
          targetRanksAfterMap =
            dual.map !== null
              ? await queryRanks(tx, {
                  gametype: match.gametype,
                  seasonId,
                  region: match.region,
                  mapName: normalizedMap,
                  steamIds: targetSteamIds,
                })
              : new Map<string, number>();
        }
      }
    }

    return {
      matchesReplayed: rankedMatches.length,
      targetResult,
      targetRanksBeforeOverall,
      targetRanksBeforeMap,
      targetRanksAfterOverall,
      targetRanksAfterMap,
    };
  }

  // Production fast in-memory batch replay (constant SQL queries instead of 8N round-trips)
  const needsRankCapture = Boolean(
    targetMatchId !== undefined &&
      (params.captureTargetRanksBefore || params.captureTargetRanksAfter),
  );
  const bannedSteamIds = new Set<string>();
  if (needsRankCapture && rankedMatches.length > 0) {
    const banRows = await tx
      .select({ steamId: playerBans.steamId })
      .from(playerBans)
      .where(
        and(
          isNull(playerBans.revokedAt),
          or(
            isNull(playerBans.expiresAt),
            sql`${playerBans.expiresAt} > NOW()`,
          ),
        ),
      );
    for (const row of banRows) {
      bannedSteamIds.add(row.steamId);
    }
  }

  const stateByScope = new Map<string, Map<string, InMemoryReplayPlayerState>>();
  const historyToInsert: NewRatingHistory[] = [];

  const getScopeStateMap = (
    mapScope: string,
  ): Map<string, InMemoryReplayPlayerState> => {
    let map = stateByScope.get(mapScope);
    if (!map) {
      map = new Map<string, InMemoryReplayPlayerState>();
      stateByScope.set(mapScope, map);
    }
    return map;
  };

  const computeScopedRanksForTargets = (
    mapScope: string,
    steamIds: readonly string[],
  ): Map<string, number> => {
    const scopeMap = stateByScope.get(mapScope);
    if (!scopeMap || steamIds.length === 0) {
      return new Map<string, number>();
    }
    const rankable: RankablePlayerRow[] = [];
    for (const entry of scopeMap.values()) {
      if (!bannedSteamIds.has(entry.steamId)) {
        rankable.push({
          steamId: entry.steamId,
          displayRating: entry.displayRating,
          wins: entry.wins,
          isProvisional: entry.isProvisional,
        });
      }
    }
    const allRanks = computeLeaderboardRankMap(rankable);
    const filtered = new Map<string, number>();
    for (const sid of steamIds) {
      const r = allRanks.get(sid);
      if (r !== undefined) {
        filtered.set(sid, r);
      }
    }
    return filtered;
  };

  const applyScopeInMemory = (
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
  ): ApplyDuelRatingResult => {
    const scopeMap = getScopeStateMap(mapScope);
    const provisionalThreshold = getProvisionalMatchThreshold(mapScope);
    const existingA = scopeMap.get(team0SteamId);
    const existingB = scopeMap.get(team1SteamId);

    const toBefore = (existing: InMemoryReplayPlayerState | undefined) => {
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

    const buildApplied = (
      steamId: string,
      existing: InMemoryReplayPlayerState | undefined,
      before: PlayerRatingInput,
      displayBefore: number,
      after: PlayerRatingUpdate,
      wins: number,
      losses: number,
      draws: number,
    ): AppliedPlayerRating => {
      const peakDisplayRating = existing
        ? Math.max(existing.peakDisplayRating, after.displayRating)
        : after.displayRating;
      scopeMap.set(steamId, {
        steamId,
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
      return {
        steamId,
        before,
        displayBefore,
        after,
        peakDisplayRating,
        wins,
        losses,
        draws,
      };
    };

    const playerA = buildApplied(
      team0SteamId,
      existingA,
      stateA.input,
      stateA.displayBefore,
      rated.playerA,
      stateA.wins + (outcome === "team0_win" ? 1 : 0),
      stateA.losses + (outcome === "team1_win" ? 1 : 0),
      stateA.draws + (outcome === "draw" ? 1 : 0),
    );
    const playerB = buildApplied(
      team1SteamId,
      existingB,
      stateB.input,
      stateB.displayBefore,
      rated.playerB,
      stateB.wins + (outcome === "team1_win" ? 1 : 0),
      stateB.losses + (outcome === "team0_win" ? 1 : 0),
      stateB.draws + (outcome === "draw" ? 1 : 0),
    );

    return { outcome, playerA, playerB };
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
    const isTarget = targetMatchId !== undefined && match.id === targetMatchId;
    const targetSteamIds = isTarget ? [player0.steamId, player1.steamId] : [];

    if (isTarget && params.captureTargetRanksBefore) {
      targetRanksBeforeOverall = computeScopedRanksForTargets(
        ALL_MAPS_SCOPE,
        targetSteamIds,
      );
      targetRanksBeforeMap = isMapRegistered
        ? computeScopedRanksForTargets(normalizedMap, targetSteamIds)
        : new Map<string, number>();
    }

    const overall = applyScopeInMemory(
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
    const map = isMapRegistered
      ? applyScopeInMemory(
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
        )
      : null;

    if (isTarget) {
      targetResult = { overall, map };
      if (params.captureTargetRanksAfter) {
        targetRanksAfterOverall = computeScopedRanksForTargets(
          ALL_MAPS_SCOPE,
          targetSteamIds,
        );
        targetRanksAfterMap =
          map !== null
            ? computeScopedRanksForTargets(normalizedMap, targetSteamIds)
            : new Map<string, number>();
      }
    }
  }

  const now = new Date();
  const ratingsToInsert: NewPlayerRating[] = [];
  for (const [mapScope, scopeMap] of stateByScope.entries()) {
    for (const entry of scopeMap.values()) {
      ratingsToInsert.push({
        steamId: entry.steamId,
        gametype,
        seasonId,
        region,
        mapName: mapScope,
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

  return {
    matchesReplayed: rankedMatches.length,
    targetResult,
    targetRanksBeforeOverall,
    targetRanksBeforeMap,
    targetRanksAfterOverall,
    targetRanksAfterMap,
  };
}
