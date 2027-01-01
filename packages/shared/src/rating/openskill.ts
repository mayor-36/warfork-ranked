import { ordinal, predictWin, rate, rating, type Rating } from "openskill";
import { isValidSteamId64, type MatchLog } from "../schemas/matchLog.js";

export const ALL_MAPS_SCOPE = "all" as const;
export const PROVISIONAL_MATCH_THRESHOLD = 5;
export const MAP_PROVISIONAL_MATCH_THRESHOLD = 3;
export const MIN_DUEL_DURATION_SECONDS = 120;
export const MIN_FORFEIT_DURATION_SECONDS = 60;
export const REQUIRED_RANKED_DUEL_TIMELIMIT_SECONDS = 600;
export const ALLOWED_RANKED_DUEL_VARIANTS: ReadonlySet<string> = new Set([
  "duel_ranked",
  "admin_manual",
]);

/**
 * Returns true when a match log satisfies the standard 10-minute timelimit
 * requirement for Duel tracking. Non-duel gametypes (e.g. ceremonial DM) are
 * unaffected and always return true.
 */
export function isTrackedDuelTimelimit(
  match: Pick<MatchLog, "gametype" | "timeLimitSeconds">,
): boolean {
  if (match.gametype !== "duel") {
    return true;
  }
  return match.timeLimitSeconds === REQUIRED_RANKED_DUEL_TIMELIMIT_SECONDS;
}

/**
 * Normalizes a map slug or name to trimmed lowercase.
 */
export function normalizeMapSlug(value: string | null | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}

/**
 * Returns the provisional match threshold for a given map scope:
 * 5 for overall regional ratings ("all"), 3 for individual map pools.
 */
export function getProvisionalMatchThreshold(mapName: string): number {
  const normalized = normalizeMapSlug(mapName);
  return normalized.length === 0 || normalized === ALL_MAPS_SCOPE
    ? PROVISIONAL_MATCH_THRESHOLD
    : MAP_PROVISIONAL_MATCH_THRESHOLD;
}

const DEFAULT_RATING = rating();
export const INITIAL_MU: number = DEFAULT_RATING.mu;
export const INITIAL_SIGMA: number = DEFAULT_RATING.sigma;
export const OPENSKILL_TAU: number = INITIAL_MU / 100;
export const IDLE_SIGMA_DRIFT_PER_DAY = 0.35;
export const DISPLAY_RATING_BASE = 1500;
export const DISPLAY_RATING_SCALE = 40;
const MS_PER_DAY = 86_400_000;

export interface PlayerRatingInput {
  mu: number;
  sigma: number;
  matchesPlayed: number;
  lastMatchAt?: Date | null;
}

export interface PlayerRatingUpdate {
  mu: number;
  sigma: number;
  ordinal: number;
  displayRating: number;
  displayDelta: number;
  matchesPlayed: number;
  isProvisional: boolean;
}

export interface DuelRatingResult {
  playerA: PlayerRatingUpdate;
  playerB: PlayerRatingUpdate;
}

export type DuelOutcome = "team0_win" | "team1_win" | "draw";

export type UnrankedReason =
  | "unsupported_gametype"
  | "invalid_team_size"
  | "invalid_team_index"
  | "invalid_forfeit"
  | "bot_present"
  | "missing_steam_id"
  | "duplicate_steam_id"
  | "non_standard_timelimit"
  | "too_short";

export type DuelEligibilityResult =
  | { isRanked: true; unrankedReason: null }
  | { isRanked: false; unrankedReason: UnrankedReason };

/**
 * Returns the fresh starting OpenSkill state for an unrated player.
 */
export function createInitialPlayerRating(): PlayerRatingInput {
  const initial = rating();
  return {
    mu: initial.mu,
    sigma: initial.sigma,
    matchesPlayed: 0,
    lastMatchAt: null,
  };
}

/**
 * Inflates uncertainty (`sigma`) over idle days between `lastMatchAt` and
 * `matchEndedAt`, capped at `INITIAL_SIGMA`, so returning players recalibrate faster.
 */
export function inflateSigmaForInactivity(
  sigma: number,
  lastMatchAt: Date | null | undefined,
  matchEndedAt: Date | null | undefined,
): number {
  if (!lastMatchAt || !matchEndedAt) {
    return sigma;
  }

  const elapsedMs = matchEndedAt.getTime() - lastMatchAt.getTime();
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) {
    return sigma;
  }

  if (sigma >= INITIAL_SIGMA) {
    return sigma;
  }

  const daysIdle = elapsedMs / MS_PER_DAY;
  const inflated = Math.sqrt(
    sigma * sigma + IDLE_SIGMA_DRIFT_PER_DAY * IDLE_SIGMA_DRIFT_PER_DAY * daysIdle,
  );
  return Math.min(INITIAL_SIGMA, inflated);
}

/**
 * Computes conservative OpenSkill ordinal: mu - 3 * sigma.
 */
export function toOrdinal(mu: number, sigma: number): number {
  return ordinal(rating({ mu, sigma }), { z: 3 });
}

/**
 * Converts OpenSkill `mu` into the scaled AFPS display rating centered at 1500.
 * Keeping `displayRating` based on skill `mu` (while gating leaderboards via
 * provisional thresholds and showing `±sigma` separately) prevents gaining
 * display rating from losses or dropping display rating during idle periods.
 */
export function toDisplayRating(mu: number, _sigma?: number): number {
  return Math.max(
    0,
    Math.round(DISPLAY_RATING_BASE + (mu - INITIAL_MU) * DISPLAY_RATING_SCALE),
  );
}

/**
 * Returns true if any participant on any team in the match log is a bot.
 */
export function hasBotParticipant(match: Pick<MatchLog, "teams">): boolean {
  return match.teams.some((team) =>
    team.players.some((player) => player.isBot),
  );
}

/**
 * Evaluates whether a match log satisfies ranked 1v1 Duel criteria.
 */
export function evaluateDuelEligibility(match: MatchLog): DuelEligibilityResult {
  if (match.gametype !== "duel") {
    return { isRanked: false, unrankedReason: "unsupported_gametype" };
  }

  if (
    !ALLOWED_RANKED_DUEL_VARIANTS.has(match.gametypeVariant.trim().toLowerCase())
  ) {
    return { isRanked: false, unrankedReason: "unsupported_gametype" };
  }

  if (match.teams.length !== 2) {
    return { isRanked: false, unrankedReason: "invalid_team_size" };
  }

  const team0 = match.teams[0];
  const team1 = match.teams[1];
  if (!team0 || !team1 || team0.players.length !== 1 || team1.players.length !== 1) {
    return { isRanked: false, unrankedReason: "invalid_team_size" };
  }

  const validTeamIndices =
    (team0.teamIndex === 0 && team1.teamIndex === 1) ||
    (team0.teamIndex === 1 && team1.teamIndex === 0);
  if (!validTeamIndices) {
    return { isRanked: false, unrankedReason: "invalid_team_index" };
  }

  if (
    match.forfeit &&
    match.forfeitWinnerTeam !== 0 &&
    match.forfeitWinnerTeam !== 1
  ) {
    return { isRanked: false, unrankedReason: "invalid_forfeit" };
  }

  const player0 = team0.players[0];
  const player1 = team1.players[0];
  if (!player0 || !player1) {
    return { isRanked: false, unrankedReason: "invalid_team_size" };
  }

  if (player0.isBot || player1.isBot) {
    return { isRanked: false, unrankedReason: "bot_present" };
  }

  if (
    player0.steamId === null ||
    player1.steamId === null ||
    !isValidSteamId64(player0.steamId) ||
    !isValidSteamId64(player1.steamId)
  ) {
    return { isRanked: false, unrankedReason: "missing_steam_id" };
  }

  if (player0.steamId === player1.steamId) {
    return { isRanked: false, unrankedReason: "duplicate_steam_id" };
  }

  if (match.timeLimitSeconds !== REQUIRED_RANKED_DUEL_TIMELIMIT_SECONDS) {
    return { isRanked: false, unrankedReason: "non_standard_timelimit" };
  }

  const meetsDuration =
    match.durationSeconds >= MIN_DUEL_DURATION_SECONDS ||
    (match.forfeit && match.durationSeconds >= MIN_FORFEIT_DURATION_SECONDS);

  if (!meetsDuration) {
    return { isRanked: false, unrankedReason: "too_short" };
  }

  return { isRanked: true, unrankedReason: null };
}

function buildPlayerUpdate(
  before: PlayerRatingInput,
  after: Rating,
  provisionalThreshold: number,
): PlayerRatingUpdate {
  const displayBefore = toDisplayRating(before.mu, before.sigma);
  const displayAfter = toDisplayRating(after.mu, after.sigma);
  const matchesPlayed = before.matchesPlayed + 1;

  return {
    mu: after.mu,
    sigma: after.sigma,
    ordinal: ordinal(after, { z: 3 }),
    displayRating: displayAfter,
    displayDelta: displayAfter - displayBefore,
    matchesPlayed,
    isProvisional: matchesPlayed < provisionalThreshold,
  };
}

/**
 * Computes deterministic Plackett-Luce rating updates for a 1v1 Duel match.
 */
export function rateDuelMatch(
  playerA: PlayerRatingInput,
  playerB: PlayerRatingInput,
  outcome: DuelOutcome,
  options?: { provisionalThreshold?: number; matchEndedAt?: Date | null },
): DuelRatingResult {
  const provisionalThreshold =
    options?.provisionalThreshold ?? PROVISIONAL_MATCH_THRESHOLD;
  const sigmaA = inflateSigmaForInactivity(
    playerA.sigma,
    playerA.lastMatchAt,
    options?.matchEndedAt,
  );
  const sigmaB = inflateSigmaForInactivity(
    playerB.sigma,
    playerB.lastMatchAt,
    options?.matchEndedAt,
  );
  const ratingA = rating({ mu: playerA.mu, sigma: sigmaA });
  const ratingB = rating({ mu: playerB.mu, sigma: sigmaB });

  const rank: [number, number] =
    outcome === "team0_win"
      ? [1, 2]
      : outcome === "team1_win"
        ? [2, 1]
        : [1, 1];

  const ratedTeams = rate([[ratingA], [ratingB]], {
    rank,
    tau: OPENSKILL_TAU,
  });
  const updatedA = ratedTeams[0]?.[0];
  const updatedB = ratedTeams[1]?.[0];

  if (!updatedA || !updatedB) {
    throw new Error("OpenSkill rate() returned an unexpected team structure");
  }

  return {
    playerA: buildPlayerUpdate(playerA, updatedA, provisionalThreshold),
    playerB: buildPlayerUpdate(playerB, updatedB, provisionalThreshold),
  };
}

/**
 * Predicts 1v1 Duel win probability for `playerA` against `playerB` using
 * OpenSkill's Plackett-Luce `predictWin` (returns a number in `(0, 1)`).
 */
export function predictDuelWinProbability(
  playerA: { mu: number; sigma: number },
  playerB: { mu: number; sigma: number },
): number {
  const sigmaA =
    Number.isFinite(playerA.sigma) && playerA.sigma > 0
      ? playerA.sigma
      : INITIAL_SIGMA;
  const sigmaB =
    Number.isFinite(playerB.sigma) && playerB.sigma > 0
      ? playerB.sigma
      : INITIAL_SIGMA;
  const muA = Number.isFinite(playerA.mu) ? playerA.mu : INITIAL_MU;
  const muB = Number.isFinite(playerB.mu) ? playerB.mu : INITIAL_MU;

  const probs = predictWin([
    [rating({ mu: muA, sigma: sigmaA })],
    [rating({ mu: muB, sigma: sigmaB })],
  ]);
  const p = probs[0] ?? 0.5;
  if (!Number.isFinite(p)) {
    return 0.5;
  }
  return Math.min(1 - 1e-12, Math.max(1e-12, p));
}
