import {
  COMPETITION_MAP_SLUG_REGEX,
  type CupVetoMode,
  type CupVetoStatus,
} from "./constants.js";

export type ActiveCupVetoMode = Exclude<CupVetoMode, "none">;
export type CupVetoActor = "A" | "B";
export type CupVetoTurnAction = "ban" | "pick";

export interface CupVetoPlannedStep {
  stepIndex: number;
  action: CupVetoTurnAction;
  actor: CupVetoActor;
}

export interface CupVetoStepRecord {
  stepIndex: number;
  action: CupVetoTurnAction | "decider";
  actor: CupVetoActor | "auto";
  actorSteamId: string | null;
  mapSlug: string;
  at?: string;
}

export interface CupVetoTurn {
  stepIndex: number;
  action: CupVetoTurnAction;
  actor: CupVetoActor;
  actorSteamId: string;
  remainingMaps: readonly string[];
}

export interface CupVetoState {
  mode: ActiveCupVetoMode;
  status: CupVetoStatus;
  poolMaps: string[];
  maxMaps: number;
  coinTossWinnerSteamId: string;
  firstActorSteamId: string;
  secondActorSteamId: string;
  currentStepIndex: number;
  steps: CupVetoStepRecord[];
  pickedMaps: string[];
  bannedMaps: string[];
  remainingMaps: string[];
}

export interface InitializeVetoStateInput {
  mode: ActiveCupVetoMode;
  poolMaps: readonly string[];
  maxMaps: number;
  player1SteamId: string;
  player2SteamId: string;
  coinTossWinnerSteamId?: string;
  coinTossRoll?: number;
  rng?: () => number;
  at?: string;
}

export interface ApplyVetoActionInput {
  actorSteamId: string;
  mapSlug: string;
  at?: string;
}

function normalizePoolMaps(poolMaps: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of poolMaps) {
    const slug = raw.trim().toLowerCase();
    if (!COMPETITION_MAP_SLUG_REGEX.test(slug)) {
      throw new Error(`Invalid map slug "${raw}" in veto pool`);
    }
    if (!seen.has(slug)) {
      seen.add(slug);
      out.push(slug);
    }
  }
  return out;
}

/**
 * Builds the deterministic step-by-step A/B alternating ban/pick sequence
 * for a map pool of size `poolSize` (`P`) and `maxMaps` (`M`), leaving
 * 1 map remaining as the automatic Decider (`Map M`).
 *
 * - `totalSteps = P - 1`
 * - `bansCount = P - M`
 * - `picksCount = M - 1`
 * - Turns strictly alternate: `stepIndex % 2 === 0 ? "A" : "B"`
 * - `ban_first`: all bans first, then picks
 * - `pick_first`: all picks first, then bans
 */
export function buildVetoSequence(
  mode: ActiveCupVetoMode,
  poolSize: number,
  maxMaps: number,
): CupVetoPlannedStep[] {
  if (!Number.isInteger(poolSize) || poolSize < 1) {
    throw new Error(`poolSize must be an integer >= 1 (got ${poolSize})`);
  }
  if (!Number.isInteger(maxMaps) || maxMaps < 1) {
    throw new Error(`maxMaps must be an integer >= 1 (got ${maxMaps})`);
  }
  if (poolSize < maxMaps) {
    throw new Error(
      `poolSize (${poolSize}) must be >= maxMaps (${maxMaps}) for map veto`,
    );
  }

  const totalSteps = poolSize - 1;
  const bansCount = poolSize - maxMaps;
  const picksCount = maxMaps - 1;
  const sequence: CupVetoPlannedStep[] = [];

  for (let stepIndex = 0; stepIndex < totalSteps; stepIndex++) {
    const actor: CupVetoActor = stepIndex % 2 === 0 ? "A" : "B";
    const action: CupVetoTurnAction =
      mode === "ban_first"
        ? stepIndex < bansCount
          ? "ban"
          : "pick"
        : stepIndex < picksCount
          ? "pick"
          : "ban";
    sequence.push({ stepIndex, action, actor });
  }

  return sequence;
}

/**
 * Initializes a deterministic coin-toss map veto state.
 * If the pool has exactly 1 map (`P = M = 1`), immediately completes with that
 * map assigned as the Decider.
 */
export function initializeVetoState(
  input: InitializeVetoStateInput,
): CupVetoState {
  const poolMaps = normalizePoolMaps(input.poolMaps);
  if (input.player1SteamId === input.player2SteamId) {
    throw new Error("Veto participants must have distinct SteamIDs");
  }
  // Validates poolSize >= maxMaps >= 1
  buildVetoSequence(input.mode, poolMaps.length, input.maxMaps);

  let coinTossWinnerSteamId: string;
  if (input.coinTossWinnerSteamId !== undefined) {
    if (
      input.coinTossWinnerSteamId !== input.player1SteamId &&
      input.coinTossWinnerSteamId !== input.player2SteamId
    ) {
      throw new Error(
        `coinTossWinnerSteamId "${input.coinTossWinnerSteamId}" is not one of the match participants`,
      );
    }
    coinTossWinnerSteamId = input.coinTossWinnerSteamId;
  } else if (input.coinTossRoll !== undefined) {
    coinTossWinnerSteamId =
      Math.abs(Math.trunc(input.coinTossRoll)) % 2 === 0
        ? input.player1SteamId
        : input.player2SteamId;
  } else {
    const rng = input.rng ?? Math.random;
    coinTossWinnerSteamId =
      rng() < 0.5 ? input.player1SteamId : input.player2SteamId;
  }

  const firstActorSteamId = coinTossWinnerSteamId;
  const secondActorSteamId =
    firstActorSteamId === input.player1SteamId
      ? input.player2SteamId
      : input.player1SteamId;

  if (poolMaps.length === 1) {
    const deciderMap = poolMaps[0]!;
    const deciderStep: CupVetoStepRecord = {
      stepIndex: 0,
      action: "decider",
      actor: "auto",
      actorSteamId: null,
      mapSlug: deciderMap,
      ...(input.at !== undefined ? { at: input.at } : {}),
    };
    return {
      mode: input.mode,
      status: "completed",
      poolMaps,
      maxMaps: input.maxMaps,
      coinTossWinnerSteamId,
      firstActorSteamId,
      secondActorSteamId,
      currentStepIndex: 0,
      steps: [deciderStep],
      pickedMaps: [deciderMap],
      bannedMaps: [],
      remainingMaps: [],
    };
  }

  return {
    mode: input.mode,
    status: "in_progress",
    poolMaps,
    maxMaps: input.maxMaps,
    coinTossWinnerSteamId,
    firstActorSteamId,
    secondActorSteamId,
    currentStepIndex: 0,
    steps: [],
    pickedMaps: [],
    bannedMaps: [],
    remainingMaps: [...poolMaps],
  };
}

export function isVetoComplete(state: CupVetoState): boolean {
  return state.status === "completed";
}

export function getCurrentVetoTurn(state: CupVetoState): CupVetoTurn | null {
  if (isVetoComplete(state) || state.remainingMaps.length <= 1) {
    return null;
  }
  const sequence = buildVetoSequence(
    state.mode,
    state.poolMaps.length,
    state.maxMaps,
  );
  const planned = sequence[state.currentStepIndex];
  if (!planned) {
    return null;
  }
  return {
    stepIndex: planned.stepIndex,
    action: planned.action,
    actor: planned.actor,
    actorSteamId:
      planned.actor === "A"
        ? state.firstActorSteamId
        : state.secondActorSteamId,
    remainingMaps: [...state.remainingMaps],
  };
}

/**
 * Purely applies a single player's ban or pick action to the veto state,
 * enforcing turn ownership and pool membership. Automatically appends the final
 * remaining map as the Decider (`Map M`) and transitions to `"completed"`.
 */
export function applyVetoAction(
  state: CupVetoState,
  input: ApplyVetoActionInput,
): CupVetoState {
  if (isVetoComplete(state)) {
    throw new Error("Veto is already completed");
  }

  const turn = getCurrentVetoTurn(state);
  if (!turn) {
    throw new Error("No active veto turn is available");
  }

  if (input.actorSteamId !== turn.actorSteamId) {
    throw new Error(
      `It is not player "${input.actorSteamId}"'s turn to ${turn.action} (expected "${turn.actorSteamId}")`,
    );
  }

  const normalizedMap = input.mapSlug.trim().toLowerCase();
  if (!state.remainingMaps.includes(normalizedMap)) {
    throw new Error(
      `Map "${normalizedMap}" is not available in the remaining veto pool`,
    );
  }

  const stepRecord: CupVetoStepRecord = {
    stepIndex: turn.stepIndex,
    action: turn.action,
    actor: turn.actor,
    actorSteamId: turn.actorSteamId,
    mapSlug: normalizedMap,
    ...(input.at !== undefined ? { at: input.at } : {}),
  };

  const nextRemaining = state.remainingMaps.filter((m) => m !== normalizedMap);
  const nextPicked =
    turn.action === "pick"
      ? [...state.pickedMaps, normalizedMap]
      : [...state.pickedMaps];
  const nextBanned =
    turn.action === "ban"
      ? [...state.bannedMaps, normalizedMap]
      : [...state.bannedMaps];
  const nextSteps = [...state.steps, stepRecord];
  const nextStepIndex = state.currentStepIndex + 1;

  if (nextRemaining.length === 1) {
    const deciderMap = nextRemaining[0]!;
    const deciderStep: CupVetoStepRecord = {
      stepIndex: nextStepIndex,
      action: "decider",
      actor: "auto",
      actorSteamId: null,
      mapSlug: deciderMap,
      ...(input.at !== undefined ? { at: input.at } : {}),
    };
    return {
      ...state,
      status: "completed",
      currentStepIndex: nextStepIndex,
      steps: [...nextSteps, deciderStep],
      pickedMaps: [...nextPicked, deciderMap],
      bannedMaps: nextBanned,
      remainingMaps: [],
    };
  }

  return {
    ...state,
    status: "in_progress",
    currentStepIndex: nextStepIndex,
    steps: nextSteps,
    pickedMaps: nextPicked,
    bannedMaps: nextBanned,
    remainingMaps: nextRemaining,
  };
}
