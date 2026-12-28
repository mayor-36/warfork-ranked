import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  COMPETITION_EVENT_NOTIFY_CHANNEL,
  normalizeMapSlug,
  planMatchAdvancement,
  type BracketMatchState,
  type CupBestOf,
  type CupGrandFinalMode,
  type CupMatchBracketSection,
  type CupMatchStatus,
} from "@warfork-ranked/shared";
import {
  competitions,
  cupMatches,
  cupMatchGames,
  cupMatchVetoes,
  cupSettings,
  matches,
  matchParticipants,
  type Database,
} from "@warfork-ranked/db";
import { defaultLogger, serializeError, type Logger } from "../logger.js";
import { invalidateRatingsSnapshotCache } from "../http/snapshotCache.js";
import { awardCupXpTx } from "../ingest/xp.js";

export const CUP_MATCH_START_GRACE_MS = 2 * 60 * 1000;
export const CUP_MATCH_RECONCILE_INTERVAL_MS = 30_000;
export const CUP_MATCH_RECONCILE_BATCH_LIMIT = 100;

export type CompetitionEventType =
  | "match_game_pulled"
  | "match_completed"
  | "match_ready"
  | "competition_completed";

export interface CompetitionNotifyPayload {
  competitionType: "cup";
  eventType: CompetitionEventType;
  competitionId: number;
  cupMatchId: number;
}

export interface MatchParticipantForCup {
  steamId: string | null;
  teamIndex: number;
  isBot: boolean;
  score: number;
}

export interface MatchRecordForCup {
  id: number;
  gametype: string;
  region: string;
  mapName: string;
  startedAt: Date;
  endedAt: Date;
  forfeit: boolean;
  winnerTeam: number | null;
  isHidden: boolean;
  unrankedReason: string | null;
}

export interface EligibleCupMatchInput {
  matchId: number;
  region: string;
  mapName: string;
  startedAt: Date;
  endedAt: Date;
  forfeit: boolean;
  playerASteamId: string;
  playerATeamIndex: number;
  playerAScore: number;
  playerBSteamId: string;
  playerBTeamIndex: number;
  playerBScore: number;
  winnerSteamId: string;
}

export interface CupCandidateRow {
  cupMatchId: number;
  competitionId: number;
  matchKey: string;
  status: string;
  bestOf: number;
  player1MapAdvantage: number;
  player1SteamId: string | null;
  player2SteamId: string | null;
  readyAt: Date | null;
  startedAt: Date | null;
  competitionStatus: string;
  competitionGametype: string;
  competitionStartedAt: Date | null;
  mappoolSlugs: readonly string[];
  allowAnyMapAutoPull: boolean;
  grandFinalMode: CupGrandFinalMode;
  vetoStatus?: string | null;
  vetoPickedMaps?: readonly string[] | null;
}

export type CupMatchAttachmentResult =
  | {
      attached: false;
      reason:
        | "match_not_found"
        | "ineligible_match"
        | "already_attached"
        | "no_matching_cup_match";
    }
  | {
      attached: true;
      competitionId: number;
      cupMatchId: number;
      cupMatchGameId: number;
      gameNumber: number;
      player1Wins: number;
      player2Wins: number;
      matchCompleted: boolean;
      winnerSteamId: string | null;
      activatedResetMatchKey: string | null;
      skippedResetMatchKey: string | null;
      competitionCompleted: boolean;
      emittedEvents: CompetitionNotifyPayload[];
    };

export interface MatchIngestedMatchToCupsOptions {
  logger?: Logger;
  now?: () => Date;
}

export interface ReconcileCupMatchesResult {
  openMatchesCount: number;
  scannedMatchesCount: number;
  attachedCount: number;
  errors: number;
}

/**
 * Extracts a decisive human-vs-human Duel representation from a persisted
 * `matches` row and its `match_participants`. Accepts forfeits regardless of
 * `isRanked`, accepts matches from ANY server region, and rejects bots, draws,
 * hidden/voided matches, and malformed participant sets.
 */
export function extractEligibleDuelForCup(
  match: MatchRecordForCup,
  participants: readonly MatchParticipantForCup[],
): EligibleCupMatchInput | null {
  if (match.gametype !== "duel") {
    return null;
  }
  if (match.isHidden) {
    return null;
  }
  if (
    match.unrankedReason === "bot_present" ||
    match.unrankedReason === "admin_voided"
  ) {
    return null;
  }
  if (match.winnerTeam === null) {
    return null;
  }
  if (participants.length !== 2) {
    return null;
  }

  const p0 = participants[0];
  const p1 = participants[1];
  if (!p0 || !p1) {
    return null;
  }
  if (p0.isBot || p1.isBot) {
    return null;
  }
  const steam0 = p0.steamId?.trim() ?? "";
  const steam1 = p1.steamId?.trim() ?? "";
  if (!steam0 || !steam1 || steam0 === steam1) {
    return null;
  }
  if (p0.teamIndex === p1.teamIndex) {
    return null;
  }

  const winnerParticipant =
    p0.teamIndex === match.winnerTeam
      ? p0
      : p1.teamIndex === match.winnerTeam
        ? p1
        : null;
  if (!winnerParticipant || !winnerParticipant.steamId) {
    return null;
  }

  const normalizedMap = normalizeMapSlug(match.mapName);
  if (!normalizedMap) {
    return null;
  }

  return {
    matchId: match.id,
    region: match.region,
    mapName: normalizedMap,
    startedAt: match.startedAt,
    endedAt: match.endedAt,
    forfeit: match.forfeit,
    playerASteamId: steam0,
    playerATeamIndex: p0.teamIndex,
    playerAScore: p0.score,
    playerBSteamId: steam1,
    playerBTeamIndex: p1.teamIndex,
    playerBScore: p1.score,
    winnerSteamId: winnerParticipant.steamId.trim(),
  };
}

/**
 * Pure eligibility predicate checking order-independent SteamID pair,
 * open competition/match state, start-time grace window (`anchor - 2m`), and
 * mappool membership (overridden by `allowAnyMapAutoPull`). Cross-region is
 * intentionally allowed (server region is not checked).
 */
export function isCupCandidateEligibleForMatch(
  candidate: CupCandidateRow,
  duel: EligibleCupMatchInput,
): boolean {
  if (
    candidate.competitionStatus !== "in_progress" ||
    candidate.competitionGametype !== "duel"
  ) {
    return false;
  }
  if (candidate.status !== "ready" && candidate.status !== "in_progress") {
    return false;
  }
  if (!candidate.player1SteamId || !candidate.player2SteamId) {
    return false;
  }

  const exactOrder =
    candidate.player1SteamId === duel.playerASteamId &&
    candidate.player2SteamId === duel.playerBSteamId;
  const swappedOrder =
    candidate.player1SteamId === duel.playerBSteamId &&
    candidate.player2SteamId === duel.playerASteamId;
  if (!exactOrder && !swappedOrder) {
    return false;
  }

  const anchor = candidate.readyAt ?? candidate.competitionStartedAt;
  if (!anchor) {
    return false;
  }
  if (duel.startedAt.getTime() < anchor.getTime() - CUP_MATCH_START_GRACE_MS) {
    return false;
  }

  if (!candidate.allowAnyMapAutoPull) {
    const useVetoPickedMaps =
      candidate.vetoStatus === "completed" &&
      Array.isArray(candidate.vetoPickedMaps) &&
      candidate.vetoPickedMaps.length > 0;
    const sourceMaps = useVetoPickedMaps
      ? candidate.vetoPickedMaps!
      : candidate.mappoolSlugs;
    const allowedMaps = new Set(
      sourceMaps.map((slug) => normalizeMapSlug(slug)),
    );
    if (!allowedMaps.has(duel.mapName)) {
      return false;
    }
  }

  return true;
}

/**
 * Recomputes series win counts from persisted game winner SteamIDs,
 * including any Upper Bracket 1-map advantage (`player1MapAdvantage = 1`).
 */
export function recomputeCupSeriesWins(
  games: readonly { winnerSteamId: string }[],
  player1SteamId: string,
  player2SteamId: string,
  player1MapAdvantage: 0 | 1 = 0,
): { player1Wins: number; player2Wins: number; winsNeeded: (bestOf: number) => number } {
  let player1Wins = player1MapAdvantage === 1 ? 1 : 0;
  let player2Wins = 0;
  for (const game of games) {
    if (game.winnerSteamId === player1SteamId) {
      player1Wins += 1;
    } else if (game.winnerSteamId === player2SteamId) {
      player2Wins += 1;
    }
  }
  return {
    player1Wins,
    player2Wins,
    winsNeeded: (bestOf: number) => Math.ceil(bestOf / 2),
  };
}

function buildBracketStateList(
  rows: readonly {
    id: number;
    matchKey: string;
    bracketSection: string;
    roundNumber: number;
    matchOrder: number;
    stageLabel: string;
    bestOf: number;
    player1MapAdvantage: number;
    status: string;
    player1SteamId: string | null;
    player1Seed: number | null;
    player1Wins: number;
    player2SteamId: string | null;
    player2Seed: number | null;
    player2Wins: number;
    winnerSteamId: string | null;
    loserSteamId: string | null;
    nextWinnerMatchId: number | null;
    nextWinnerSlot: number | null;
    nextLoserMatchId: number | null;
    nextLoserSlot: number | null;
    startedAt: Date | null;
  }[],
): {
  states: BracketMatchState[];
  byMatchKey: Map<string, (typeof rows)[number]>;
} {
  const keyById = new Map<number, string>();
  const byMatchKey = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    keyById.set(row.id, row.matchKey);
    byMatchKey.set(row.matchKey, row);
  }

  const states: BracketMatchState[] = rows.map((row) => ({
    matchKey: row.matchKey,
    bracketSection: row.bracketSection as CupMatchBracketSection,
    roundNumber: row.roundNumber,
    matchOrder: row.matchOrder,
    stageLabel: row.stageLabel,
    bestOf: row.bestOf as CupBestOf,
    player1MapAdvantage: row.player1MapAdvantage === 1 ? 1 : 0,
    status: row.status as CupMatchStatus,
    player1SteamId: row.player1SteamId,
    player1Seed: row.player1Seed,
    player1Wins: row.player1Wins,
    player2SteamId: row.player2SteamId,
    player2Seed: row.player2Seed,
    player2Wins: row.player2Wins,
    winnerSteamId: row.winnerSteamId,
    loserSteamId: row.loserSteamId,
    nextWinnerMatchKey:
      row.nextWinnerMatchId !== null
        ? (keyById.get(row.nextWinnerMatchId) ?? null)
        : null,
    nextWinnerSlot:
      row.nextWinnerSlot === 1 || row.nextWinnerSlot === 2
        ? row.nextWinnerSlot
        : null,
    nextLoserMatchKey:
      row.nextLoserMatchId !== null
        ? (keyById.get(row.nextLoserMatchId) ?? null)
        : null,
    nextLoserSlot:
      row.nextLoserSlot === 1 || row.nextLoserSlot === 2
        ? row.nextLoserSlot
        : null,
  }));

  return { states, byMatchKey };
}

/**
 * Attempts to auto-attach an ingested Duel match (`matches.id`) to a matching
 * open `cup_matches` series across any server region. Inside a locked
 * transaction (`FOR UPDATE` on `competitions` then `cup_matches`), records the
 * `cup_match_games` row, recomputes wins, advances the bracket via
 * `planMatchAdvancement()`, completes the competition + podium when finished,
 * and emits `pg_notify('warfork_competition_event', ...)`.
 */
export async function matchIngestedMatchToCups(
  db: Database,
  matchId: number,
  options: MatchIngestedMatchToCupsOptions = {},
): Promise<CupMatchAttachmentResult> {
  const logger = options.logger ?? defaultLogger;
  const nowFn = options.now ?? (() => new Date());

  const matchRows = await db
    .select({
      id: matches.id,
      gametype: matches.gametype,
      region: matches.region,
      mapName: matches.mapName,
      startedAt: matches.startedAt,
      endedAt: matches.endedAt,
      forfeit: matches.forfeit,
      winnerTeam: matches.winnerTeam,
      isHidden: matches.isHidden,
      unrankedReason: matches.unrankedReason,
    })
    .from(matches)
    .where(eq(matches.id, matchId))
    .limit(1);

  const matchRow = matchRows[0];
  if (!matchRow) {
    return { attached: false, reason: "match_not_found" };
  }

  const participantRows = await db
    .select({
      steamId: matchParticipants.steamId,
      teamIndex: matchParticipants.teamIndex,
      isBot: matchParticipants.isBot,
      score: matchParticipants.score,
    })
    .from(matchParticipants)
    .where(eq(matchParticipants.matchId, matchId));

  const duel = extractEligibleDuelForCup(matchRow, participantRows);
  if (!duel) {
    return { attached: false, reason: "ineligible_match" };
  }

  const alreadyAttached = await db
    .select({ id: cupMatchGames.id })
    .from(cupMatchGames)
    .where(eq(cupMatchGames.matchId, matchId))
    .limit(1);
  if (alreadyAttached[0]) {
    return { attached: false, reason: "already_attached" };
  }

  // Order-independent exact SteamID pair lookup across ALL regions
  const candidates = await db
    .select({
      cupMatchId: cupMatches.id,
      competitionId: cupMatches.competitionId,
      matchKey: cupMatches.matchKey,
      status: cupMatches.status,
      bestOf: cupMatches.bestOf,
      player1MapAdvantage: cupMatches.player1MapAdvantage,
      player1SteamId: cupMatches.player1SteamId,
      player2SteamId: cupMatches.player2SteamId,
      readyAt: cupMatches.readyAt,
      startedAt: cupMatches.startedAt,
      competitionStatus: competitions.status,
      competitionGametype: competitions.gametype,
      competitionStartedAt: competitions.startedAt,
      mappoolSlugs: competitions.mappoolSlugs,
      allowAnyMapAutoPull: cupSettings.allowAnyMapAutoPull,
      grandFinalMode: cupSettings.grandFinalMode,
      vetoStatus: cupMatchVetoes.status,
      vetoPickedMaps: cupMatchVetoes.pickedMaps,
    })
    .from(cupMatches)
    .innerJoin(competitions, eq(competitions.id, cupMatches.competitionId))
    .innerJoin(cupSettings, eq(cupSettings.competitionId, competitions.id))
    .leftJoin(cupMatchVetoes, eq(cupMatchVetoes.cupMatchId, cupMatches.id))
    .where(
      and(
        eq(competitions.status, "in_progress"),
        eq(competitions.gametype, "duel"),
        inArray(cupMatches.status, ["ready", "in_progress"]),
        or(
          and(
            eq(cupMatches.player1SteamId, duel.playerASteamId),
            eq(cupMatches.player2SteamId, duel.playerBSteamId),
          ),
          and(
            eq(cupMatches.player1SteamId, duel.playerBSteamId),
            eq(cupMatches.player2SteamId, duel.playerASteamId),
          ),
        ),
      ),
    )
    .orderBy(
      asc(sql`COALESCE(${cupMatches.readyAt}, ${competitions.startedAt})`),
      asc(cupMatches.id),
    );

  const eligibleCandidates = candidates.filter((candidate) =>
    isCupCandidateEligibleForMatch(
      {
        ...candidate,
        grandFinalMode: candidate.grandFinalMode as CupGrandFinalMode,
      },
      duel,
    ),
  );
  if (eligibleCandidates.length === 0) {
    return { attached: false, reason: "no_matching_cup_match" };
  }

  for (const candidate of eligibleCandidates) {
    const outcome = await db.transaction(async (tx) => {
      // Lock parent competition first to serialize concurrent series completions
      // and prevent slot-overwrite races or deadlocks within the same bracket.
      const lockedComps = await tx
        .select({
          id: competitions.id,
          status: competitions.status,
          gametype: competitions.gametype,
          startedAt: competitions.startedAt,
          endsAt: competitions.endsAt,
          mappoolSlugs: competitions.mappoolSlugs,
        })
        .from(competitions)
        .where(eq(competitions.id, candidate.competitionId))
        .for("update");

      const comp = lockedComps[0];
      if (!comp || comp.status !== "in_progress" || comp.gametype !== "duel") {
        return { kind: "skip" as const };
      }

      const settingsRows = await tx
        .select({
          allowAnyMapAutoPull: cupSettings.allowAnyMapAutoPull,
          grandFinalMode: cupSettings.grandFinalMode,
        })
        .from(cupSettings)
        .where(eq(cupSettings.competitionId, comp.id))
        .limit(1);

      const settings = settingsRows[0];
      if (!settings) {
        return { kind: "skip" as const };
      }

      // Lock all cup_matches in deterministic id order so downstream slot writes
      // and GF-2 activation are completely atomic.
      const allCupMatchRows = await tx
        .select({
          id: cupMatches.id,
          competitionId: cupMatches.competitionId,
          matchKey: cupMatches.matchKey,
          bracketSection: cupMatches.bracketSection,
          roundNumber: cupMatches.roundNumber,
          matchOrder: cupMatches.matchOrder,
          stageLabel: cupMatches.stageLabel,
          bestOf: cupMatches.bestOf,
          player1MapAdvantage: cupMatches.player1MapAdvantage,
          status: cupMatches.status,
          player1SteamId: cupMatches.player1SteamId,
          player1Seed: cupMatches.player1Seed,
          player1Wins: cupMatches.player1Wins,
          player2SteamId: cupMatches.player2SteamId,
          player2Seed: cupMatches.player2Seed,
          player2Wins: cupMatches.player2Wins,
          winnerSteamId: cupMatches.winnerSteamId,
          loserSteamId: cupMatches.loserSteamId,
          nextWinnerMatchId: cupMatches.nextWinnerMatchId,
          nextWinnerSlot: cupMatches.nextWinnerSlot,
          nextLoserMatchId: cupMatches.nextLoserMatchId,
          nextLoserSlot: cupMatches.nextLoserSlot,
          readyAt: cupMatches.readyAt,
          startedAt: cupMatches.startedAt,
        })
        .from(cupMatches)
        .where(eq(cupMatches.competitionId, comp.id))
        .orderBy(asc(cupMatches.id))
        .for("update");

      const current = allCupMatchRows.find((r) => r.id === candidate.cupMatchId);
      if (!current) {
        return { kind: "skip" as const };
      }

      const vetoRows = await tx
        .select({
          status: cupMatchVetoes.status,
          pickedMaps: cupMatchVetoes.pickedMaps,
        })
        .from(cupMatchVetoes)
        .where(eq(cupMatchVetoes.cupMatchId, current.id))
        .limit(1);
      const currentVeto = vetoRows[0] ?? null;

      const recheck: CupCandidateRow = {
        cupMatchId: current.id,
        competitionId: comp.id,
        matchKey: current.matchKey,
        status: current.status,
        bestOf: current.bestOf,
        player1MapAdvantage: current.player1MapAdvantage,
        player1SteamId: current.player1SteamId,
        player2SteamId: current.player2SteamId,
        readyAt: current.readyAt,
        startedAt: current.startedAt,
        competitionStatus: comp.status,
        competitionGametype: comp.gametype,
        competitionStartedAt: comp.startedAt,
        mappoolSlugs: comp.mappoolSlugs,
        allowAnyMapAutoPull: settings.allowAnyMapAutoPull,
        grandFinalMode: settings.grandFinalMode as CupGrandFinalMode,
        vetoStatus: currentVeto?.status ?? null,
        vetoPickedMaps: currentVeto?.pickedMaps ?? null,
      };
      if (!isCupCandidateEligibleForMatch(recheck, duel)) {
        return { kind: "skip" as const };
      }

      const existingMatchAttach = await tx
        .select({ id: cupMatchGames.id })
        .from(cupMatchGames)
        .where(eq(cupMatchGames.matchId, duel.matchId))
        .limit(1);
      if (existingMatchAttach[0]) {
        return { kind: "already_attached" as const };
      }

      const existingGames = await tx
        .select({
          gameNumber: cupMatchGames.gameNumber,
          winnerSteamId: cupMatchGames.winnerSteamId,
        })
        .from(cupMatchGames)
        .where(eq(cupMatchGames.cupMatchId, current.id))
        .orderBy(asc(cupMatchGames.gameNumber));

      const maxGameNum = existingGames.reduce(
        (max, g) => (g.gameNumber > max ? g.gameNumber : max),
        0,
      );
      const nextGameNumber = maxGameNum + 1;

      const p1IsA = current.player1SteamId === duel.playerASteamId;
      const player1Score = p1IsA ? duel.playerAScore : duel.playerBScore;
      const player2Score = p1IsA ? duel.playerBScore : duel.playerAScore;

      const insertedGames = await tx
        .insert(cupMatchGames)
        .values({
          cupMatchId: current.id,
          competitionId: comp.id,
          gameNumber: nextGameNumber,
          matchId: duel.matchId,
          mapName: duel.mapName,
          player1Score,
          player2Score,
          winnerSteamId: duel.winnerSteamId,
          forfeit: duel.forfeit,
          source: "auto_pulled",
          recordedBySteamId: null,
          playedAt: duel.endedAt,
        })
        .onConflictDoNothing({
          target: cupMatchGames.matchId,
        })
        .returning({ id: cupMatchGames.id });

      const insertedGame = insertedGames[0];
      if (!insertedGame) {
        return { kind: "already_attached" as const };
      }

      const now = nowFn();
      const allGamesAfterInsert = [
        ...existingGames,
        { winnerSteamId: duel.winnerSteamId },
      ];
      const { player1Wins, player2Wins, winsNeeded } = recomputeCupSeriesWins(
        allGamesAfterInsert,
        current.player1SteamId!,
        current.player2SteamId!,
        current.player1MapAdvantage === 1 ? 1 : 0,
      );
      const requiredWins = winsNeeded(current.bestOf);
      const seriesWinnerSteamId =
        player1Wins >= requiredWins && player1Wins > player2Wins
          ? current.player1SteamId!
          : player2Wins >= requiredWins && player2Wins > player1Wins
            ? current.player2SteamId!
            : null;

      const emittedEvents: CompetitionNotifyPayload[] = [];
      let activatedResetMatchKey: string | null = null;
      let skippedResetMatchKey: string | null = null;
      let competitionCompleted = false;

      if (!seriesWinnerSteamId) {
        await tx
          .update(cupMatches)
          .set({
            status: "in_progress",
            player1Wins,
            player2Wins,
            startedAt: current.startedAt ?? duel.startedAt,
            updatedAt: now,
          })
          .where(eq(cupMatches.id, current.id));

        emittedEvents.push({
          competitionType: "cup",
          eventType: "match_game_pulled",
          competitionId: comp.id,
          cupMatchId: current.id,
        });
      } else {
        const { states, byMatchKey } = buildBracketStateList(allCupMatchRows);
        const plan = planMatchAdvancement(
          states,
          current.matchKey,
          seriesWinnerSteamId,
          { grandFinalMode: settings.grandFinalMode as CupGrandFinalMode },
        );
        activatedResetMatchKey = plan.activatedResetMatchKey;
        skippedResetMatchKey = plan.skippedResetMatchKey;
        competitionCompleted = plan.competitionCompleted;

        for (const update of plan.updates) {
          const targetRow = byMatchKey.get(update.matchKey);
          if (!targetRow) {
            continue;
          }

          if (targetRow.id === current.id) {
            await tx
              .update(cupMatches)
              .set({
                status: "completed",
                player1Wins,
                player2Wins,
                winnerSteamId: update.winnerSteamId,
                loserSteamId: update.loserSteamId,
                serverId: null,
                startedAt: targetRow.startedAt ?? duel.startedAt,
                completedAt: now,
                updatedAt: now,
              })
              .where(eq(cupMatches.id, targetRow.id));
          } else {
            const becameReady =
              targetRow.status !== "ready" && update.status === "ready";
            const readyAtValue = new Date(
              Math.min(now.getTime(), duel.endedAt.getTime()),
            );
            await tx
              .update(cupMatches)
              .set({
                status: update.status,
                player1SteamId: update.player1SteamId,
                player1Seed: update.player1Seed,
                player2SteamId: update.player2SteamId,
                player2Seed: update.player2Seed,
                winnerSteamId: update.winnerSteamId,
                loserSteamId: update.loserSteamId,
                ...(update.status === "bye" ? { serverId: null } : {}),
                ...(becameReady ? { readyAt: readyAtValue } : {}),
                updatedAt: now,
              })
              .where(eq(cupMatches.id, targetRow.id));

            if (becameReady) {
              emittedEvents.push({
                competitionType: "cup",
                eventType: "match_ready",
                competitionId: comp.id,
                cupMatchId: targetRow.id,
              });
            }
          }
        }

        if (plan.competitionCompleted && plan.podium) {
          await tx
            .update(competitions)
            .set({
              status: "completed",
              winnerSteamId: plan.podium.winnerSteamId,
              runnerUpSteamId: plan.podium.runnerUpSteamId,
              thirdPlaceSteamId: plan.podium.thirdPlaceSteamId,
              completedAt: now,
              endsAt: comp.endsAt ?? now,
              updatedAt: now,
            })
            .where(eq(competitions.id, comp.id));
        }

        emittedEvents.push({
          competitionType: "cup",
          eventType: "match_completed",
          competitionId: comp.id,
          cupMatchId: current.id,
        });

        if (plan.competitionCompleted) {
          emittedEvents.push({
            competitionType: "cup",
            eventType: "competition_completed",
            competitionId: comp.id,
            cupMatchId: current.id,
          });
        }
      }

      for (const evt of emittedEvents) {
        await tx.execute(
          sql`SELECT pg_notify(${COMPETITION_EVENT_NOTIFY_CHANNEL}, ${JSON.stringify(evt)})`,
        );
      }

      return {
        kind: "attached" as const,
        result: {
          attached: true as const,
          competitionId: comp.id,
          cupMatchId: current.id,
          cupMatchGameId: insertedGame.id,
          gameNumber: nextGameNumber,
          player1Wins,
          player2Wins,
          matchCompleted: seriesWinnerSteamId !== null,
          winnerSteamId: seriesWinnerSteamId,
          activatedResetMatchKey,
          skippedResetMatchKey,
          competitionCompleted,
          emittedEvents,
        },
      };
    });

    if (outcome.kind === "already_attached") {
      return { attached: false, reason: "already_attached" };
    }
    if (outcome.kind === "attached") {
      if (outcome.result.competitionCompleted) {
        try {
          const cupXpRes = await db.transaction((tx) =>
            awardCupXpTx(tx, outcome.result.competitionId),
          );
          if (cupXpRes.eventsInserted > 0) {
            invalidateRatingsSnapshotCache();
          }
        } catch (err: unknown) {
          logger.error("cup_xp_award_error", {
            competitionId: outcome.result.competitionId,
            error: serializeError(err),
          });
        }
      }
      logger.info("cup_match_game_auto_pulled", {
        matchId: duel.matchId,
        matchRegion: duel.region,
        mapName: duel.mapName,
        competitionId: outcome.result.competitionId,
        cupMatchId: outcome.result.cupMatchId,
        gameNumber: outcome.result.gameNumber,
        player1Wins: outcome.result.player1Wins,
        player2Wins: outcome.result.player2Wins,
        matchCompleted: outcome.result.matchCompleted,
        activatedResetMatchKey: outcome.result.activatedResetMatchKey,
        skippedResetMatchKey: outcome.result.skippedResetMatchKey,
        competitionCompleted: outcome.result.competitionCompleted,
      });
      return outcome.result;
    }
  }

  return { attached: false, reason: "no_matching_cup_match" };
}

/**
 * 30s fallback reconciler sweep: scans unattached decisive Duel matches since
 * the earliest open cup match anchor (`- 2 minutes`) and runs
 * `matchIngestedMatchToCups()` on each.
 */
export async function reconcilePendingCupMatches(
  db: Database,
  options: MatchIngestedMatchToCupsOptions & { limit?: number } = {},
): Promise<ReconcileCupMatchesResult> {
  const logger = options.logger ?? defaultLogger;
  const limit = options.limit ?? CUP_MATCH_RECONCILE_BATCH_LIMIT;

  const openMatches = await db
    .select({
      cupMatchId: cupMatches.id,
      player1SteamId: cupMatches.player1SteamId,
      player2SteamId: cupMatches.player2SteamId,
      anchorAt: sql<Date | null>`COALESCE(${cupMatches.readyAt}, ${competitions.startedAt})`,
    })
    .from(cupMatches)
    .innerJoin(competitions, eq(competitions.id, cupMatches.competitionId))
    .where(
      and(
        eq(competitions.status, "in_progress"),
        eq(competitions.gametype, "duel"),
        inArray(cupMatches.status, ["ready", "in_progress"]),
        sql`${cupMatches.player1SteamId} IS NOT NULL`,
        sql`${cupMatches.player2SteamId} IS NOT NULL`,
      ),
    );

  if (openMatches.length === 0) {
    return {
      openMatchesCount: 0,
      scannedMatchesCount: 0,
      attachedCount: 0,
      errors: 0,
    };
  }

  let earliestAnchorMs: number | null = null;
  const openSteamIds = new Set<string>();
  for (const row of openMatches) {
    if (row.player1SteamId) openSteamIds.add(row.player1SteamId);
    if (row.player2SteamId) openSteamIds.add(row.player2SteamId);
    if (!row.anchorAt) {
      continue;
    }
    const ms =
      row.anchorAt instanceof Date
        ? row.anchorAt.getTime()
        : new Date(row.anchorAt).getTime();
    if (Number.isFinite(ms)) {
      earliestAnchorMs =
        earliestAnchorMs === null ? ms : Math.min(earliestAnchorMs, ms);
    }
  }

  if (earliestAnchorMs === null || openSteamIds.size < 2) {
    return {
      openMatchesCount: openMatches.length,
      scannedMatchesCount: 0,
      attachedCount: 0,
      errors: 0,
    };
  }

  const cutoff = new Date(earliestAnchorMs - CUP_MATCH_START_GRACE_MS);
  const openSteamIdList = [...openSteamIds];

  const unattachedMatches = await db
    .select({ id: matches.id })
    .from(matches)
    .leftJoin(cupMatchGames, eq(cupMatchGames.matchId, matches.id))
    .where(
      and(
        eq(matches.gametype, "duel"),
        eq(matches.isHidden, false),
        isNull(cupMatchGames.id),
        sql`${matches.winnerTeam} IS NOT NULL`,
        sql`COALESCE(${matches.unrankedReason}, '') NOT IN ('bot_present', 'admin_voided')`,
        sql`${matches.startedAt} >= ${cutoff}`,
        sql`EXISTS (
          SELECT 1
          FROM match_participants mp
          WHERE mp.match_id = ${matches.id}
            AND mp.steam_id = ANY(ARRAY[${sql.join(
              openSteamIdList.map((sid) => sql`${sid}`),
              sql`, `,
            )}]::varchar[])
        )`,
      ),
    )
    .orderBy(asc(matches.startedAt), asc(matches.id))
    .limit(limit);

  let attachedCount = 0;
  let errors = 0;
  for (const row of unattachedMatches) {
    try {
      const res = await matchIngestedMatchToCups(db, row.id, {
        logger,
        now: options.now,
      });
      if (res.attached) {
        attachedCount += 1;
      }
    } catch (err: unknown) {
      errors += 1;
      logger.error("cup_match_reconcile_error", {
        matchId: row.id,
        error: serializeError(err),
      });
    }
  }

  return {
    openMatchesCount: openMatches.length,
    scannedMatchesCount: unattachedMatches.length,
    attachedCount,
    errors,
  };
}
