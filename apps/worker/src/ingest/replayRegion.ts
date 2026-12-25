import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { normalizeMapSlug } from "@warfork-ranked/shared";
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

export interface RecalculateRegionRatingsParams {
  gametype: string;
  seasonId: string;
  region: string;
  targetMatchId?: number;
}

export interface RecalculateRegionRatingsResult {
  matchesReplayed: number;
  targetResult: DualScopeDuelRatingResult | null;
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

  let targetResult: DualScopeDuelRatingResult | null = null;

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

    const dual = await applyDuelMatchRatingsForScopes(tx, {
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

    if (targetMatchId !== undefined && match.id === targetMatchId) {
      targetResult = dual;
    }
  }

  return {
    matchesReplayed: rankedMatches.length,
    targetResult,
  };
}
