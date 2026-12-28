import {
  CUP_MAX_PLAYERS_LIMIT,
  CUP_MIN_PLAYERS_LIMIT,
  type CupBestOf,
  type CupFormat,
  type CupGrandFinalMode,
  type CupMatchBracketSection,
  type CupMatchStatus,
} from "./constants.js";
import type { CupBestOfRules } from "./schemas.js";

/**
 * Computes the maximum number of playable maps in a series given `bestOf` and
 * whether Player 1 starts with a 1-map Upper Bracket advantage.
 */
export function getMaxMapsForMatch(
  bestOf: CupBestOf,
  player1MapAdvantage: 0 | 1 = 0,
): number {
  return Math.max(1, bestOf - player1MapAdvantage);
}

/**
 * Computes the minimum number of unique maps required in a cup's mappool when
 * map veto is enabled, taking into account all configured `bestOfRules` stages
 * and the Double Elimination Grand Final mode (`upper_advantage` needs at most
 * `bestOf - 1` playable maps in GF-1).
 */
export function maxRequiredMapsForCup(
  format: CupFormat,
  grandFinalMode: CupGrandFinalMode,
  bestOfRules: CupBestOfRules,
): number {
  const candidates: number[] = [
    getMaxMapsForMatch(bestOfRules.defaultBestOf, 0),
  ];

  if (format === "single_elim") {
    const stages: Array<CupBestOf | null | undefined> = [
      bestOfRules.quarterFinals,
      bestOfRules.semiFinals,
      bestOfRules.thirdPlace,
      bestOfRules.winnersSemiFinals,
      bestOfRules.winnersFinal,
      bestOfRules.grandFinal,
    ];
    for (const bo of stages) {
      if (bo != null) {
        candidates.push(getMaxMapsForMatch(bo, 0));
      }
    }
    return Math.max(...candidates);
  }

  const standardStages: Array<CupBestOf | null | undefined> = [
    bestOfRules.quarterFinals,
    bestOfRules.semiFinals,
    bestOfRules.winnersSemiFinals,
    bestOfRules.winnersFinal,
    bestOfRules.losersEarly,
    bestOfRules.losersSemiFinal,
    bestOfRules.losersFinal,
  ];
  for (const bo of standardStages) {
    if (bo != null) {
      candidates.push(getMaxMapsForMatch(bo, 0));
    }
  }

  const gfBestOf = bestOfRules.grandFinal ?? bestOfRules.defaultBestOf;
  const gfAdvantage: 0 | 1 = grandFinalMode === "upper_advantage" ? 1 : 0;
  candidates.push(getMaxMapsForMatch(gfBestOf, gfAdvantage));

  if (grandFinalMode === "bracket_reset") {
    const gfResetBestOf =
      bestOfRules.grandFinalReset ??
      bestOfRules.grandFinal ??
      bestOfRules.defaultBestOf;
    candidates.push(getMaxMapsForMatch(gfResetBestOf, 0));
  }

  return Math.max(...candidates);
}

export interface BracketParticipant {
  steamId: string;
  seed: number;
}

export interface BracketMatchState {
  matchKey: string;
  bracketSection: CupMatchBracketSection;
  roundNumber: number;
  matchOrder: number;
  stageLabel: string;
  bestOf: CupBestOf;
  player1MapAdvantage: 0 | 1;
  status: CupMatchStatus;
  player1SteamId: string | null;
  player1Seed: number | null;
  player1Wins: number;
  player2SteamId: string | null;
  player2Seed: number | null;
  player2Wins: number;
  winnerSteamId: string | null;
  loserSteamId: string | null;
  nextWinnerMatchKey: string | null;
  nextWinnerSlot: 1 | 2 | null;
  nextLoserMatchKey: string | null;
  nextLoserSlot: 1 | 2 | null;
}

export interface GeneratedCupMatch extends BracketMatchState {
  roundFromEnd: number;
}

export interface PlannedMatchUpdate {
  matchKey: string;
  status: CupMatchStatus;
  player1MapAdvantage: 0 | 1;
  player1SteamId: string | null;
  player1Seed: number | null;
  player2SteamId: string | null;
  player2Seed: number | null;
  winnerSteamId: string | null;
  loserSteamId: string | null;
}

export interface PlannedCompetitionPodium {
  winnerSteamId: string;
  runnerUpSteamId: string;
  thirdPlaceSteamId: string | null;
}

export interface MatchAdvancementPlan {
  updates: PlannedMatchUpdate[];
  activatedResetMatchKey: string | null;
  skippedResetMatchKey: string | null;
  competitionCompleted: boolean;
  podium: PlannedCompetitionPodium | null;
}

export interface AffectedDownstreamMatch {
  matchKey: string;
  stageLabel: string;
  status: CupMatchStatus;
  player1SteamId: string | null;
  player2SteamId: string | null;
  winnerSteamId: string | null;
  hasResult: boolean;
  clearedSlots: (1 | 2)[];
}

export interface DownstreamResetPlan {
  affected: AffectedDownstreamMatch[];
  updates: PlannedMatchUpdate[];
}

export function nextPowerOfTwo(count: number): number {
  let size = 2;
  while (size < count) {
    size *= 2;
  }
  return size;
}

/**
 * Returns the standard power-of-2 fold seed order so top seeds receive Round 1
 * BYEs and cannot meet until the latest rounds.
 * E.g. size 16 -> [1, 16, 8, 9, 4, 13, 5, 12, 2, 15, 7, 10, 3, 14, 6, 11].
 */
export function buildBracketSeedOrder(bracketSize: number): number[] {
  if (
    !Number.isInteger(bracketSize) ||
    bracketSize < 2 ||
    bracketSize > 1024 ||
    (bracketSize & (bracketSize - 1)) !== 0
  ) {
    throw new Error(
      `bracketSize must be a power of 2 integer between 2 and 1024 (got ${bracketSize})`,
    );
  }
  let order = [1, 2];
  while (order.length < bracketSize) {
    const sum = order.length * 2 + 1;
    const next: number[] = [];
    for (const seed of order) {
      next.push(seed, sum - seed);
    }
    order = next;
  }
  return order;
}

/**
 * Resolves the Best-Of format (`1 | 3 | 5 | 7`) for a bracket match based on its
 * section and distance from the section's final (`roundFromEnd`).
 *
 * - `winners`: `1` = Final, `2` = Semi-Final, `3` = Quarter-Final, `4+` = earlier round.
 * - `losers`: `1` = Losers Final, `2` = Losers Semi-Final, `3+` = earlier round.
 * - `third_place`: uses `rules.thirdPlace`.
 * - `grand_final`: `1` = GF-1 (`rules.grandFinal`), `0` = GF-2 Reset (`rules.grandFinalReset ?? rules.grandFinal`).
 */
export function resolveMatchBestOf(
  bracketSection: CupMatchBracketSection,
  roundFromEnd: number,
  rules: CupBestOfRules,
  format?: CupFormat,
): CupBestOf {
  switch (bracketSection) {
    case "third_place":
      return rules.thirdPlace ?? rules.defaultBestOf;
    case "grand_final":
      if (roundFromEnd === 0) {
        return rules.grandFinalReset ?? rules.grandFinal ?? rules.defaultBestOf;
      }
      return rules.grandFinal ?? rules.defaultBestOf;
    case "losers":
      if (roundFromEnd === 1) {
        return rules.losersFinal ?? rules.defaultBestOf;
      }
      if (roundFromEnd === 2) {
        return rules.losersSemiFinal ?? rules.defaultBestOf;
      }
      return rules.losersEarly ?? rules.defaultBestOf;
    case "winners":
    default:
      if (roundFromEnd === 1) {
        if (format === "single_elim") {
          return rules.grandFinal ?? rules.winnersFinal ?? rules.defaultBestOf;
        }
        return rules.winnersFinal ?? rules.defaultBestOf;
      }
      if (roundFromEnd === 2) {
        if (format === "single_elim") {
          return (
            rules.semiFinals ?? rules.winnersSemiFinals ?? rules.defaultBestOf
          );
        }
        return (
          rules.winnersSemiFinals ?? rules.semiFinals ?? rules.defaultBestOf
        );
      }
      if (roundFromEnd === 3) {
        return rules.quarterFinals ?? rules.defaultBestOf;
      }
      return rules.defaultBestOf;
  }
}

function getWinnersStageLabel(
  roundNumber: number,
  roundFromEnd: number,
  format: CupFormat,
): string {
  const prefix = format === "double_elim" ? "Winners " : "";
  if (roundFromEnd === 1) {
    return `${prefix}Final`;
  }
  if (roundFromEnd === 2) {
    return `${prefix}Semi-Final`;
  }
  if (roundFromEnd === 3) {
    return `${prefix}Quarter-Final`;
  }
  return `${prefix}Round ${roundNumber}`;
}

function getLosersStageLabel(
  roundNumber: number,
  roundFromEnd: number,
): string {
  if (roundFromEnd === 1) {
    return "Losers Final";
  }
  if (roundFromEnd === 2) {
    return "Losers Semi-Final";
  }
  return `Losers Round ${roundNumber}`;
}

function normalizeAndValidateParticipants(
  participants: readonly BracketParticipant[],
): BracketParticipant[] {
  if (
    participants.length < CUP_MIN_PLAYERS_LIMIT ||
    participants.length > CUP_MAX_PLAYERS_LIMIT
  ) {
    throw new Error(
      `Bracket requires between ${CUP_MIN_PLAYERS_LIMIT} and ${CUP_MAX_PLAYERS_LIMIT} participants (got ${participants.length})`,
    );
  }
  const seen = new Set<string>();
  const sorted = [...participants].sort((a, b) => {
    if (a.seed !== b.seed) {
      return a.seed - b.seed;
    }
    return a.steamId.localeCompare(b.steamId);
  });
  return sorted.map((p, idx) => {
    if (seen.has(p.steamId)) {
      throw new Error(`Duplicate participant steamId "${p.steamId}"`);
    }
    seen.add(p.steamId);
    return {
      steamId: p.steamId,
      seed: idx + 1,
    };
  });
}

function cloneMatch<T extends BracketMatchState>(match: T): T {
  return { ...match };
}

function isSlotFedByBye(
  matches: Iterable<BracketMatchState>,
  targetMatchKey: string,
  slot: 1 | 2,
): boolean {
  for (const m of matches) {
    if (m.status !== "bye") {
      continue;
    }
    if (
      m.nextWinnerMatchKey === targetMatchKey &&
      m.nextWinnerSlot === slot &&
      m.winnerSteamId === null
    ) {
      return true;
    }
    if (
      m.nextLoserMatchKey === targetMatchKey &&
      m.nextLoserSlot === slot &&
      m.loserSteamId === null
    ) {
      return true;
    }
  }
  return false;
}

function setMatchSlot(
  match: BracketMatchState,
  slot: 1 | 2,
  steamId: string | null,
  seed: number | null,
): void {
  if (slot === 1) {
    match.player1SteamId = steamId;
    match.player1Seed = seed;
  } else {
    match.player2SteamId = steamId;
    match.player2Seed = seed;
  }
}

function snapshotUpdate(match: BracketMatchState): PlannedMatchUpdate {
  return {
    matchKey: match.matchKey,
    status: match.status,
    player1MapAdvantage: match.player1MapAdvantage,
    player1SteamId: match.player1SteamId,
    player1Seed: match.player1Seed,
    player2SteamId: match.player2SteamId,
    player2Seed: match.player2Seed,
    winnerSteamId: match.winnerSteamId,
    loserSteamId: match.loserSteamId,
  };
}

function propagateByesFromQueue(
  matchMap: Map<string, BracketMatchState>,
  initialKeys: string[],
  dirtyKeys: Set<string>,
): void {
  const queue = [...initialKeys];
  while (queue.length > 0) {
    const key = queue.shift()!;
    const m = matchMap.get(key);
    if (!m || m.status !== "bye") {
      continue;
    }

    const winnerSeed =
      m.winnerSteamId === m.player1SteamId
        ? m.player1Seed
        : m.winnerSteamId === m.player2SteamId
          ? m.player2Seed
          : null;

    if (m.nextWinnerMatchKey && m.nextWinnerSlot) {
      const next = matchMap.get(m.nextWinnerMatchKey);
      if (next) {
        if (m.winnerSteamId !== null) {
          setMatchSlot(next, m.nextWinnerSlot, m.winnerSteamId, winnerSeed);
          dirtyKeys.add(next.matchKey);
        }
        const resolved = trySetReadyOrBye(matchMap, next);
        if (resolved) {
          dirtyKeys.add(next.matchKey);
          if (next.status === "bye") {
            queue.push(next.matchKey);
          }
        }
      }
    }

    if (m.nextLoserMatchKey && m.nextLoserSlot) {
      const nextLoser = matchMap.get(m.nextLoserMatchKey);
      if (nextLoser) {
        const resolved = trySetReadyOrBye(matchMap, nextLoser);
        if (resolved) {
          dirtyKeys.add(nextLoser.matchKey);
          if (nextLoser.status === "bye") {
            queue.push(nextLoser.matchKey);
          }
        }
      }
    }
  }
}

function trySetReadyOrBye(
  matchMap: Map<string, BracketMatchState>,
  match: BracketMatchState,
): boolean {
  if (match.status === "completed" || match.status === "bye") {
    return false;
  }

  const p1 = match.player1SteamId;
  const p2 = match.player2SteamId;

  if (p1 !== null && p2 !== null) {
    if (match.status === "pending") {
      match.status = "ready";
      return true;
    }
    return false;
  }

  const slot1Bye = p1 === null && isSlotFedByBye(matchMap.values(), match.matchKey, 1);
  const slot2Bye = p2 === null && isSlotFedByBye(matchMap.values(), match.matchKey, 2);

  if (p1 !== null && slot2Bye) {
    match.status = "bye";
    match.winnerSteamId = p1;
    match.loserSteamId = null;
    return true;
  }
  if (p2 !== null && slot1Bye) {
    match.status = "bye";
    match.winnerSteamId = p2;
    match.loserSteamId = null;
    return true;
  }
  if (slot1Bye && slot2Bye) {
    match.status = "bye";
    match.winnerSteamId = null;
    match.loserSteamId = null;
    return true;
  }

  return false;
}

/**
 * Generates a deterministic Single Elimination bracket for 2..128 participants
 * with top-seed Round 1 BYEs and an optional 3rd-place decider match (`3P-1`).
 */
export function generateSingleElimBracket(
  participants: readonly BracketParticipant[],
  options: {
    bestOfRules: CupBestOfRules;
    hasThirdPlaceMatch?: boolean;
  },
): GeneratedCupMatch[] {
  const seeded = normalizeAndValidateParticipants(participants);
  const bracketSize = nextPowerOfTwo(seeded.length);
  const totalRounds = Math.log2(bracketSize);
  const seedOrder = buildBracketSeedOrder(bracketSize);
  const bySeed = new Map<number, BracketParticipant>();
  for (const p of seeded) {
    bySeed.set(p.seed, p);
  }

  const includeThirdPlace =
    Boolean(options.hasThirdPlaceMatch) && seeded.length >= 3;
  const generated: GeneratedCupMatch[] = [];

  for (let round = 1; round <= totalRounds; round++) {
    const matchCount = bracketSize / Math.pow(2, round);
    const roundFromEnd = totalRounds - round + 1;
    const stageLabel = getWinnersStageLabel(round, roundFromEnd, "single_elim");
    const bestOf = resolveMatchBestOf(
      "winners",
      roundFromEnd,
      options.bestOfRules,
      "single_elim",
    );

    for (let m = 1; m <= matchCount; m++) {
      const matchKey = `W${round}-${m}`;
      const nextWinnerMatchKey =
        round < totalRounds ? `W${round + 1}-${Math.ceil(m / 2)}` : null;
      const nextWinnerSlot: 1 | 2 | null =
        round < totalRounds ? (m % 2 === 1 ? 1 : 2) : null;

      let nextLoserMatchKey: string | null = null;
      let nextLoserSlot: 1 | 2 | null = null;
      if (includeThirdPlace && roundFromEnd === 2) {
        nextLoserMatchKey = "3P-1";
        nextLoserSlot = m === 1 ? 1 : 2;
      }

      let p1: BracketParticipant | null = null;
      let p2: BracketParticipant | null = null;
      if (round === 1) {
        const seedA = seedOrder[(m - 1) * 2]!;
        const seedB = seedOrder[(m - 1) * 2 + 1]!;
        p1 = bySeed.get(seedA) ?? null;
        p2 = bySeed.get(seedB) ?? null;
      }

      let status: CupMatchStatus = "pending";
      let winnerSteamId: string | null = null;
      if (round === 1) {
        if (p1 && p2) {
          status = "ready";
        } else if (p1 || p2) {
          status = "bye";
          winnerSteamId = (p1 ?? p2)!.steamId;
        } else {
          status = "bye";
        }
      }

      generated.push({
        matchKey,
        bracketSection: "winners",
        roundNumber: round,
        matchOrder: m,
        roundFromEnd,
        stageLabel,
        bestOf,
        player1MapAdvantage: 0,
        status,
        player1SteamId: p1?.steamId ?? null,
        player1Seed: p1?.seed ?? null,
        player1Wins: 0,
        player2SteamId: p2?.steamId ?? null,
        player2Seed: p2?.seed ?? null,
        player2Wins: 0,
        winnerSteamId,
        loserSteamId: null,
        nextWinnerMatchKey,
        nextWinnerSlot,
        nextLoserMatchKey,
        nextLoserSlot,
      });
    }
  }

  if (includeThirdPlace) {
    generated.push({
      matchKey: "3P-1",
      bracketSection: "third_place",
      roundNumber: 1,
      matchOrder: 1,
      roundFromEnd: 1,
      stageLabel: "3rd Place Match",
      bestOf: resolveMatchBestOf(
        "third_place",
        1,
        options.bestOfRules,
        "single_elim",
      ),
      player1MapAdvantage: 0,
      status: "pending",
      player1SteamId: null,
      player1Seed: null,
      player1Wins: 0,
      player2SteamId: null,
      player2Seed: null,
      player2Wins: 0,
      winnerSteamId: null,
      loserSteamId: null,
      nextWinnerMatchKey: null,
      nextWinnerSlot: null,
      nextLoserMatchKey: null,
      nextLoserSlot: null,
    });
  }

  const matchMap = new Map<string, BracketMatchState>();
  for (const m of generated) {
    matchMap.set(m.matchKey, m);
  }
  const initialByes = generated
    .filter((m) => m.status === "bye")
    .map((m) => m.matchKey);
  propagateByesFromQueue(matchMap, initialByes, new Set());

  return generated;
}

/**
 * Generates a deterministic Double Elimination bracket for 2..128 participants
 * with top-seed Round 1 BYEs, alternating crossed Losers drop-in mapping to
 * prevent immediate rematches, and Grand Final configured as either
 * `bracket_reset` (`GF-1` + conditional `GF-2`) or `upper_advantage`
 * (`GF-1` only, with Upper Bracket champion starting 1-0).
 */
export function generateDoubleElimBracket(
  participants: readonly BracketParticipant[],
  options: {
    bestOfRules: CupBestOfRules;
    grandFinalMode?: CupGrandFinalMode;
  },
): GeneratedCupMatch[] {
  const seeded = normalizeAndValidateParticipants(participants);
  const bracketSize = nextPowerOfTwo(seeded.length);
  const winnersRounds = Math.log2(bracketSize);
  const losersRounds = 2 * (winnersRounds - 1);
  const grandFinalMode: CupGrandFinalMode =
    options.grandFinalMode ?? "bracket_reset";
  const gfBestOf = resolveMatchBestOf(
    "grand_final",
    1,
    options.bestOfRules,
    "double_elim",
  );
  if (grandFinalMode === "upper_advantage" && gfBestOf < 3) {
    throw new Error(
      `Double Elimination upper_advantage Grand Final requires bestOf >= 3 (got ${gfBestOf})`,
    );
  }
  const seedOrder = buildBracketSeedOrder(bracketSize);
  const bySeed = new Map<number, BracketParticipant>();
  for (const p of seeded) {
    bySeed.set(p.seed, p);
  }

  const generated: GeneratedCupMatch[] = [];

  // 1. Winners Bracket
  for (let round = 1; round <= winnersRounds; round++) {
    const matchCount = bracketSize / Math.pow(2, round);
    const roundFromEnd = winnersRounds - round + 1;
    const stageLabel = getWinnersStageLabel(round, roundFromEnd, "double_elim");
    const bestOf = resolveMatchBestOf(
      "winners",
      roundFromEnd,
      options.bestOfRules,
      "double_elim",
    );

    for (let m = 1; m <= matchCount; m++) {
      const matchKey = `W${round}-${m}`;
      const isWinnersFinal = round === winnersRounds;
      const nextWinnerMatchKey = isWinnersFinal
        ? "GF-1"
        : `W${round + 1}-${Math.ceil(m / 2)}`;
      const nextWinnerSlot: 1 | 2 = isWinnersFinal
        ? 1
        : m % 2 === 1
          ? 1
          : 2;

      let nextLoserMatchKey: string | null;
      let nextLoserSlot: 1 | 2 | null;
      if (winnersRounds === 1) {
        // 2-player Double Elim: loser of W1-1 goes directly to GF-1 slot 2
        nextLoserMatchKey = "GF-1";
        nextLoserSlot = 2;
      } else if (round === 1) {
        nextLoserMatchKey = `L1-${Math.ceil(m / 2)}`;
        nextLoserSlot = m % 2 === 1 ? 1 : 2;
      } else {
        const targetRound = 2 * (round - 1);
        const targetCount = bracketSize / Math.pow(2, round);
        // Alternating reverse/straight drop-in keeps winners-drop players away
        // from the opponents they defeated in the prior Winners round.
        const targetOrder = round % 2 === 0 ? targetCount - m + 1 : m;
        nextLoserMatchKey = `L${targetRound}-${targetOrder}`;
        nextLoserSlot = 2;
      }

      let p1: BracketParticipant | null = null;
      let p2: BracketParticipant | null = null;
      if (round === 1) {
        const seedA = seedOrder[(m - 1) * 2]!;
        const seedB = seedOrder[(m - 1) * 2 + 1]!;
        p1 = bySeed.get(seedA) ?? null;
        p2 = bySeed.get(seedB) ?? null;
      }

      let status: CupMatchStatus = "pending";
      let winnerSteamId: string | null = null;
      if (round === 1) {
        if (p1 && p2) {
          status = "ready";
        } else if (p1 || p2) {
          status = "bye";
          winnerSteamId = (p1 ?? p2)!.steamId;
        } else {
          status = "bye";
        }
      }

      generated.push({
        matchKey,
        bracketSection: "winners",
        roundNumber: round,
        matchOrder: m,
        roundFromEnd,
        stageLabel,
        bestOf,
        player1MapAdvantage: 0,
        status,
        player1SteamId: p1?.steamId ?? null,
        player1Seed: p1?.seed ?? null,
        player1Wins: 0,
        player2SteamId: p2?.steamId ?? null,
        player2Seed: p2?.seed ?? null,
        player2Wins: 0,
        winnerSteamId,
        loserSteamId: null,
        nextWinnerMatchKey,
        nextWinnerSlot,
        nextLoserMatchKey,
        nextLoserSlot,
      });
    }
  }

  // 2. Losers Bracket (0 rounds when bracketSize === 2)
  for (let lRound = 1; lRound <= losersRounds; lRound++) {
    const pairIndex = Math.ceil(lRound / 2); // 1 .. winnersRounds - 1
    const matchCount = bracketSize / Math.pow(2, pairIndex + 1);
    const roundFromEnd = losersRounds - lRound + 1;
    const stageLabel = getLosersStageLabel(lRound, roundFromEnd);
    const bestOf = resolveMatchBestOf(
      "losers",
      roundFromEnd,
      options.bestOfRules,
      "double_elim",
    );
    const isOddRound = lRound % 2 === 1;
    const isLosersFinal = lRound === losersRounds;

    for (let m = 1; m <= matchCount; m++) {
      const matchKey = `L${lRound}-${m}`;
      let nextWinnerMatchKey: string;
      let nextWinnerSlot: 1 | 2;
      if (isLosersFinal) {
        nextWinnerMatchKey = "GF-1";
        nextWinnerSlot = 2;
      } else if (isOddRound) {
        nextWinnerMatchKey = `L${lRound + 1}-${m}`;
        nextWinnerSlot = 1;
      } else {
        nextWinnerMatchKey = `L${lRound + 1}-${Math.ceil(m / 2)}`;
        nextWinnerSlot = m % 2 === 1 ? 1 : 2;
      }

      generated.push({
        matchKey,
        bracketSection: "losers",
        roundNumber: lRound,
        matchOrder: m,
        roundFromEnd,
        stageLabel,
        bestOf,
        player1MapAdvantage: 0,
        status: "pending",
        player1SteamId: null,
        player1Seed: null,
        player1Wins: 0,
        player2SteamId: null,
        player2Seed: null,
        player2Wins: 0,
        winnerSteamId: null,
        loserSteamId: null,
        nextWinnerMatchKey,
        nextWinnerSlot,
        nextLoserMatchKey: null,
        nextLoserSlot: null,
      });
    }
  }

  // 3. Grand Final (GF-1) and conditional Reset (GF-2)
  const isUpperAdvantage = grandFinalMode === "upper_advantage";
  generated.push({
    matchKey: "GF-1",
    bracketSection: "grand_final",
    roundNumber: 1,
    matchOrder: 1,
    roundFromEnd: 1,
    stageLabel: "Grand Final",
    bestOf: gfBestOf,
    player1MapAdvantage: isUpperAdvantage ? 1 : 0,
    status: "pending",
    player1SteamId: null,
    player1Seed: null,
    player1Wins: isUpperAdvantage ? 1 : 0,
    player2SteamId: null,
    player2Seed: null,
    player2Wins: 0,
    winnerSteamId: null,
    loserSteamId: null,
    nextWinnerMatchKey: null,
    nextWinnerSlot: null,
    nextLoserMatchKey: null,
    nextLoserSlot: null,
  });

  if (grandFinalMode === "bracket_reset") {
    generated.push({
      matchKey: "GF-2",
      bracketSection: "grand_final",
      roundNumber: 2,
      matchOrder: 1,
      roundFromEnd: 0,
      stageLabel: "Grand Final Reset",
      bestOf: resolveMatchBestOf(
        "grand_final",
        0,
        options.bestOfRules,
        "double_elim",
      ),
      player1MapAdvantage: 0,
      status: "pending",
      player1SteamId: null,
      player1Seed: null,
      player1Wins: 0,
      player2SteamId: null,
      player2Seed: null,
      player2Wins: 0,
      winnerSteamId: null,
      loserSteamId: null,
      nextWinnerMatchKey: null,
      nextWinnerSlot: null,
      nextLoserMatchKey: null,
      nextLoserSlot: null,
    });
  }

  const matchMap = new Map<string, BracketMatchState>();
  for (const m of generated) {
    matchMap.set(m.matchKey, m);
  }
  const initialByes = generated
    .filter((m) => m.status === "bye")
    .map((m) => m.matchKey);
  propagateByesFromQueue(matchMap, initialByes, new Set());

  return generated;
}

function findLosersFinalLoser(
  matchMap: Map<string, BracketMatchState>,
): string | null {
  let latest: BracketMatchState | null = null;
  for (const m of matchMap.values()) {
    if (m.bracketSection !== "losers") {
      continue;
    }
    if (!latest || m.roundNumber > latest.roundNumber) {
      latest = m;
    }
  }
  return latest?.loserSteamId ?? null;
}

function findWinnersFinalMatch(
  matchMap: Map<string, BracketMatchState>,
): BracketMatchState | null {
  let latest: BracketMatchState | null = null;
  for (const m of matchMap.values()) {
    if (m.bracketSection !== "winners") {
      continue;
    }
    if (!latest || m.roundNumber > latest.roundNumber) {
      latest = m;
    }
  }
  return latest;
}

/**
 * Pure helper computing all match state updates, downstream BYE auto-resolutions,
 * conditional `GF-2` activation/skip, and final podium completion when a match
 * concludes with `winnerSteamId`.
 */
export function planMatchAdvancement(
  matches: readonly BracketMatchState[],
  matchKey: string,
  winnerSteamId: string,
  options?: { grandFinalMode?: CupGrandFinalMode },
): MatchAdvancementPlan {
  const matchMap = new Map<string, BracketMatchState>();
  for (const m of matches) {
    matchMap.set(m.matchKey, cloneMatch(m));
  }

  const current = matchMap.get(matchKey);
  if (!current) {
    throw new Error(`Match "${matchKey}" not found in bracket`);
  }
  if (
    current.player1SteamId === null ||
    current.player2SteamId === null
  ) {
    throw new Error(`Match "${matchKey}" does not have two assigned players`);
  }
  if (
    winnerSteamId !== current.player1SteamId &&
    winnerSteamId !== current.player2SteamId
  ) {
    throw new Error(
      `Winner "${winnerSteamId}" is not a participant in match "${matchKey}"`,
    );
  }

  const winnerIsP1 = winnerSteamId === current.player1SteamId;
  const loserSteamId = winnerIsP1
    ? current.player2SteamId
    : current.player1SteamId;
  const winnerSeed = winnerIsP1 ? current.player1Seed : current.player2Seed;
  const loserSeed = winnerIsP1 ? current.player2Seed : current.player1Seed;

  current.status = "completed";
  current.winnerSteamId = winnerSteamId;
  current.loserSteamId = loserSteamId;

  const dirtyKeys = new Set<string>([matchKey]);
  const byeQueue: string[] = [];
  let activatedResetMatchKey: string | null = null;
  let skippedResetMatchKey: string | null = null;
  let competitionCompleted = false;
  let podium: PlannedCompetitionPodium | null = null;

  if (current.bracketSection === "grand_final" && current.roundNumber === 1) {
    const gf2 = matchMap.get("GF-2") ?? null;
    const grandFinalMode: CupGrandFinalMode =
      options?.grandFinalMode ??
      (current.player1MapAdvantage === 1 ? "upper_advantage" : "bracket_reset");
    const allowReset = grandFinalMode === "bracket_reset" && gf2 !== null;
    const winnersChampWon = winnerSteamId === current.player1SteamId;

    if (winnersChampWon) {
      if (gf2) {
        gf2.status = "bye";
        gf2.player1SteamId = null;
        gf2.player1Seed = null;
        gf2.player2SteamId = null;
        gf2.player2Seed = null;
        gf2.winnerSteamId = null;
        gf2.loserSteamId = null;
        dirtyKeys.add(gf2.matchKey);
        skippedResetMatchKey = gf2.matchKey;
      }
      competitionCompleted = true;
      podium = {
        winnerSteamId,
        runnerUpSteamId: loserSteamId,
        thirdPlaceSteamId: findLosersFinalLoser(matchMap),
      };
    } else if (allowReset && gf2) {
      gf2.status = "ready";
      gf2.player1SteamId = current.player1SteamId;
      gf2.player1Seed = current.player1Seed;
      gf2.player2SteamId = current.player2SteamId;
      gf2.player2Seed = current.player2Seed;
      gf2.winnerSteamId = null;
      gf2.loserSteamId = null;
      dirtyKeys.add(gf2.matchKey);
      activatedResetMatchKey = gf2.matchKey;
    } else {
      competitionCompleted = true;
      podium = {
        winnerSteamId,
        runnerUpSteamId: loserSteamId,
        thirdPlaceSteamId: findLosersFinalLoser(matchMap),
      };
    }
  } else if (
    current.bracketSection === "grand_final" &&
    current.roundNumber === 2
  ) {
    competitionCompleted = true;
    podium = {
      winnerSteamId,
      runnerUpSteamId: loserSteamId,
      thirdPlaceSteamId: findLosersFinalLoser(matchMap),
    };
  } else {
    // Advance winner & loser along bracket edges
    if (current.nextWinnerMatchKey && current.nextWinnerSlot) {
      const nextWinner = matchMap.get(current.nextWinnerMatchKey);
      if (nextWinner) {
        setMatchSlot(
          nextWinner,
          current.nextWinnerSlot,
          winnerSteamId,
          winnerSeed,
        );
        dirtyKeys.add(nextWinner.matchKey);
        if (trySetReadyOrBye(matchMap, nextWinner) && nextWinner.status === "bye") {
          byeQueue.push(nextWinner.matchKey);
        }
      }
    }

    if (current.nextLoserMatchKey && current.nextLoserSlot) {
      const nextLoser = matchMap.get(current.nextLoserMatchKey);
      if (nextLoser) {
        setMatchSlot(
          nextLoser,
          current.nextLoserSlot,
          loserSteamId,
          loserSeed,
        );
        dirtyKeys.add(nextLoser.matchKey);
        if (trySetReadyOrBye(matchMap, nextLoser) && nextLoser.status === "bye") {
          byeQueue.push(nextLoser.matchKey);
        }
      }
    }

    if (byeQueue.length > 0) {
      propagateByesFromQueue(matchMap, byeQueue, dirtyKeys);
    }

    // Check Single Elimination completion (no GF-1 present)
    if (!matchMap.has("GF-1")) {
      const finalMatch = findWinnersFinalMatch(matchMap);
      const thirdPlaceMatch = matchMap.get("3P-1") ?? null;
      const finalDone = finalMatch?.status === "completed";
      const thirdDone =
        !thirdPlaceMatch ||
        thirdPlaceMatch.status === "completed" ||
        thirdPlaceMatch.status === "bye";

      if (finalDone && finalMatch.winnerSteamId && finalMatch.loserSteamId && thirdDone) {
        competitionCompleted = true;
        podium = {
          winnerSteamId: finalMatch.winnerSteamId,
          runnerUpSteamId: finalMatch.loserSteamId,
          thirdPlaceSteamId: thirdPlaceMatch?.winnerSteamId ?? null,
        };
      }
    }
  }

  const updates: PlannedMatchUpdate[] = [];
  for (const m of matches) {
    if (dirtyKeys.has(m.matchKey)) {
      updates.push(snapshotUpdate(matchMap.get(m.matchKey)!));
    }
  }

  return {
    updates,
    activatedResetMatchKey,
    skippedResetMatchKey,
    competitionCompleted,
    podium,
  };
}

function getOutgoingEdges(
  match: BracketMatchState,
  matchMap: Map<string, BracketMatchState>,
): Array<{ toKey: string; slot: 1 | 2 }> {
  const edges: Array<{ toKey: string; slot: 1 | 2 }> = [];
  if (match.nextWinnerMatchKey && match.nextWinnerSlot) {
    edges.push({ toKey: match.nextWinnerMatchKey, slot: match.nextWinnerSlot });
  }
  if (match.nextLoserMatchKey && match.nextLoserSlot) {
    edges.push({ toKey: match.nextLoserMatchKey, slot: match.nextLoserSlot });
  }
  if (
    match.bracketSection === "grand_final" &&
    match.roundNumber === 1 &&
    matchMap.has("GF-2")
  ) {
    edges.push({ toKey: "GF-2", slot: 1 });
    edges.push({ toKey: "GF-2", slot: 2 });
  }
  return edges;
}

/**
 * Finds all transitively downstream matches affected if the result of
 * `sourceMatchKey` is changed or undone, and computes the exact reset updates
 * preserving unrelated sibling slots (such as Round 1 BYE winners).
 */
export function planDownstreamCascadeReset(
  matches: readonly BracketMatchState[],
  sourceMatchKey: string,
): DownstreamResetPlan {
  const matchMap = new Map<string, BracketMatchState>();
  for (const m of matches) {
    matchMap.set(m.matchKey, cloneMatch(m));
  }

  const source = matchMap.get(sourceMatchKey);
  if (!source) {
    throw new Error(`Match "${sourceMatchKey}" not found in bracket`);
  }

  // BFS collecting every downstream match and which of its slots were fed from the reset chain
  const clearedSlotsByKey = new Map<string, Set<1 | 2>>();
  const visitedEdges = new Set<string>();
  const traversalOrder: string[] = [];
  const seenInOrder = new Set<string>();
  const queue: BracketMatchState[] = [source];

  while (queue.length > 0) {
    const curr = queue.shift()!;
    for (const edge of getOutgoingEdges(curr, matchMap)) {
      const target = matchMap.get(edge.toKey);
      if (!target) {
        continue;
      }
      const edgeId = `${curr.matchKey}->${edge.toKey}:${edge.slot}`;
      if (visitedEdges.has(edgeId)) {
        continue;
      }
      visitedEdges.add(edgeId);

      let slotSet = clearedSlotsByKey.get(edge.toKey);
      if (!slotSet) {
        slotSet = new Set<1 | 2>();
        clearedSlotsByKey.set(edge.toKey, slotSet);
      }
      slotSet.add(edge.slot);

      if (!seenInOrder.has(edge.toKey)) {
        seenInOrder.add(edge.toKey);
        traversalOrder.push(edge.toKey);
        queue.push(target);
      }
    }
  }

  const affected: AffectedDownstreamMatch[] = [];
  const updates: PlannedMatchUpdate[] = [];

  for (const key of traversalOrder) {
    const original = matches.find((m) => m.matchKey === key)!;
    const target = matchMap.get(key)!;
    const clearedSlots = [...(clearedSlotsByKey.get(key) ?? [])].sort(
      (a, b) => a - b,
    ) as (1 | 2)[];

    const hasPlayerInClearedSlot = clearedSlots.some((slot) =>
      slot === 1
        ? original.player1SteamId !== null
        : original.player2SteamId !== null,
    );
    const hasResult =
      original.status === "completed" ||
      original.winnerSteamId !== null ||
      (original.bracketSection === "grand_final" &&
        original.roundNumber === 2 &&
        original.status === "bye");
    const isAffected =
      hasResult ||
      hasPlayerInClearedSlot ||
      original.status === "ready" ||
      original.status === "in_progress" ||
      (original.status === "bye" && hasPlayerInClearedSlot);

    if (!isAffected) {
      continue;
    }

    affected.push({
      matchKey: original.matchKey,
      stageLabel: original.stageLabel,
      status: original.status,
      player1SteamId: original.player1SteamId,
      player2SteamId: original.player2SteamId,
      winnerSteamId: original.winnerSteamId,
      hasResult,
      clearedSlots,
    });

    for (const slot of clearedSlots) {
      setMatchSlot(target, slot, null, null);
    }
    target.status = "pending";
    target.winnerSteamId = null;
    target.loserSteamId = null;
    updates.push(snapshotUpdate(target));
  }

  return { affected, updates };
}

/**
 * Convenience helper returning the list of affected downstream matches for
 * host confirmation UIs before overriding a completed match's winner.
 */
export function findDownstreamAffectedMatches(
  matches: readonly BracketMatchState[],
  sourceMatchKey: string,
): AffectedDownstreamMatch[] {
  return planDownstreamCascadeReset(matches, sourceMatchKey).affected;
}
