import { and, asc, eq, inArray, ne, or, sql } from "drizzle-orm";
import {
  ALL_MAPS_SCOPE,
  createInitialPlayerRating,
  evaluatePlayerMatchAchievements,
  getAchievementById,
  getProvisionalMatchThreshold,
  normalizeMapSlug,
  rateDuelMatch,
  toDisplayRating,
  type AchievementCategory,
  type AchievementPlayerMatchSnapshot,
  type AchievementTier,
  type AchievementUnlockCandidate,
  type PlayerHighlights,
  type PlayerItems,
  type PlayerWeapons,
} from "@warfork-ranked/shared";
import {
  maps,
  matches,
  matchParticipants,
  playerAchievements,
  playerRatings,
  type Database,
  type MatchParticipant,
  type NewPlayerAchievement,
} from "@warfork-ranked/db";
import {
  DEFAULT_SEASON_ID,
  RATING_REPLAY_ADVISORY_LOCK_KEY,
  resolveDuelOutcome,
  type ApplyDuelRatingResult,
  type DbTransaction,
} from "./applyDuelRating.js";
import { computeLeaderboardRankMap } from "./ranks.js";

export interface UnlockedMatchAchievement {
  steamId: string;
  rawName: string;
  cleanName: string;
  id: string;
  name: string;
  tier: AchievementTier;
  category: AchievementCategory;
  detail: string;
}

export interface EvaluateMatchAchievementsParams {
  matchId: number;
  gametype: string;
  seasonId?: string;
  region: string;
  mapName: string;
  isMapRegistered: boolean;
  endedAt: Date;
  durationSeconds: number;
  overtimeSeconds: number;
  forfeit: boolean;
  winnerTeam: number | null;
  player0: AchievementPlayerMatchSnapshot & { rawName: string; cleanName: string };
  player1: AchievementPlayerMatchSnapshot & { rawName: string; cleanName: string };
  overallRatingResult: ApplyDuelRatingResult;
  mapRatingResult: ApplyDuelRatingResult | null;
  ranksAfterOverall: ReadonlyMap<string, number>;
  ranksAfterMap: ReadonlyMap<string, number>;
}

interface CareerStatsResult {
  totalRankedMatches: number;
  currentWinStreak: number;
  previousLossStreak: number;
  headToHeadMatches: number;
  previousConsecutiveLossesToOpp: number;
  overtimeLosses: number;
  nightOwlMatches: number;
  distinctCleanNames: number;
  firstBloodCount: number;
}

function isNightOwlUtc(endedAt: Date): boolean {
  const hour = endedAt.getUTCHours();
  return hour >= 2 && hour <= 4;
}

async function queryPlayerCareerStatsAtMatch(
  tx: DbTransaction,
  params: {
    steamId: string;
    opponentSteamId: string;
    gametype: string;
    currentMatchId: number;
    currentEndedAt: Date;
  },
): Promise<CareerStatsResult> {
  const myMatchRows = await tx
    .select({
      matchId: matches.id,
      endedAt: matches.endedAt,
      overtimeSeconds: matches.overtimeSeconds,
      winnerTeam: matches.winnerTeam,
      teamIndex: matchParticipants.teamIndex,
      nameClean: matchParticipants.nameClean,
      highlightsJson: matchParticipants.highlightsJson,
    })
    .from(matchParticipants)
    .innerJoin(matches, eq(matchParticipants.matchId, matches.id))
    .where(
      and(
        eq(matchParticipants.steamId, params.steamId),
        eq(matches.gametype, params.gametype),
        eq(matches.isRanked, true),
        eq(matches.isHidden, false),
        or(
          sql`${matches.endedAt} < ${params.currentEndedAt}`,
          and(
            eq(matches.endedAt, params.currentEndedAt),
            sql`${matches.id} <= ${params.currentMatchId}`,
          ),
        ),
      ),
    )
    .orderBy(asc(matches.endedAt), asc(matches.id));

  if (myMatchRows.length === 0) {
    return {
      totalRankedMatches: 0,
      currentWinStreak: 0,
      previousLossStreak: 0,
      headToHeadMatches: 0,
      previousConsecutiveLossesToOpp: 0,
      overtimeLosses: 0,
      nightOwlMatches: 0,
      distinctCleanNames: 0,
      firstBloodCount: 0,
    };
  }

  const matchIds = myMatchRows.map((r) => r.matchId);
  const oppByMatchId = new Map<number, string | null>();
  for (let i = 0; i < matchIds.length; i += 5_000) {
    const chunk = matchIds.slice(i, i + 5_000);
    const chunkParticipants = await tx
      .select({
        matchId: matchParticipants.matchId,
        steamId: matchParticipants.steamId,
        teamIndex: matchParticipants.teamIndex,
      })
      .from(matchParticipants)
      .where(inArray(matchParticipants.matchId, chunk));

    for (const row of chunkParticipants) {
      if (row.steamId !== params.steamId) {
        oppByMatchId.set(row.matchId, row.steamId);
      }
    }
  }

  let currentWinStreak = 0;
  let currentLossStreak = 0;
  let previousLossStreak = 0;
  let headToHeadMatches = 0;
  let h2hLossStreak = 0;
  let previousConsecutiveLossesToOpp = 0;
  let overtimeLosses = 0;
  let nightOwlMatches = 0;
  const cleanNames = new Set<string>();
  let firstBloodCount = 0;

  for (let i = 0; i < myMatchRows.length; i++) {
    const row = myMatchRows[i]!;
    const isCurrent = row.matchId === params.currentMatchId;
    const oppSteamId = oppByMatchId.get(row.matchId) ?? null;
    const won = row.winnerTeam !== null && row.winnerTeam === row.teamIndex;
    const lost = row.winnerTeam !== null && row.winnerTeam !== row.teamIndex;

    if (isCurrent) {
      previousLossStreak = currentLossStreak;
      previousConsecutiveLossesToOpp = h2hLossStreak;
    }

    if (won) {
      currentWinStreak += 1;
      currentLossStreak = 0;
    } else if (lost) {
      currentWinStreak = 0;
      currentLossStreak += 1;
    } else {
      currentWinStreak = 0;
      currentLossStreak = 0;
    }

    if (oppSteamId === params.opponentSteamId) {
      headToHeadMatches += 1;
      if (won) {
        h2hLossStreak = 0;
      } else if (lost) {
        h2hLossStreak += 1;
      } else {
        h2hLossStreak = 0;
      }
    }

    if (lost && row.overtimeSeconds > 0) {
      overtimeLosses += 1;
    }
    if (isNightOwlUtc(row.endedAt)) {
      nightOwlMatches += 1;
    }
    if (row.nameClean) {
      cleanNames.add(row.nameClean);
    }
    if (row.highlightsJson?.firstBlood) {
      firstBloodCount += 1;
    }
  }

  return {
    totalRankedMatches: myMatchRows.length,
    currentWinStreak,
    previousLossStreak,
    headToHeadMatches,
    previousConsecutiveLossesToOpp,
    overtimeLosses,
    nightOwlMatches,
    distinctCleanNames: cleanNames.size,
    firstBloodCount,
  };
}

/**
 * Evaluates and persists newly unlocked achievements for both Duel participants
 * inside the active `ingestMatch()` transaction.
 */
export async function evaluateAndPersistMatchAchievements(
  tx: DbTransaction,
  params: EvaluateMatchAchievementsParams,
): Promise<UnlockedMatchAchievement[]> {
  const seasonId = params.seasonId ?? DEFAULT_SEASON_ID;
  const normalizedMap = normalizeMapSlug(params.mapName);

  const [
    existingRows,
    regionCalibratedCountRows,
    mapCalibratedCountRows,
    p0CalibratedRegionsRows,
    p1CalibratedRegionsRows,
    p0CalibratedMapsRows,
    p1CalibratedMapsRows,
    p0Career,
    p1Career,
  ] = await Promise.all([
    tx
      .select({
        steamId: playerAchievements.steamId,
        achievementId: playerAchievements.achievementId,
      })
      .from(playerAchievements)
      .where(
        inArray(playerAchievements.steamId, [
          params.player0.steamId,
          params.player1.steamId,
        ]),
      ),
    tx
      .select({ count: sql<number>`count(*)::int` })
      .from(playerRatings)
      .where(
        and(
          eq(playerRatings.gametype, params.gametype),
          eq(playerRatings.seasonId, seasonId),
          eq(playerRatings.region, params.region),
          eq(playerRatings.mapName, ALL_MAPS_SCOPE),
          eq(playerRatings.isProvisional, false),
        ),
      ),
    params.isMapRegistered
      ? tx
          .select({ count: sql<number>`count(*)::int` })
          .from(playerRatings)
          .where(
            and(
              eq(playerRatings.gametype, params.gametype),
              eq(playerRatings.seasonId, seasonId),
              eq(playerRatings.region, params.region),
              eq(playerRatings.mapName, normalizedMap),
              eq(playerRatings.isProvisional, false),
            ),
          )
      : Promise.resolve([{ count: 0 }]),
    tx
      .select({ count: sql<number>`count(*)::int` })
      .from(playerRatings)
      .where(
        and(
          eq(playerRatings.steamId, params.player0.steamId),
          eq(playerRatings.gametype, params.gametype),
          eq(playerRatings.seasonId, seasonId),
          eq(playerRatings.mapName, ALL_MAPS_SCOPE),
          eq(playerRatings.isProvisional, false),
        ),
      ),
    tx
      .select({ count: sql<number>`count(*)::int` })
      .from(playerRatings)
      .where(
        and(
          eq(playerRatings.steamId, params.player1.steamId),
          eq(playerRatings.gametype, params.gametype),
          eq(playerRatings.seasonId, seasonId),
          eq(playerRatings.mapName, ALL_MAPS_SCOPE),
          eq(playerRatings.isProvisional, false),
        ),
      ),
    tx
      .select({ count: sql<number>`count(*)::int` })
      .from(playerRatings)
      .where(
        and(
          eq(playerRatings.steamId, params.player0.steamId),
          eq(playerRatings.gametype, params.gametype),
          eq(playerRatings.seasonId, seasonId),
          eq(playerRatings.region, params.region),
          ne(playerRatings.mapName, ALL_MAPS_SCOPE),
          eq(playerRatings.isProvisional, false),
        ),
      ),
    tx
      .select({ count: sql<number>`count(*)::int` })
      .from(playerRatings)
      .where(
        and(
          eq(playerRatings.steamId, params.player1.steamId),
          eq(playerRatings.gametype, params.gametype),
          eq(playerRatings.seasonId, seasonId),
          eq(playerRatings.region, params.region),
          ne(playerRatings.mapName, ALL_MAPS_SCOPE),
          eq(playerRatings.isProvisional, false),
        ),
      ),
    queryPlayerCareerStatsAtMatch(tx, {
      steamId: params.player0.steamId,
      opponentSteamId: params.player1.steamId,
      gametype: params.gametype,
      currentMatchId: params.matchId,
      currentEndedAt: params.endedAt,
    }),
    queryPlayerCareerStatsAtMatch(tx, {
      steamId: params.player1.steamId,
      opponentSteamId: params.player0.steamId,
      gametype: params.gametype,
      currentMatchId: params.matchId,
      currentEndedAt: params.endedAt,
    }),
  ]);

  const unlockedBySteam = new Map<string, Set<string>>();
  for (const row of existingRows) {
    let set = unlockedBySteam.get(row.steamId);
    if (!set) {
      set = new Set<string>();
      unlockedBySteam.set(row.steamId, set);
    }
    set.add(row.achievementId);
  }

  const calibratedPlayersInRegion = Number(regionCalibratedCountRows[0]?.count ?? 0);
  const calibratedPlayersOnMap = Number(mapCalibratedCountRows[0]?.count ?? 0);
  const overallThreshold = getProvisionalMatchThreshold(ALL_MAPS_SCOPE);

  const pairs = [
    {
      me: params.player0,
      opp: params.player1,
      myOverall: params.overallRatingResult.playerA,
      oppOverall: params.overallRatingResult.playerB,
      myMap: params.mapRatingResult?.playerA ?? null,
      career: p0Career,
      calibratedRegionsCount: Number(p0CalibratedRegionsRows[0]?.count ?? 0),
      calibratedMapsInRegionCount: Number(p0CalibratedMapsRows[0]?.count ?? 0),
    },
    {
      me: params.player1,
      opp: params.player0,
      myOverall: params.overallRatingResult.playerB,
      oppOverall: params.overallRatingResult.playerA,
      myMap: params.mapRatingResult?.playerB ?? null,
      career: p1Career,
      calibratedRegionsCount: Number(p1CalibratedRegionsRows[0]?.count ?? 0),
      calibratedMapsInRegionCount: Number(p1CalibratedMapsRows[0]?.count ?? 0),
    },
  ];

  const rowsToInsert: NewPlayerAchievement[] = [];
  const results: UnlockedMatchAchievement[] = [];

  for (const pair of pairs) {
    const won = params.winnerTeam !== null && params.winnerTeam === pair.me.teamIndex;
    const lost = params.winnerTeam !== null && params.winnerTeam !== pair.me.teamIndex;
    const existingSet = unlockedBySteam.get(pair.me.steamId) ?? new Set<string>();

    const candidates: AchievementUnlockCandidate[] = evaluatePlayerMatchAchievements({
      isRanked: true,
      forfeit: params.forfeit,
      durationSeconds: params.durationSeconds,
      overtimeSeconds: params.overtimeSeconds,
      endedAt: params.endedAt,
      won,
      lost,
      player: pair.me,
      opponent: pair.opp,
      alreadyUnlockedIds: existingSet,
      overallBefore: {
        displayRating: pair.myOverall.before.matchesPlayed === 0
          ? pair.myOverall.displayBefore
          : pair.myOverall.displayBefore,
        isProvisional: pair.myOverall.before.matchesPlayed < overallThreshold,
        matchesPlayed: pair.myOverall.before.matchesPlayed,
      },
      overallAfter: {
        displayRating: pair.myOverall.after.displayRating,
        isProvisional: pair.myOverall.after.isProvisional,
        matchesPlayed: pair.myOverall.after.matchesPlayed,
        rankAfter: params.ranksAfterOverall.get(pair.me.steamId) ?? null,
      },
      oppOverallBefore: {
        displayRating: pair.oppOverall.displayBefore,
        isProvisional: pair.oppOverall.before.matchesPlayed < overallThreshold,
        matchesPlayed: pair.oppOverall.before.matchesPlayed,
      },
      mapAfter: pair.myMap
        ? {
            displayRating: pair.myMap.after.displayRating,
            isProvisional: pair.myMap.after.isProvisional,
            matchesPlayed: pair.myMap.after.matchesPlayed,
            rankAfter: params.ranksAfterMap.get(pair.me.steamId) ?? null,
          }
        : null,
      calibratedPlayersInRegion,
      calibratedPlayersOnMap,
      calibratedRegionsCount: pair.calibratedRegionsCount,
      calibratedMapsInRegionCount: pair.calibratedMapsInRegionCount,
      currentWinStreak: pair.career.currentWinStreak,
      previousLossStreak: pair.career.previousLossStreak,
      totalRankedMatches: pair.career.totalRankedMatches,
      headToHeadMatches: pair.career.headToHeadMatches,
      previousConsecutiveLossesToOpp: pair.career.previousConsecutiveLossesToOpp,
      overtimeLosses: pair.career.overtimeLosses,
      nightOwlMatches: pair.career.nightOwlMatches,
      distinctCleanNames: pair.career.distinctCleanNames,
      firstBloodCount: pair.career.firstBloodCount,
    });

    for (const candidate of candidates) {
      const def = getAchievementById(candidate.achievementId);
      if (!def) {
        continue;
      }
      rowsToInsert.push({
        steamId: pair.me.steamId,
        achievementId: candidate.achievementId,
        matchId: params.matchId,
        unlockedAt: params.endedAt,
        detail: candidate.detail,
        contextJson: candidate.contextJson,
      });
      results.push({
        steamId: pair.me.steamId,
        rawName: pair.me.rawName,
        cleanName: pair.me.cleanName,
        id: def.id,
        name: def.name,
        tier: def.tier,
        category: def.category,
        detail: candidate.detail,
      });
    }
  }

  if (rowsToInsert.length > 0) {
    await tx
      .insert(playerAchievements)
      .values(rowsToInsert)
      .onConflictDoNothing({
        target: [playerAchievements.steamId, playerAchievements.achievementId],
      });
  }

  return results;
}

interface InMemoryScopeRating {
  steamId: string;
  mu: number;
  sigma: number;
  displayRating: number;
  matchesPlayed: number;
  wins: number;
  losses: number;
  draws: number;
  isProvisional: boolean;
  lastMatchAt: Date | null;
}

interface InMemoryCareerState {
  totalRankedMatches: number;
  currentWinStreak: number;
  currentLossStreak: number;
  overtimeLosses: number;
  nightOwlMatches: number;
  cleanNames: Set<string>;
  firstBloodCount: number;
  h2hMatches: Map<string, number>;
  h2hLossStreak: Map<string, number>;
  unlockedIds: Set<string>;
}

export interface RecalculateAchievementsResult {
  gametype: string;
  seasonId: string;
  matchesReplayed: number;
  achievementsUnlocked: number;
  playersWithAchievements: number;
}

function getOrCreateScopeRating(
  scopeMap: Map<string, InMemoryScopeRating>,
  steamId: string,
): InMemoryScopeRating {
  let row = scopeMap.get(steamId);
  if (!row) {
    const initial = createInitialPlayerRating();
    row = {
      steamId,
      mu: initial.mu,
      sigma: initial.sigma,
      displayRating: toDisplayRating(initial.mu, initial.sigma),
      matchesPlayed: 0,
      wins: 0,
      losses: 0,
      draws: 0,
      isProvisional: true,
      lastMatchAt: null,
    };
    scopeMap.set(steamId, row);
  }
  return row;
}

function getOrCreateCareerState(
  map: Map<string, InMemoryCareerState>,
  steamId: string,
): InMemoryCareerState {
  let state = map.get(steamId);
  if (!state) {
    state = {
      totalRankedMatches: 0,
      currentWinStreak: 0,
      currentLossStreak: 0,
      overtimeLosses: 0,
      nightOwlMatches: 0,
      cleanNames: new Set<string>(),
      firstBloodCount: 0,
      h2hMatches: new Map<string, number>(),
      h2hLossStreak: new Map<string, number>(),
      unlockedIds: new Set<string>(),
    };
    map.set(steamId, state);
  }
  return state;
}

function toParticipantSnapshot(
  p: MatchParticipant,
): AchievementPlayerMatchSnapshot {
  return {
    steamId: p.steamId!,
    teamIndex: p.teamIndex,
    score: p.score,
    frags: p.frags,
    deaths: p.deaths,
    suicides: p.suicides,
    damageGiven: p.damageGiven,
    damageTaken: p.damageTaken,
    items: (p.itemsJson ?? {}) as Partial<PlayerItems>,
    weapons: (p.weaponsJson ?? {}) as PlayerWeapons,
    highlights: (p.highlightsJson ?? null) as PlayerHighlights | null,
  };
}

/**
 * Deterministically rebuilds `player_achievements` from scratch inside an active
 * PostgreSQL transaction by replaying all ranked non-hidden Duel matches in
 * chronological order (`ended_at ASC, id ASC`).
 */
export async function recalculateAchievementsTx(
  tx: DbTransaction,
  options: { gametype?: string; seasonId?: string } = {},
): Promise<RecalculateAchievementsResult> {
  const gametype = options.gametype ?? "duel";
  const seasonId = options.seasonId ?? DEFAULT_SEASON_ID;

  if (gametype !== "duel") {
    throw new Error(
      `Unsupported gametype "${gametype}". Achievement replay supports "duel" only.`,
    );
  }

  await tx.execute(sql`SET LOCAL statement_timeout = '120000'`);
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${RATING_REPLAY_ADVISORY_LOCK_KEY})`,
  );
  await tx.delete(playerAchievements);

  const registeredMapRows = await tx
    .select({ slug: maps.slug })
    .from(maps)
    .where(and(eq(maps.isActive, true), sql`${gametype} = ANY(${maps.gametypes})`));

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
      durationSeconds: matches.durationSeconds,
      overtimeSeconds: matches.overtimeSeconds,
      forfeit: matches.forfeit,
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

  const ratingsByScope = new Map<string, Map<string, InMemoryScopeRating>>();
  const careerBySteamId = new Map<string, InMemoryCareerState>();
  const rowsToInsert: NewPlayerAchievement[] = [];
  const overallThreshold = getProvisionalMatchThreshold(ALL_MAPS_SCOPE);

  const getScopeMap = (region: string, mapScope: string) => {
    const key = `${region}:${mapScope}`;
    let map = ratingsByScope.get(key);
    if (!map) {
      map = new Map<string, InMemoryScopeRating>();
      ratingsByScope.set(key, map);
    }
    return map;
  };

  for (const match of rankedMatches) {
    const participants = participantsByMatch.get(match.id) ?? [];
    if (participants.length !== 2) {
      continue;
    }

    const [p0Row, p1Row] = participants;
    if (!p0Row || !p1Row || p0Row.steamId === null || p1Row.steamId === null) {
      continue;
    }

    const p0 = toParticipantSnapshot(p0Row);
    const p1 = toParticipantSnapshot(p1Row);
    const normalizedMap = normalizeMapSlug(match.mapName);
    const isMapRegistered = registeredMaps.has(normalizedMap);
    const outcome = resolveDuelOutcome(
      match.winnerTeam,
      p0.teamIndex,
      p1.teamIndex,
    );

    // 1. Update overall regional OpenSkill state
    const overallScope = getScopeMap(match.region, ALL_MAPS_SCOPE);
    const prevOverall0 = { ...getOrCreateScopeRating(overallScope, p0.steamId) };
    const prevOverall1 = { ...getOrCreateScopeRating(overallScope, p1.steamId) };

    const overallRated = rateDuelMatch(
      {
        mu: prevOverall0.mu,
        sigma: prevOverall0.sigma,
        matchesPlayed: prevOverall0.matchesPlayed,
        lastMatchAt: prevOverall0.lastMatchAt,
      },
      {
        mu: prevOverall1.mu,
        sigma: prevOverall1.sigma,
        matchesPlayed: prevOverall1.matchesPlayed,
        lastMatchAt: prevOverall1.lastMatchAt,
      },
      outcome,
      { provisionalThreshold: overallThreshold, matchEndedAt: match.endedAt },
    );

    const nextOverall0: InMemoryScopeRating = {
      steamId: p0.steamId,
      mu: overallRated.playerA.mu,
      sigma: overallRated.playerA.sigma,
      displayRating: overallRated.playerA.displayRating,
      matchesPlayed: overallRated.playerA.matchesPlayed,
      wins: prevOverall0.wins + (outcome === "team0_win" ? 1 : 0),
      losses: prevOverall0.losses + (outcome === "team1_win" ? 1 : 0),
      draws: prevOverall0.draws + (outcome === "draw" ? 1 : 0),
      isProvisional: overallRated.playerA.isProvisional,
      lastMatchAt: match.endedAt,
    };
    const nextOverall1: InMemoryScopeRating = {
      steamId: p1.steamId,
      mu: overallRated.playerB.mu,
      sigma: overallRated.playerB.sigma,
      displayRating: overallRated.playerB.displayRating,
      matchesPlayed: overallRated.playerB.matchesPlayed,
      wins: prevOverall1.wins + (outcome === "team1_win" ? 1 : 0),
      losses: prevOverall1.losses + (outcome === "team0_win" ? 1 : 0),
      draws: prevOverall1.draws + (outcome === "draw" ? 1 : 0),
      isProvisional: overallRated.playerB.isProvisional,
      lastMatchAt: match.endedAt,
    };
    overallScope.set(p0.steamId, nextOverall0);
    overallScope.set(p1.steamId, nextOverall1);

    const ranksAfterOverall = computeLeaderboardRankMap([...overallScope.values()]);

    // 2. Update map-specific OpenSkill state if registered
    let nextMap0: InMemoryScopeRating | null = null;
    let nextMap1: InMemoryScopeRating | null = null;
    let ranksAfterMap = new Map<string, number>();
    let calibratedPlayersOnMap = 0;

    if (isMapRegistered) {
      const mapThreshold = getProvisionalMatchThreshold(normalizedMap);
      const mapScope = getScopeMap(match.region, normalizedMap);
      const prevMap0 = { ...getOrCreateScopeRating(mapScope, p0.steamId) };
      const prevMap1 = { ...getOrCreateScopeRating(mapScope, p1.steamId) };

      const mapRated = rateDuelMatch(
        {
          mu: prevMap0.mu,
          sigma: prevMap0.sigma,
          matchesPlayed: prevMap0.matchesPlayed,
          lastMatchAt: prevMap0.lastMatchAt,
        },
        {
          mu: prevMap1.mu,
          sigma: prevMap1.sigma,
          matchesPlayed: prevMap1.matchesPlayed,
          lastMatchAt: prevMap1.lastMatchAt,
        },
        outcome,
        { provisionalThreshold: mapThreshold, matchEndedAt: match.endedAt },
      );

      nextMap0 = {
        steamId: p0.steamId,
        mu: mapRated.playerA.mu,
        sigma: mapRated.playerA.sigma,
        displayRating: mapRated.playerA.displayRating,
        matchesPlayed: mapRated.playerA.matchesPlayed,
        wins: prevMap0.wins + (outcome === "team0_win" ? 1 : 0),
        losses: prevMap0.losses + (outcome === "team1_win" ? 1 : 0),
        draws: prevMap0.draws + (outcome === "draw" ? 1 : 0),
        isProvisional: mapRated.playerA.isProvisional,
        lastMatchAt: match.endedAt,
      };
      nextMap1 = {
        steamId: p1.steamId,
        mu: mapRated.playerB.mu,
        sigma: mapRated.playerB.sigma,
        displayRating: mapRated.playerB.displayRating,
        matchesPlayed: mapRated.playerB.matchesPlayed,
        wins: prevMap1.wins + (outcome === "team1_win" ? 1 : 0),
        losses: prevMap1.losses + (outcome === "team0_win" ? 1 : 0),
        draws: prevMap1.draws + (outcome === "draw" ? 1 : 0),
        isProvisional: mapRated.playerB.isProvisional,
        lastMatchAt: match.endedAt,
      };
      mapScope.set(p0.steamId, nextMap0);
      mapScope.set(p1.steamId, nextMap1);

      const mapRows = [...mapScope.values()];
      ranksAfterMap = computeLeaderboardRankMap(mapRows);
      calibratedPlayersOnMap = mapRows.filter((r) => !r.isProvisional).length;
    }

    const calibratedPlayersInRegion = [...overallScope.values()].filter(
      (r) => !r.isProvisional,
    ).length;

    const countCalibratedRegions = (steamId: string): number => {
      let count = 0;
      for (const [key, map] of ratingsByScope.entries()) {
        if (key.endsWith(`:${ALL_MAPS_SCOPE}`)) {
          const entry = map.get(steamId);
          if (entry && !entry.isProvisional) {
            count += 1;
          }
        }
      }
      return count;
    };

    const countCalibratedMapsInRegion = (steamId: string): number => {
      let count = 0;
      const prefix = `${match.region}:`;
      for (const [key, map] of ratingsByScope.entries()) {
        if (key.startsWith(prefix) && !key.endsWith(`:${ALL_MAPS_SCOPE}`)) {
          const entry = map.get(steamId);
          if (entry && !entry.isProvisional) {
            count += 1;
          }
        }
      }
      return count;
    };

    const replayPairs = [
      {
        me: p0,
        opp: p1,
        cleanName: p0Row.nameClean,
        prevOverall: prevOverall0,
        nextOverall: nextOverall0,
        oppPrevOverall: prevOverall1,
        nextMap: nextMap0,
      },
      {
        me: p1,
        opp: p0,
        cleanName: p1Row.nameClean,
        prevOverall: prevOverall1,
        nextOverall: nextOverall1,
        oppPrevOverall: prevOverall0,
        nextMap: nextMap1,
      },
    ];

    for (const pair of replayPairs) {
      const won =
        match.winnerTeam !== null && match.winnerTeam === pair.me.teamIndex;
      const lost =
        match.winnerTeam !== null && match.winnerTeam !== pair.me.teamIndex;
      const career = getOrCreateCareerState(careerBySteamId, pair.me.steamId);

      const previousLossStreak = career.currentLossStreak;
      const previousConsecutiveLossesToOpp =
        career.h2hLossStreak.get(pair.opp.steamId) ?? 0;

      career.totalRankedMatches += 1;
      if (won) {
        career.currentWinStreak += 1;
        career.currentLossStreak = 0;
      } else if (lost) {
        career.currentWinStreak = 0;
        career.currentLossStreak += 1;
      } else {
        career.currentWinStreak = 0;
        career.currentLossStreak = 0;
      }

      const prevH2h = career.h2hMatches.get(pair.opp.steamId) ?? 0;
      career.h2hMatches.set(pair.opp.steamId, prevH2h + 1);
      if (won) {
        career.h2hLossStreak.set(pair.opp.steamId, 0);
      } else if (lost) {
        career.h2hLossStreak.set(
          pair.opp.steamId,
          previousConsecutiveLossesToOpp + 1,
        );
      } else {
        career.h2hLossStreak.set(pair.opp.steamId, 0);
      }

      if (lost && match.overtimeSeconds > 0) {
        career.overtimeLosses += 1;
      }
      if (isNightOwlUtc(match.endedAt)) {
        career.nightOwlMatches += 1;
      }
      if (pair.cleanName) {
        career.cleanNames.add(pair.cleanName);
      }
      if (pair.me.highlights?.firstBlood) {
        career.firstBloodCount += 1;
      }

      const candidates = evaluatePlayerMatchAchievements({
        isRanked: true,
        forfeit: match.forfeit,
        durationSeconds: match.durationSeconds,
        overtimeSeconds: match.overtimeSeconds,
        endedAt: match.endedAt,
        won,
        lost,
        player: pair.me,
        opponent: pair.opp,
        alreadyUnlockedIds: career.unlockedIds,
        overallBefore: {
          displayRating: pair.prevOverall.displayRating,
          isProvisional: pair.prevOverall.isProvisional,
          matchesPlayed: pair.prevOverall.matchesPlayed,
        },
        overallAfter: {
          displayRating: pair.nextOverall.displayRating,
          isProvisional: pair.nextOverall.isProvisional,
          matchesPlayed: pair.nextOverall.matchesPlayed,
          rankAfter: ranksAfterOverall.get(pair.me.steamId) ?? null,
        },
        oppOverallBefore: {
          displayRating: pair.oppPrevOverall.displayRating,
          isProvisional: pair.oppPrevOverall.isProvisional,
          matchesPlayed: pair.oppPrevOverall.matchesPlayed,
        },
        mapAfter: pair.nextMap
          ? {
              displayRating: pair.nextMap.displayRating,
              isProvisional: pair.nextMap.isProvisional,
              matchesPlayed: pair.nextMap.matchesPlayed,
              rankAfter: ranksAfterMap.get(pair.me.steamId) ?? null,
            }
          : null,
        calibratedPlayersInRegion,
        calibratedPlayersOnMap,
        calibratedRegionsCount: countCalibratedRegions(pair.me.steamId),
        calibratedMapsInRegionCount: countCalibratedMapsInRegion(pair.me.steamId),
        currentWinStreak: career.currentWinStreak,
        previousLossStreak,
        totalRankedMatches: career.totalRankedMatches,
        headToHeadMatches: prevH2h + 1,
        previousConsecutiveLossesToOpp,
        overtimeLosses: career.overtimeLosses,
        nightOwlMatches: career.nightOwlMatches,
        distinctCleanNames: career.cleanNames.size,
        firstBloodCount: career.firstBloodCount,
      });

      for (const candidate of candidates) {
        career.unlockedIds.add(candidate.achievementId);
        rowsToInsert.push({
          steamId: pair.me.steamId,
          achievementId: candidate.achievementId,
          matchId: match.id,
          unlockedAt: match.endedAt,
          detail: candidate.detail,
          contextJson: candidate.contextJson,
        });
      }
    }
  }

  for (let i = 0; i < rowsToInsert.length; i += 500) {
    const chunk = rowsToInsert.slice(i, i + 500);
    await tx.insert(playerAchievements).values(chunk).onConflictDoNothing();
  }

  const playersWithAchievements = new Set(rowsToInsert.map((r) => r.steamId))
    .size;

  return {
    gametype,
    seasonId,
    matchesReplayed: rankedMatches.length,
    achievementsUnlocked: rowsToInsert.length,
    playersWithAchievements,
  };
}

export async function recalculateAchievements(
  db: Database,
  options: { gametype?: string; seasonId?: string } = {},
): Promise<RecalculateAchievementsResult> {
  return db.transaction(async (tx) => recalculateAchievementsTx(tx, options));
}
