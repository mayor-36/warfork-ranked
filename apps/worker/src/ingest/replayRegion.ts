import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { ALL_MAPS_SCOPE, normalizeMapSlug } from "@warfork-ranked/shared";
import {
  maps,
  matches,
  matchParticipants,
  playerRatings,
  ratingHistory,
  type MatchParticipant,
} from "@warfork-ranked/db";
import {
  applyDuelMatchRatingsForScopes,
  type DbTransaction,
  type DualScopeDuelRatingResult,
} from "./applyDuelRating.js";
import { queryLeaderboardRanksForScope } from "./ranks.js";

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

  const [registeredMapRows, rankedMatches] = await Promise.all([
    tx
      .select({ slug: maps.slug })
      .from(maps)
      .where(
        and(
          eq(maps.isActive, true),
          sql`${gametype} = ANY(${maps.gametypes})`,
        ),
      ),
    tx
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
      .where(
        and(
          eq(matches.isRanked, true),
          eq(matches.isHidden, false),
          eq(matches.gametype, gametype),
          eq(matches.region, region),
        ),
      )
      .orderBy(asc(matches.endedAt), asc(matches.id)),
  ]);

  const registeredMaps = new Set(
    registeredMapRows.map((m) => normalizeMapSlug(m.slug)),
  );

  const matchIds = rankedMatches.map((m) => m.id);
  const participantsByMatch = new Map<number, MatchParticipant[]>();

  if (matchIds.length > 0) {
    const allParticipants = await tx
      .select()
      .from(matchParticipants)
      .where(inArray(matchParticipants.matchId, matchIds))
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

  const applyRatings =
    params.applyMatchRatingsFn ?? applyDuelMatchRatingsForScopes;
  const queryRanks = params.queryRanksFn ?? queryLeaderboardRanksForScope;

  let targetResult: DualScopeDuelRatingResult | null = null;
  let targetRanksBeforeOverall = new Map<string, number>();
  let targetRanksBeforeMap = new Map<string, number>();
  let targetRanksAfterOverall = new Map<string, number>();
  let targetRanksAfterMap = new Map<string, number>();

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
      [targetRanksBeforeOverall, targetRanksBeforeMap] = await Promise.all([
        queryRanks(tx, {
          gametype: match.gametype,
          seasonId,
          region: match.region,
          mapName: ALL_MAPS_SCOPE,
          steamIds: targetSteamIds,
        }),
        isMapRegistered
          ? queryRanks(tx, {
              gametype: match.gametype,
              seasonId,
              region: match.region,
              mapName: normalizedMap,
              steamIds: targetSteamIds,
            })
          : Promise.resolve(new Map<string, number>()),
      ]);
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
        [targetRanksAfterOverall, targetRanksAfterMap] = await Promise.all([
          queryRanks(tx, {
            gametype: match.gametype,
            seasonId,
            region: match.region,
            mapName: ALL_MAPS_SCOPE,
            steamIds: targetSteamIds,
          }),
          dual.map !== null
            ? queryRanks(tx, {
                gametype: match.gametype,
                seasonId,
                region: match.region,
                mapName: normalizedMap,
                steamIds: targetSteamIds,
              })
            : Promise.resolve(new Map<string, number>()),
        ]);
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
