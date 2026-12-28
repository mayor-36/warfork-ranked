import { and, asc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import {
  accumulateCategoryTotals,
  ALL_MAPS_SCOPE,
  calculateLevelProgress,
  evaluateAchievementXp,
  evaluateCupXp,
  evaluatePlayerMatchXp,
  formatUtcDayKey,
  getProvisionalMatchThreshold,
  normalizeMapSlug,
  summarizeXpBreakdownForChat,
  type PlayerHighlights,
  type XpAwardItem,
  type XpCategoryTotals,
} from "@warfork-ranked/shared";
import {
  competitions,
  cupMatches,
  cupRegistrations,
  matches,
  matchParticipants,
  playerAchievements,
  players,
  playerXp,
  ratingHistory,
  xpEvents,
  type Database,
  type MatchParticipant,
  type NewPlayerXp,
  type NewXpEvent,
} from "@warfork-ranked/db";
import { invalidateRatingsSnapshotCache } from "../http/snapshotCache.js";
import { defaultLogger, serializeError, type Logger } from "../logger.js";
import type { UnlockedMatchAchievement } from "./achievements.js";
import {
  DEFAULT_SEASON_ID,
  RATING_REPLAY_ADVISORY_LOCK_KEY,
  type ApplyDuelRatingResult,
  type DbTransaction,
} from "./applyDuelRating.js";

export const XP_PLAYER_ADVISORY_LOCK_NAMESPACE = 742911;

const XP_INSERT_CHUNK_SIZE = 500;
const PARTICIPANT_LOOKUP_CHUNK_SIZE = 5_000;
const DEFAULT_DISPLAY_RATING_FALLBACK = 1500;

export interface PlayerMatchXpDelta {
  steamId: string;
  rawName: string;
  cleanName: string;
  xpGained: number;
  matchXpGained: number;
  achievementXpGained: number;
  levelBefore: number;
  levelAfter: number;
  totalXpBefore: number;
  totalXpAfter: number;
  forfeited: boolean;
  breakdown: XpAwardItem[];
  summary: string;
}

export interface MatchXpParticipantInput {
  steamId: string;
  teamIndex: number;
  rawName: string;
  cleanName: string;
  score: number;
  frags: number;
  highlights?: Partial<PlayerHighlights> | null;
}

export interface EvaluateMatchXpParams {
  matchId: number;
  gametype: string;
  mapName: string;
  endedAt: Date;
  overtimeSeconds: number;
  forfeit: boolean;
  winnerTeam: number | null;
  player0: MatchXpParticipantInput;
  player1: MatchXpParticipantInput;
  overallRatingResult: ApplyDuelRatingResult;
  unlockedAchievements: readonly UnlockedMatchAchievement[];
}

export interface AwardCupXpResult {
  competitionId: number;
  eventsInserted: number;
  playersUpdated: number;
}

export interface ReconcileCompletedCupXpResult {
  cupsChecked: number;
  eventsInserted: number;
  playersUpdated: number;
  errors: number;
}

export interface RecalculateXpTopPlayer {
  steamId: string;
  latestName: string;
  level: number;
  totalXp: number;
  matchesXpCount: number;
}

export interface RecalculateXpResult {
  matchesReplayed: number;
  cupsReplayed: number;
  xpEventsCreated: number;
  playersWithXp: number;
  topPlayers: RecalculateXpTopPlayer[];
  targetMatchXpDeltas?: PlayerMatchXpDelta[];
}

/**
 * Acquires per-player PostgreSQL transaction advisory locks in deterministic
 * sorted lexicographical order to prevent deadlocks when concurrent regional
 * ingests or cup awards update global `player_xp` rows.
 */
export async function lockPlayersForXpTx(
  tx: DbTransaction,
  steamIds: readonly string[],
): Promise<void> {
  const uniqueSorted = [
    ...new Set(steamIds.map((id) => id.trim()).filter(Boolean)),
  ].sort();

  for (const steamId of uniqueSorted) {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${XP_PLAYER_ADVISORY_LOCK_NAMESPACE}, hashtext(${steamId}))`,
    );
  }
}

interface PriorPlayerXpHistory {
  priorMaps: Set<string>;
  priorOpponents: Set<string>;
  priorMatchDays: Set<string>;
  priorWinDays: Set<string>;
  priorConsecutiveWins: number;
}

async function queryPriorPlayerXpHistory(
  tx: DbTransaction,
  params: {
    steamId: string;
    gametype: string;
    currentMatchId: number;
    currentEndedAt: Date;
  },
): Promise<PriorPlayerXpHistory> {
  const priorRows = await tx
    .select({
      matchId: matches.id,
      endedAt: matches.endedAt,
      mapName: matches.mapName,
      forfeit: matches.forfeit,
      winnerTeam: matches.winnerTeam,
      teamIndex: matchParticipants.teamIndex,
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
            sql`${matches.id} < ${params.currentMatchId}`,
          ),
        ),
      ),
    )
    .orderBy(asc(matches.endedAt), asc(matches.id));

  const priorMaps = new Set<string>();
  const priorOpponents = new Set<string>();
  const priorMatchDays = new Set<string>();
  const priorWinDays = new Set<string>();
  let priorConsecutiveWins = 0;

  if (priorRows.length === 0) {
    return {
      priorMaps,
      priorOpponents,
      priorMatchDays,
      priorWinDays,
      priorConsecutiveWins,
    };
  }

  const oppByMatchId = new Map<number, string>();
  const priorMatchIds = priorRows.map((row) => row.matchId);
  for (let i = 0; i < priorMatchIds.length; i += PARTICIPANT_LOOKUP_CHUNK_SIZE) {
    const chunk = priorMatchIds.slice(i, i + PARTICIPANT_LOOKUP_CHUNK_SIZE);
    const chunkParticipants = await tx
      .select({
        matchId: matchParticipants.matchId,
        steamId: matchParticipants.steamId,
      })
      .from(matchParticipants)
      .where(inArray(matchParticipants.matchId, chunk));

    for (const row of chunkParticipants) {
      if (row.steamId && row.steamId !== params.steamId) {
        oppByMatchId.set(row.matchId, row.steamId);
      }
    }
  }

  for (const row of priorRows) {
    const won = row.winnerTeam !== null && row.winnerTeam === row.teamIndex;
    const lost = row.winnerTeam !== null && row.winnerTeam !== row.teamIndex;
    const isForfeitLoss = row.forfeit && lost;

    if (!isForfeitLoss) {
      const normalizedMap = normalizeMapSlug(row.mapName);
      if (normalizedMap) {
        priorMaps.add(normalizedMap);
      }
      const oppSteamId = oppByMatchId.get(row.matchId);
      if (oppSteamId) {
        priorOpponents.add(oppSteamId);
      }
      priorMatchDays.add(formatUtcDayKey(row.endedAt));
    }

    if (won) {
      priorWinDays.add(formatUtcDayKey(row.endedAt));
      priorConsecutiveWins += 1;
    } else {
      priorConsecutiveWins = 0;
    }
  }

  return {
    priorMaps,
    priorOpponents,
    priorMatchDays,
    priorWinDays,
    priorConsecutiveWins,
  };
}

function maxDate(a: Date | null, b: Date): Date {
  if (!a) {
    return b;
  }
  return a.getTime() >= b.getTime() ? a : b;
}

/**
 * Evaluates and persists match XP and newly unlocked achievement XP for both
 * participants inside `ingestMatch()` right after `evaluateAndPersistMatchAchievements()`.
 */
export async function evaluateAndPersistMatchXp(
  tx: DbTransaction,
  params: EvaluateMatchXpParams,
): Promise<PlayerMatchXpDelta[]> {
  await lockPlayersForXpTx(tx, [
    params.player0.steamId,
    params.player1.steamId,
  ]);

  const normalizedMap = normalizeMapSlug(params.mapName);
  const matchDayKey = formatUtcDayKey(params.endedAt);
  const overallThreshold = getProvisionalMatchThreshold(ALL_MAPS_SCOPE);

  const [p0History, p1History, existingXpRows] = await Promise.all([
    queryPriorPlayerXpHistory(tx, {
      steamId: params.player0.steamId,
      gametype: params.gametype,
      currentMatchId: params.matchId,
      currentEndedAt: params.endedAt,
    }),
    queryPriorPlayerXpHistory(tx, {
      steamId: params.player1.steamId,
      gametype: params.gametype,
      currentMatchId: params.matchId,
      currentEndedAt: params.endedAt,
    }),
    tx
      .select()
      .from(playerXp)
      .where(
        inArray(playerXp.steamId, [
          params.player0.steamId,
          params.player1.steamId,
        ]),
      ),
  ]);

  const existingXpBySteam = new Map(
    existingXpRows.map((row) => [row.steamId, row] as const),
  );

  const pairs = [
    {
      me: params.player0,
      opp: params.player1,
      myOverall: params.overallRatingResult.playerA,
      oppOverall: params.overallRatingResult.playerB,
      history: p0History,
    },
    {
      me: params.player1,
      opp: params.player0,
      myOverall: params.overallRatingResult.playerB,
      oppOverall: params.overallRatingResult.playerA,
      history: p1History,
    },
  ];

  const now = new Date();
  const deltas: PlayerMatchXpDelta[] = [];

  for (const pair of pairs) {
    const won =
      params.winnerTeam !== null && params.winnerTeam === pair.me.teamIndex;
    const forfeited = params.forfeit && !won;

    const isFirstMap = Boolean(normalizedMap) && !pair.history.priorMaps.has(normalizedMap);
    const isNewOpponent = !pair.history.priorOpponents.has(pair.opp.steamId);
    const isFirstMatchOfDay = !pair.history.priorMatchDays.has(matchDayKey);
    const isFirstWinOfDay = won && !pair.history.priorWinDays.has(matchDayKey);
    const winStreakAfter = won ? pair.history.priorConsecutiveWins + 1 : 0;

    const matchItems = evaluatePlayerMatchXp({
      won,
      forfeit: params.forfeit,
      frags: pair.me.frags,
      playerScore: pair.me.score,
      opponentScore: pair.opp.score,
      overtimeSeconds: params.overtimeSeconds,
      mapName: normalizedMap,
      isFirstMap,
      isNewOpponent,
      isFirstMatchOfDay,
      isFirstWinOfDay,
      winStreakAfter,
      myOverallBefore: {
        displayRating: pair.myOverall.displayBefore,
        isProvisional: pair.myOverall.before.matchesPlayed < overallThreshold,
      },
      oppOverallBefore: {
        displayRating: pair.oppOverall.displayBefore,
        isProvisional: pair.oppOverall.before.matchesPlayed < overallThreshold,
      },
      highlights: pair.me.highlights ?? null,
    });

    const playerAchievementIds = params.unlockedAchievements
      .filter((a) => a.steamId === pair.me.steamId)
      .map((a) => a.id);
    const achievementItems = evaluateAchievementXp(playerAchievementIds);

    const existing = existingXpBySteam.get(pair.me.steamId);
    const totalXpBefore = existing ? Number(existing.totalXp) : 0;
    const levelBefore = existing
      ? existing.level
      : calculateLevelProgress(totalXpBefore).level;

    let runningTotalXp = totalXpBefore;
    let runningLevel = levelBefore;
    let runningMatchesXpCount = existing ? existing.matchesXpCount : 0;
    let runningCategoryTotals: XpCategoryTotals = existing?.categoryTotalsJson
      ? { ...existing.categoryTotalsJson }
      : {};
    let runningLastXpAt: Date | null = existing?.lastXpAt ?? null;

    let matchXpGained = 0;
    let achievementXpGained = 0;
    let anyEventInserted = false;
    const awardedBreakdown: XpAwardItem[] = [];

    const matchXpAmount = matchItems.reduce((sum, item) => sum + item.amount, 0);
    if (matchXpAmount > 0) {
      const nextTotalXp = runningTotalXp + matchXpAmount;
      const nextLevel = calculateLevelProgress(nextTotalXp).level;
      const inserted = await tx
        .insert(xpEvents)
        .values({
          steamId: pair.me.steamId,
          sourceType: "match",
          eventKey: `match:${params.matchId}`,
          matchId: params.matchId,
          competitionId: null,
          achievementId: null,
          xpAmount: matchXpAmount,
          levelBefore: runningLevel,
          levelAfter: nextLevel,
          totalXpAfter: nextTotalXp,
          breakdownJson: matchItems,
          awardedAt: params.endedAt,
        })
        .onConflictDoNothing({
          target: [xpEvents.steamId, xpEvents.eventKey],
        })
        .returning({ id: xpEvents.id });

      if (inserted.length > 0) {
        anyEventInserted = true;
        runningTotalXp = nextTotalXp;
        runningLevel = nextLevel;
        runningMatchesXpCount += 1;
        runningCategoryTotals = accumulateCategoryTotals(
          runningCategoryTotals,
          matchItems,
        );
        runningLastXpAt = maxDate(runningLastXpAt, params.endedAt);
        matchXpGained += matchXpAmount;
        awardedBreakdown.push(...matchItems);
      }
    }

    for (const achItem of achievementItems) {
      const achId =
        typeof achItem.meta?.achievementId === "string"
          ? achItem.meta.achievementId
          : "";
      if (!achId || achItem.amount <= 0) {
        continue;
      }

      const nextTotalXp = runningTotalXp + achItem.amount;
      const nextLevel = calculateLevelProgress(nextTotalXp).level;
      const inserted = await tx
        .insert(xpEvents)
        .values({
          steamId: pair.me.steamId,
          sourceType: "achievement",
          eventKey: `achievement:${achId}`,
          matchId: params.matchId,
          competitionId: null,
          achievementId: achId,
          xpAmount: achItem.amount,
          levelBefore: runningLevel,
          levelAfter: nextLevel,
          totalXpAfter: nextTotalXp,
          breakdownJson: [achItem],
          awardedAt: params.endedAt,
        })
        .onConflictDoNothing({
          target: [xpEvents.steamId, xpEvents.eventKey],
        })
        .returning({ id: xpEvents.id });

      if (inserted.length > 0) {
        anyEventInserted = true;
        runningTotalXp = nextTotalXp;
        runningLevel = nextLevel;
        runningCategoryTotals = accumulateCategoryTotals(
          runningCategoryTotals,
          [achItem],
        );
        runningLastXpAt = maxDate(runningLastXpAt, params.endedAt);
        achievementXpGained += achItem.amount;
        awardedBreakdown.push(achItem);
      }
    }

    if (anyEventInserted) {
      const finalLastXpAt = runningLastXpAt ?? params.endedAt;
      await tx
        .insert(playerXp)
        .values({
          steamId: pair.me.steamId,
          totalXp: runningTotalXp,
          level: runningLevel,
          matchesXpCount: runningMatchesXpCount,
          categoryTotalsJson: runningCategoryTotals,
          lastXpAt: finalLastXpAt,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: playerXp.steamId,
          set: {
            totalXp: runningTotalXp,
            level: runningLevel,
            matchesXpCount: runningMatchesXpCount,
            categoryTotalsJson: runningCategoryTotals,
            lastXpAt: finalLastXpAt,
            updatedAt: now,
          },
        });
    }

    deltas.push({
      steamId: pair.me.steamId,
      rawName: pair.me.rawName,
      cleanName: pair.me.cleanName,
      xpGained: matchXpGained + achievementXpGained,
      matchXpGained,
      achievementXpGained,
      levelBefore,
      levelAfter: runningLevel,
      totalXpBefore,
      totalXpAfter: runningTotalXp,
      forfeited,
      breakdown: awardedBreakdown,
      summary: summarizeXpBreakdownForChat(awardedBreakdown),
    });
  }

  return deltas;
}

/**
 * Idempotently awards Cup participation (+50) and podium (+165 / +100 / +65)
 * XP for a completed Cup inside an active transaction.
 */
export async function awardCupXpTx(
  tx: DbTransaction,
  competitionId: number,
): Promise<AwardCupXpResult> {
  // Acquire the global shared replay lock before reading XP state or acquiring
  // per-player XP locks so concurrent `recalculateXpTx` (exclusive lock) cannot
  // interleave, deadlock, or hit `player_xp_pkey` collisions.
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock_shared(${RATING_REPLAY_ADVISORY_LOCK_KEY})`,
  );

  const compRows = await tx
    .select({
      id: competitions.id,
      title: competitions.title,
      type: competitions.type,
      status: competitions.status,
      winnerSteamId: competitions.winnerSteamId,
      runnerUpSteamId: competitions.runnerUpSteamId,
      thirdPlaceSteamId: competitions.thirdPlaceSteamId,
      completedAt: competitions.completedAt,
      endsAt: competitions.endsAt,
      updatedAt: competitions.updatedAt,
    })
    .from(competitions)
    .where(
      and(
        eq(competitions.id, competitionId),
        eq(competitions.status, "completed"),
        eq(competitions.type, "cup"),
      ),
    )
    .limit(1);

  const comp = compRows[0];
  if (!comp) {
    return { competitionId, eventsInserted: 0, playersUpdated: 0 };
  }

  const [checkedInRows, completedMatchRows] = await Promise.all([
    tx
      .select({ steamId: cupRegistrations.steamId })
      .from(cupRegistrations)
      .where(
        and(
          eq(cupRegistrations.competitionId, comp.id),
          eq(cupRegistrations.status, "checked_in"),
        ),
      ),
    tx
      .select({
        player1SteamId: cupMatches.player1SteamId,
        player2SteamId: cupMatches.player2SteamId,
      })
      .from(cupMatches)
      .where(
        and(
          eq(cupMatches.competitionId, comp.id),
          eq(cupMatches.status, "completed"),
          isNotNull(cupMatches.player1SteamId),
          isNotNull(cupMatches.player2SteamId),
        ),
      ),
  ]);

  const playedSteamIds = new Set<string>();
  for (const row of completedMatchRows) {
    if (row.player1SteamId) {
      playedSteamIds.add(row.player1SteamId);
    }
    if (row.player2SteamId) {
      playedSteamIds.add(row.player2SteamId);
    }
  }

  const candidateParticipants = checkedInRows
    .map((r) => r.steamId)
    .filter((sid) => playedSteamIds.has(sid));

  const allCandidateSteamIds = [
    ...new Set(
      [
        ...candidateParticipants,
        comp.winnerSteamId,
        comp.runnerUpSteamId,
        comp.thirdPlaceSteamId,
      ].filter((sid): sid is string => typeof sid === "string" && sid.length > 0),
    ),
  ];

  if (allCandidateSteamIds.length === 0) {
    return { competitionId: comp.id, eventsInserted: 0, playersUpdated: 0 };
  }

  const validPlayerRows = await tx
    .select({ steamId: players.steamId })
    .from(players)
    .where(inArray(players.steamId, allCandidateSteamIds));
  const validSteamIds = new Set(validPlayerRows.map((r) => r.steamId));

  const participantSteamIds = candidateParticipants.filter((sid) =>
    validSteamIds.has(sid),
  );
  const winnerSteamId =
    comp.winnerSteamId && validSteamIds.has(comp.winnerSteamId)
      ? comp.winnerSteamId
      : null;
  const runnerUpSteamId =
    comp.runnerUpSteamId && validSteamIds.has(comp.runnerUpSteamId)
      ? comp.runnerUpSteamId
      : null;
  const thirdPlaceSteamId =
    comp.thirdPlaceSteamId && validSteamIds.has(comp.thirdPlaceSteamId)
      ? comp.thirdPlaceSteamId
      : null;

  const awardsBySteam = evaluateCupXp({
    competitionId: comp.id,
    title: comp.title,
    participantSteamIds,
    winnerSteamId,
    runnerUpSteamId,
    thirdPlaceSteamId,
  });

  if (awardsBySteam.size === 0) {
    return { competitionId: comp.id, eventsInserted: 0, playersUpdated: 0 };
  }

  const recipientSteamIds = [...awardsBySteam.keys()].sort();
  await lockPlayersForXpTx(tx, recipientSteamIds);

  const existingXpRows = await tx
    .select()
    .from(playerXp)
    .where(inArray(playerXp.steamId, recipientSteamIds));
  const existingXpBySteam = new Map(
    existingXpRows.map((row) => [row.steamId, row] as const),
  );

  const awardedAt = comp.completedAt ?? comp.endsAt ?? comp.updatedAt;
  const now = new Date();
  let eventsInserted = 0;
  let playersUpdated = 0;

  for (const steamId of recipientSteamIds) {
    const awards = awardsBySteam.get(steamId);
    if (!awards) {
      continue;
    }

    const existing = existingXpBySteam.get(steamId);
    let runningTotalXp = existing ? Number(existing.totalXp) : 0;
    let runningLevel = existing
      ? existing.level
      : calculateLevelProgress(runningTotalXp).level;
    const runningMatchesXpCount = existing ? existing.matchesXpCount : 0;
    let runningCategoryTotals: XpCategoryTotals = existing?.categoryTotalsJson
      ? { ...existing.categoryTotalsJson }
      : {};
    let runningLastXpAt: Date | null = existing?.lastXpAt ?? null;
    let playerChanged = false;

    const cupItems: Array<{ eventKey: string; item: XpAwardItem }> = [];
    if (awards.participation && awards.participation.amount > 0) {
      cupItems.push({
        eventKey: `cup:${comp.id}:participation`,
        item: awards.participation,
      });
    }
    if (awards.podium && awards.podium.amount > 0) {
      cupItems.push({
        eventKey: `cup:${comp.id}:podium`,
        item: awards.podium,
      });
    }

    for (const { eventKey, item } of cupItems) {
      const nextTotalXp = runningTotalXp + item.amount;
      const nextLevel = calculateLevelProgress(nextTotalXp).level;
      const inserted = await tx
        .insert(xpEvents)
        .values({
          steamId,
          sourceType: "cup",
          eventKey,
          matchId: null,
          competitionId: comp.id,
          achievementId: null,
          xpAmount: item.amount,
          levelBefore: runningLevel,
          levelAfter: nextLevel,
          totalXpAfter: nextTotalXp,
          breakdownJson: [item],
          awardedAt,
        })
        .onConflictDoNothing({
          target: [xpEvents.steamId, xpEvents.eventKey],
        })
        .returning({ id: xpEvents.id });

      if (inserted.length > 0) {
        eventsInserted += 1;
        playerChanged = true;
        runningTotalXp = nextTotalXp;
        runningLevel = nextLevel;
        runningCategoryTotals = accumulateCategoryTotals(
          runningCategoryTotals,
          [item],
        );
        runningLastXpAt = maxDate(runningLastXpAt, awardedAt);
      }
    }

    if (playerChanged) {
      playersUpdated += 1;
      const finalLastXpAt = runningLastXpAt ?? awardedAt;
      await tx
        .insert(playerXp)
        .values({
          steamId,
          totalXp: runningTotalXp,
          level: runningLevel,
          matchesXpCount: runningMatchesXpCount,
          categoryTotalsJson: runningCategoryTotals,
          lastXpAt: finalLastXpAt,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: playerXp.steamId,
          set: {
            totalXp: runningTotalXp,
            level: runningLevel,
            matchesXpCount: runningMatchesXpCount,
            categoryTotalsJson: runningCategoryTotals,
            lastXpAt: finalLastXpAt,
            updatedAt: now,
          },
        });
    }
  }

  return { competitionId: comp.id, eventsInserted, playersUpdated };
}

/**
 * Reconciles XP for all completed Cups (`competitions.status = 'completed' AND type = 'cup'`),
 * ensuring manually finalized Cups receive participation & podium XP idempotently.
 */
export async function reconcileCompletedCupXp(
  db: Database,
  options: { logger?: Logger } = {},
): Promise<ReconcileCompletedCupXpResult> {
  const logger = options.logger ?? defaultLogger;

  const completedCups = await db
    .select({ id: competitions.id })
    .from(competitions)
    .where(
      and(
        eq(competitions.status, "completed"),
        eq(competitions.type, "cup"),
        sql`NOT EXISTS (SELECT 1 FROM xp_events xe WHERE xe.competition_id = ${competitions.id})`,
      ),
    )
    .orderBy(
      asc(
        sql`COALESCE(${competitions.completedAt}, ${competitions.endsAt}, ${competitions.updatedAt})`,
      ),
      asc(competitions.id),
    );

  let eventsInserted = 0;
  let playersUpdated = 0;
  let errors = 0;

  for (const comp of completedCups) {
    try {
      const res = await db.transaction((tx) => awardCupXpTx(tx, comp.id));
      eventsInserted += res.eventsInserted;
      playersUpdated += res.playersUpdated;
    } catch (err: unknown) {
      errors += 1;
      logger.error("cup_xp_reconcile_error", {
        competitionId: comp.id,
        error: serializeError(err),
      });
    }
  }

  if (eventsInserted > 0) {
    invalidateRatingsSnapshotCache();
  }

  return {
    cupsChecked: completedCups.length,
    eventsInserted,
    playersUpdated,
    errors,
  };
}

interface ReplayPlayerXpState {
  steamId: string;
  totalXp: number;
  level: number;
  matchesXpCount: number;
  categoryTotals: XpCategoryTotals;
  lastXpAt: Date;
}

interface ReplayPlayerMatchHistory {
  priorMaps: Set<string>;
  priorOpponents: Set<string>;
  priorMatchDays: Set<string>;
  priorWinDays: Set<string>;
  consecutiveWins: number;
}

/**
 * Deterministically rebuilds `xp_events` and `player_xp` from scratch inside an
 * active PostgreSQL transaction in strict chronological order across ranked
 * non-hidden Duel matches, unlocked achievements, and completed Cups.
 */
export async function recalculateXpTx(
  tx: DbTransaction,
  options: { gametype?: string; seasonId?: string; targetMatchId?: number } = {},
): Promise<RecalculateXpResult> {
  const gametype = options.gametype ?? "duel";
  const seasonId = options.seasonId ?? DEFAULT_SEASON_ID;

  if (gametype !== "duel") {
    throw new Error(
      `Unsupported gametype "${gametype}". XP replay supports "duel" only.`,
    );
  }

  await tx.execute(sql`SET LOCAL statement_timeout = '120000'`);
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${RATING_REPLAY_ADVISORY_LOCK_KEY})`,
  );

  await tx.delete(xpEvents);
  await tx.delete(playerXp);

  const rankedMatchesWhere = and(
    eq(matches.isRanked, true),
    eq(matches.isHidden, false),
    eq(matches.gametype, gametype),
  );

  const [
    rankedMatches,
    ratingHistoryRows,
    achievementRows,
    completedCupRows,
    playerRows,
  ] = await Promise.all([
    tx
      .select({
        id: matches.id,
        region: matches.region,
        mapName: matches.mapName,
        endedAt: matches.endedAt,
        overtimeSeconds: matches.overtimeSeconds,
        forfeit: matches.forfeit,
        winnerTeam: matches.winnerTeam,
      })
      .from(matches)
      .where(rankedMatchesWhere)
      .orderBy(asc(matches.endedAt), asc(matches.id)),
    tx
      .select({
        matchId: ratingHistory.matchId,
        steamId: ratingHistory.steamId,
        displayBefore: ratingHistory.displayBefore,
      })
      .from(ratingHistory)
      .where(
        and(
          eq(ratingHistory.gametype, gametype),
          eq(ratingHistory.seasonId, seasonId),
          eq(ratingHistory.mapName, ALL_MAPS_SCOPE),
        ),
      ),
    tx
      .select({
        steamId: playerAchievements.steamId,
        achievementId: playerAchievements.achievementId,
        matchId: playerAchievements.matchId,
        unlockedAt: playerAchievements.unlockedAt,
      })
      .from(playerAchievements)
      .orderBy(
        asc(playerAchievements.unlockedAt),
        asc(playerAchievements.steamId),
        asc(playerAchievements.achievementId),
      ),
    tx
      .select({
        id: competitions.id,
        title: competitions.title,
        winnerSteamId: competitions.winnerSteamId,
        runnerUpSteamId: competitions.runnerUpSteamId,
        thirdPlaceSteamId: competitions.thirdPlaceSteamId,
        completedAt: competitions.completedAt,
        endsAt: competitions.endsAt,
        updatedAt: competitions.updatedAt,
      })
      .from(competitions)
      .where(
        and(
          eq(competitions.status, "completed"),
          eq(competitions.type, "cup"),
        ),
      )
      .orderBy(
        asc(
          sql`COALESCE(${competitions.completedAt}, ${competitions.endsAt}, ${competitions.updatedAt})`,
        ),
        asc(competitions.id),
      ),
    tx
      .select({
        steamId: players.steamId,
        latestName: players.latestName,
      })
      .from(players),
  ]);

  const validPlayerNames = new Map(
    playerRows.map((row) => [row.steamId, row.latestName] as const),
  );

  const participantsByMatch = new Map<number, MatchParticipant[]>();
  const rankedMatchIdSet = new Set<number>(rankedMatches.map((m) => m.id));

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

  const displayBeforeByMatchSteam = new Map<string, number>();
  for (const row of ratingHistoryRows) {
    displayBeforeByMatchSteam.set(
      `${row.matchId}:${row.steamId}`,
      row.displayBefore,
    );
  }

  const achievementsByMatchSteam = new Map<string, string[]>();
  const unlinkedAchievements: typeof achievementRows = [];
  for (const row of achievementRows) {
    if (row.matchId !== null) {
      // Only award XP for achievements linked to eligible ranked non-hidden matches (CB-G3-03);
      // skip achievements whose non-null matchId was hidden/voided instead of treating them as unlinked.
      if (rankedMatchIdSet.has(row.matchId)) {
        const key = `${row.matchId}:${row.steamId}`;
        const list = achievementsByMatchSteam.get(key);
        if (list) {
          list.push(row.achievementId);
        } else {
          achievementsByMatchSteam.set(key, [row.achievementId]);
        }
      }
    } else {
      unlinkedAchievements.push(row);
    }
  }

  const cupCheckedInByComp = new Map<number, string[]>();
  const cupPlayedByComp = new Map<number, Set<string>>();

  if (completedCupRows.length > 0) {
    const completedCupIds = completedCupRows.map((c) => c.id);
    const [regRows, cupMatchRows] = await Promise.all([
      tx
        .select({
          competitionId: cupRegistrations.competitionId,
          steamId: cupRegistrations.steamId,
        })
        .from(cupRegistrations)
        .where(
          and(
            inArray(cupRegistrations.competitionId, completedCupIds),
            eq(cupRegistrations.status, "checked_in"),
          ),
        ),
      tx
        .select({
          competitionId: cupMatches.competitionId,
          player1SteamId: cupMatches.player1SteamId,
          player2SteamId: cupMatches.player2SteamId,
        })
        .from(cupMatches)
        .where(
          and(
            inArray(cupMatches.competitionId, completedCupIds),
            eq(cupMatches.status, "completed"),
            isNotNull(cupMatches.player1SteamId),
            isNotNull(cupMatches.player2SteamId),
          ),
        ),
    ]);

    for (const reg of regRows) {
      const list = cupCheckedInByComp.get(reg.competitionId);
      if (list) {
        list.push(reg.steamId);
      } else {
        cupCheckedInByComp.set(reg.competitionId, [reg.steamId]);
      }
    }

    for (const cm of cupMatchRows) {
      let set = cupPlayedByComp.get(cm.competitionId);
      if (!set) {
        set = new Set<string>();
        cupPlayedByComp.set(cm.competitionId, set);
      }
      if (cm.player1SteamId) {
        set.add(cm.player1SteamId);
      }
      if (cm.player2SteamId) {
        set.add(cm.player2SteamId);
      }
    }
  }

  type TimelineEvent =
    | {
        sortTime: number;
        kindOrder: 0;
        sortId: number;
        kind: "match";
        match: (typeof rankedMatches)[number];
      }
    | {
        sortTime: number;
        kindOrder: 1;
        sortId: number;
        kind: "unlinked_achievement";
        achievement: (typeof unlinkedAchievements)[number];
      }
    | {
        sortTime: number;
        kindOrder: 2;
        sortId: number;
        kind: "cup";
        cup: (typeof completedCupRows)[number];
        awardedAt: Date;
      };

  const timeline: TimelineEvent[] = [];
  for (const match of rankedMatches) {
    timeline.push({
      sortTime: match.endedAt.getTime(),
      kindOrder: 0,
      sortId: match.id,
      kind: "match",
      match,
    });
  }
  unlinkedAchievements.forEach((achievement, index) => {
    timeline.push({
      sortTime: achievement.unlockedAt.getTime(),
      kindOrder: 1,
      sortId: index,
      kind: "unlinked_achievement",
      achievement,
    });
  });
  for (const cup of completedCupRows) {
    const awardedAt = cup.completedAt ?? cup.endsAt ?? cup.updatedAt;
    timeline.push({
      sortTime: awardedAt.getTime(),
      kindOrder: 2,
      sortId: cup.id,
      kind: "cup",
      cup,
      awardedAt,
    });
  }

  timeline.sort(
    (a, b) =>
      a.sortTime - b.sortTime ||
      a.kindOrder - b.kindOrder ||
      a.sortId - b.sortId,
  );

  const xpStateBySteam = new Map<string, ReplayPlayerXpState>();
  const matchHistoryBySteam = new Map<string, ReplayPlayerMatchHistory>();
  const matchesPlayedBySteamRegion = new Map<string, number>();
  const seenEventKeys = new Set<string>();
  const eventsToInsert: NewXpEvent[] = [];
  const targetMatchXpDeltas: PlayerMatchXpDelta[] = [];

  const overallThreshold = getProvisionalMatchThreshold(ALL_MAPS_SCOPE);

  const getOrCreateXpState = (
    steamId: string,
    initialDate: Date,
  ): ReplayPlayerXpState => {
    let state = xpStateBySteam.get(steamId);
    if (!state) {
      state = {
        steamId,
        totalXp: 0,
        level: 1,
        matchesXpCount: 0,
        categoryTotals: {},
        lastXpAt: initialDate,
      };
      xpStateBySteam.set(steamId, state);
    }
    return state;
  };

  const getOrCreateHistory = (steamId: string): ReplayPlayerMatchHistory => {
    let history = matchHistoryBySteam.get(steamId);
    if (!history) {
      history = {
        priorMaps: new Set<string>(),
        priorOpponents: new Set<string>(),
        priorMatchDays: new Set<string>(),
        priorWinDays: new Set<string>(),
        consecutiveWins: 0,
      };
      matchHistoryBySteam.set(steamId, history);
    }
    return history;
  };

  const recordXpEvent = (params: {
    steamId: string;
    sourceType: "match" | "achievement" | "cup";
    eventKey: string;
    matchId: number | null;
    competitionId: number | null;
    achievementId: string | null;
    items: XpAwardItem[];
    awardedAt: Date;
    incrementMatchesCount: boolean;
  }): number => {
    const amount = params.items.reduce((sum, item) => sum + item.amount, 0);
    if (amount <= 0) {
      return 0;
    }

    const dedupeKey = `${params.steamId}:${params.eventKey}`;
    if (seenEventKeys.has(dedupeKey)) {
      return 0;
    }
    seenEventKeys.add(dedupeKey);

    const state = getOrCreateXpState(params.steamId, params.awardedAt);
    const levelBefore = state.level;
    const nextTotalXp = state.totalXp + amount;
    const levelAfter = calculateLevelProgress(nextTotalXp).level;

    state.totalXp = nextTotalXp;
    state.level = levelAfter;
    if (params.incrementMatchesCount) {
      state.matchesXpCount += 1;
    }
    state.categoryTotals = accumulateCategoryTotals(
      state.categoryTotals,
      params.items,
    );
    state.lastXpAt = maxDate(state.lastXpAt, params.awardedAt);

    eventsToInsert.push({
      steamId: params.steamId,
      sourceType: params.sourceType,
      eventKey: params.eventKey,
      matchId: params.matchId,
      competitionId: params.competitionId,
      achievementId: params.achievementId,
      xpAmount: amount,
      levelBefore,
      levelAfter,
      totalXpAfter: nextTotalXp,
      breakdownJson: params.items,
      awardedAt: params.awardedAt,
    });

    return amount;
  };

  for (const entry of timeline) {
    if (entry.kind === "match") {
      const { match } = entry;
      const participants = participantsByMatch.get(match.id) ?? [];
      if (participants.length !== 2) {
        continue;
      }
      const [p0, p1] = participants;
      if (
        !p0 ||
        !p1 ||
        p0.steamId === null ||
        p1.steamId === null ||
        !validPlayerNames.has(p0.steamId) ||
        !validPlayerNames.has(p1.steamId)
      ) {
        continue;
      }

      const normalizedMap = normalizeMapSlug(match.mapName);
      const matchDayKey = formatUtcDayKey(match.endedAt);

      const p0RegionKey = `${p0.steamId}:${match.region}`;
      const p1RegionKey = `${p1.steamId}:${match.region}`;
      const p0MatchesBefore = matchesPlayedBySteamRegion.get(p0RegionKey) ?? 0;
      const p1MatchesBefore = matchesPlayedBySteamRegion.get(p1RegionKey) ?? 0;
      const p0DisplayBefore =
        displayBeforeByMatchSteam.get(`${match.id}:${p0.steamId}`) ??
        DEFAULT_DISPLAY_RATING_FALLBACK;
      const p1DisplayBefore =
        displayBeforeByMatchSteam.get(`${match.id}:${p1.steamId}`) ??
        DEFAULT_DISPLAY_RATING_FALLBACK;

      const pairs = [
        {
          me: p0,
          opp: p1,
          myMatchesBefore: p0MatchesBefore,
          oppMatchesBefore: p1MatchesBefore,
          myDisplayBefore: p0DisplayBefore,
          oppDisplayBefore: p1DisplayBefore,
        },
        {
          me: p1,
          opp: p0,
          myMatchesBefore: p1MatchesBefore,
          oppMatchesBefore: p0MatchesBefore,
          myDisplayBefore: p1DisplayBefore,
          oppDisplayBefore: p0DisplayBefore,
        },
      ];

      const isTargetMatch =
        options.targetMatchId !== undefined && match.id === options.targetMatchId;

      for (const pair of pairs) {
        const mySteamId = pair.me.steamId!;
        const oppSteamId = pair.opp.steamId!;
        const history = getOrCreateHistory(mySteamId);

        const stateBefore = isTargetMatch
          ? xpStateBySteam.get(mySteamId)
          : undefined;
        const totalXpBefore = stateBefore ? stateBefore.totalXp : 0;
        const levelBefore = stateBefore ? stateBefore.level : 1;
        let targetMatchXpGained = 0;
        let targetAchievementXpGained = 0;
        const targetBreakdown: XpAwardItem[] = [];

        const won =
          match.winnerTeam !== null && match.winnerTeam === pair.me.teamIndex;
        const lost =
          match.winnerTeam !== null && match.winnerTeam !== pair.me.teamIndex;
        const isForfeitLoss = match.forfeit && lost;

        const isFirstMap =
          Boolean(normalizedMap) && !history.priorMaps.has(normalizedMap);
        const isNewOpponent = !history.priorOpponents.has(oppSteamId);
        const isFirstMatchOfDay = !history.priorMatchDays.has(matchDayKey);
        const isFirstWinOfDay = won && !history.priorWinDays.has(matchDayKey);
        const winStreakAfter = won ? history.consecutiveWins + 1 : 0;

        const matchItems = evaluatePlayerMatchXp({
          won,
          forfeit: match.forfeit,
          frags: pair.me.frags,
          playerScore: pair.me.score,
          opponentScore: pair.opp.score,
          overtimeSeconds: match.overtimeSeconds,
          mapName: normalizedMap,
          isFirstMap,
          isNewOpponent,
          isFirstMatchOfDay,
          isFirstWinOfDay,
          winStreakAfter,
          myOverallBefore: {
            displayRating: pair.myDisplayBefore,
            isProvisional: pair.myMatchesBefore < overallThreshold,
          },
          oppOverallBefore: {
            displayRating: pair.oppDisplayBefore,
            isProvisional: pair.oppMatchesBefore < overallThreshold,
          },
          highlights: (pair.me.highlightsJson ?? null) as Partial<PlayerHighlights> | null,
        });

        if (matchItems.length > 0) {
          const recordedMatchXp = recordXpEvent({
            steamId: mySteamId,
            sourceType: "match",
            eventKey: `match:${match.id}`,
            matchId: match.id,
            competitionId: null,
            achievementId: null,
            items: matchItems,
            awardedAt: match.endedAt,
            incrementMatchesCount: true,
          });
          if (isTargetMatch && recordedMatchXp > 0) {
            targetMatchXpGained += recordedMatchXp;
            targetBreakdown.push(...matchItems);
          }
        }

        if (!isForfeitLoss) {
          if (normalizedMap) {
            history.priorMaps.add(normalizedMap);
          }
          history.priorOpponents.add(oppSteamId);
          history.priorMatchDays.add(matchDayKey);
        }

        if (won) {
          history.priorWinDays.add(matchDayKey);
          history.consecutiveWins += 1;
        } else {
          history.consecutiveWins = 0;
        }

        const linkedAchIds =
          achievementsByMatchSteam.get(`${match.id}:${mySteamId}`) ?? [];
        if (linkedAchIds.length > 0) {
          const achItems = evaluateAchievementXp(linkedAchIds);
          for (const achItem of achItems) {
            const achId =
              typeof achItem.meta?.achievementId === "string"
                ? achItem.meta.achievementId
                : "";
            if (!achId) {
              continue;
            }
            const recordedAchXp = recordXpEvent({
              steamId: mySteamId,
              sourceType: "achievement",
              eventKey: `achievement:${achId}`,
              matchId: match.id,
              competitionId: null,
              achievementId: achId,
              items: [achItem],
              awardedAt: match.endedAt,
              incrementMatchesCount: false,
            });
            if (isTargetMatch && recordedAchXp > 0) {
              targetAchievementXpGained += recordedAchXp;
              targetBreakdown.push(achItem);
            }
          }
        }

        if (isTargetMatch) {
          const stateAfter = xpStateBySteam.get(mySteamId);
          const totalXpAfter = stateAfter ? stateAfter.totalXp : totalXpBefore;
          const levelAfter = stateAfter ? stateAfter.level : levelBefore;
          targetMatchXpDeltas.push({
            steamId: mySteamId,
            rawName: pair.me.nameRaw,
            cleanName: pair.me.nameClean,
            xpGained: targetMatchXpGained + targetAchievementXpGained,
            matchXpGained: targetMatchXpGained,
            achievementXpGained: targetAchievementXpGained,
            levelBefore,
            levelAfter,
            totalXpBefore,
            totalXpAfter,
            forfeited: match.forfeit && !won,
            breakdown: targetBreakdown,
            summary: summarizeXpBreakdownForChat(targetBreakdown),
          });
        }
      }

      matchesPlayedBySteamRegion.set(p0RegionKey, p0MatchesBefore + 1);
      matchesPlayedBySteamRegion.set(p1RegionKey, p1MatchesBefore + 1);
    } else if (entry.kind === "unlinked_achievement") {
      const { achievement } = entry;
      if (!validPlayerNames.has(achievement.steamId)) {
        continue;
      }
      const achItems = evaluateAchievementXp([achievement.achievementId]);
      for (const achItem of achItems) {
        const achId =
          typeof achItem.meta?.achievementId === "string"
            ? achItem.meta.achievementId
            : "";
        if (!achId) {
          continue;
        }
        recordXpEvent({
          steamId: achievement.steamId,
          sourceType: "achievement",
          eventKey: `achievement:${achId}`,
          matchId: null,
          competitionId: null,
          achievementId: achId,
          items: [achItem],
          awardedAt: achievement.unlockedAt,
          incrementMatchesCount: false,
        });
      }
    } else {
      const { cup, awardedAt } = entry;
      const checkedIn = cupCheckedInByComp.get(cup.id) ?? [];
      const played = cupPlayedByComp.get(cup.id) ?? new Set<string>();
      const participantSteamIds = checkedIn.filter(
        (sid) => played.has(sid) && validPlayerNames.has(sid),
      );
      const winnerSteamId =
        cup.winnerSteamId && validPlayerNames.has(cup.winnerSteamId)
          ? cup.winnerSteamId
          : null;
      const runnerUpSteamId =
        cup.runnerUpSteamId && validPlayerNames.has(cup.runnerUpSteamId)
          ? cup.runnerUpSteamId
          : null;
      const thirdPlaceSteamId =
        cup.thirdPlaceSteamId && validPlayerNames.has(cup.thirdPlaceSteamId)
          ? cup.thirdPlaceSteamId
          : null;

      const awardsBySteam = evaluateCupXp({
        competitionId: cup.id,
        title: cup.title,
        participantSteamIds,
        winnerSteamId,
        runnerUpSteamId,
        thirdPlaceSteamId,
      });

      const recipientSteamIds = [...awardsBySteam.keys()].sort();
      for (const steamId of recipientSteamIds) {
        const awards = awardsBySteam.get(steamId);
        if (!awards) {
          continue;
        }
        if (awards.participation) {
          recordXpEvent({
            steamId,
            sourceType: "cup",
            eventKey: `cup:${cup.id}:participation`,
            matchId: null,
            competitionId: cup.id,
            achievementId: null,
            items: [awards.participation],
            awardedAt,
            incrementMatchesCount: false,
          });
        }
        if (awards.podium) {
          recordXpEvent({
            steamId,
            sourceType: "cup",
            eventKey: `cup:${cup.id}:podium`,
            matchId: null,
            competitionId: cup.id,
            achievementId: null,
            items: [awards.podium],
            awardedAt,
            incrementMatchesCount: false,
          });
        }
      }
    }
  }

  for (let i = 0; i < eventsToInsert.length; i += XP_INSERT_CHUNK_SIZE) {
    await tx
      .insert(xpEvents)
      .values(eventsToInsert.slice(i, i + XP_INSERT_CHUNK_SIZE))
      .onConflictDoNothing({
        target: [xpEvents.steamId, xpEvents.eventKey],
      });
  }

  const now = new Date();
  const playerXpToInsert: NewPlayerXp[] = [...xpStateBySteam.values()].map(
    (state) => ({
      steamId: state.steamId,
      totalXp: state.totalXp,
      level: state.level,
      matchesXpCount: state.matchesXpCount,
      categoryTotalsJson: state.categoryTotals,
      lastXpAt: state.lastXpAt,
      updatedAt: now,
    }),
  );

  for (let i = 0; i < playerXpToInsert.length; i += XP_INSERT_CHUNK_SIZE) {
    await tx
      .insert(playerXp)
      .values(playerXpToInsert.slice(i, i + XP_INSERT_CHUNK_SIZE));
  }

  const topPlayers: RecalculateXpTopPlayer[] = [...xpStateBySteam.values()]
    .sort(
      (a, b) =>
        b.totalXp - a.totalXp ||
        a.lastXpAt.getTime() - b.lastXpAt.getTime() ||
        a.steamId.localeCompare(b.steamId),
    )
    .slice(0, 10)
    .map((state) => ({
      steamId: state.steamId,
      latestName: validPlayerNames.get(state.steamId) ?? state.steamId,
      level: state.level,
      totalXp: state.totalXp,
      matchesXpCount: state.matchesXpCount,
    }));

  return {
    matchesReplayed: rankedMatches.length,
    cupsReplayed: completedCupRows.length,
    xpEventsCreated: eventsToInsert.length,
    playersWithXp: xpStateBySteam.size,
    topPlayers,
    ...(options.targetMatchId !== undefined ? { targetMatchXpDeltas } : {}),
  };
}

/**
 * Rebuilds `xp_events` and `player_xp` in a single transaction and invalidates
 * the worker's ratings/XP snapshot cache.
 */
export async function recalculateXp(
  db: Database,
  options: { gametype?: string; seasonId?: string; targetMatchId?: number } = {},
): Promise<RecalculateXpResult> {
  const result = await db.transaction(async (tx) =>
    recalculateXpTx(tx, options),
  );
  invalidateRatingsSnapshotCache();
  return result;
}
