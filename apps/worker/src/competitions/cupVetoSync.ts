import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import {
  applyVetoAction,
  COMPETITION_EVENT_NOTIFY_CHANNEL,
  getMaxMapsForMatch,
  initializeVetoState,
  isVetoComplete,
  normalizeMapSlug,
  type ActiveCupVetoMode,
  type CupBestOf,
  type CupVetoMode,
  type CupVetoState,
  type CupVetoVenue,
  type InternalVetoEvent,
} from "@warfork-ranked/shared";
import {
  competitions,
  cupMatches,
  cupMatchVetoes,
  cupSettings,
  type Database,
} from "@warfork-ranked/db";
import { defaultLogger, type Logger } from "../logger.js";

export interface CupServerAssignment {
  cupMatchId: number;
  competitionId: number;
  bestOf: number;
  player1MapAdvantage: number;
  vetoMode: CupVetoMode;
  vetoVenue: CupVetoVenue;
  vetoStatus: string;
  player1SteamId: string;
  player2SteamId: string;
  poolMaps: string[];
  pickedMaps: string[];
}

export interface CupAssignmentSnapshot {
  version: string;
  assignment: CupServerAssignment | null;
}

export interface VetoNotifyPayload {
  competitionType: "cup";
  eventType: "veto_started" | "veto_completed";
  competitionId: number;
  cupMatchId: number;
}

export type VetoEventProcessResult =
  | {
      status: 200;
      body: {
        status: "recorded" | "already_started" | "already_completed";
        eventType: "veto_started" | "veto_completed";
        cupMatchId: number;
        pickedMaps?: string[];
      };
    }
  | {
      status: 403 | 404 | 409 | 422;
      body: { error: string };
    };

export interface ProcessInternalVetoEventOptions {
  logger?: Logger;
  now?: () => Date;
}

function parseOccurredAt(
  raw: string | number | undefined,
  fallback: Date,
): Date {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    // Support epoch seconds or milliseconds
    const ms = raw < 10_000_000_000 ? raw * 1000 : raw;
    const d = new Date(ms);
    if (Number.isFinite(d.getTime())) {
      return d;
    }
  } else if (typeof raw === "string") {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) {
      return new Date(ms);
    }
  }
  return fallback;
}

function normalizeStepTimestamp(raw: string | number | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw === "number") {
    const ms = raw < 10_000_000_000 ? raw * 1000 : raw;
    return new Date(ms).toISOString();
  }
  return raw;
}

/**
 * Computes a deterministic 16-hex-char SHA-256 ETag/version for a server's
 * active cup assignment (or `null` when idle).
 */
export function computeCupAssignmentVersion(
  assignment: CupServerAssignment | null,
): string {
  const canonical =
    assignment === null
      ? "null"
      : JSON.stringify({
          cupMatchId: assignment.cupMatchId,
          competitionId: assignment.competitionId,
          bestOf: assignment.bestOf,
          player1MapAdvantage: assignment.player1MapAdvantage,
          vetoMode: assignment.vetoMode,
          vetoVenue: assignment.vetoVenue,
          vetoStatus: assignment.vetoStatus,
          player1SteamId: assignment.player1SteamId,
          player2SteamId: assignment.player2SteamId,
          poolMaps: [...assignment.poolMaps],
          pickedMaps: [...assignment.pickedMaps],
        });
  return createHash("sha256")
    .update(canonical, "utf8")
    .digest("hex")
    .slice(0, 16);
}

/**
 * Loads the active cup match assignment for an authenticated game server
 * (`GET /api/internal/cup-assignment`).
 */
export async function getCupAssignmentForServer(
  db: Database,
  serverId: number,
): Promise<CupAssignmentSnapshot> {
  const rows = await db
    .select({
      cupMatchId: cupMatches.id,
      competitionId: cupMatches.competitionId,
      bestOf: cupMatches.bestOf,
      player1MapAdvantage: cupMatches.player1MapAdvantage,
      player1SteamId: cupMatches.player1SteamId,
      player2SteamId: cupMatches.player2SteamId,
      mappoolSlugs: competitions.mappoolSlugs,
      vetoMode: cupSettings.vetoMode,
      vetoVenue: cupSettings.vetoVenue,
      vetoStatus: cupMatchVetoes.status,
      vetoPoolMaps: cupMatchVetoes.poolMaps,
      vetoPickedMaps: cupMatchVetoes.pickedMaps,
    })
    .from(cupMatches)
    .innerJoin(competitions, eq(competitions.id, cupMatches.competitionId))
    .innerJoin(cupSettings, eq(cupSettings.competitionId, competitions.id))
    .leftJoin(cupMatchVetoes, eq(cupMatchVetoes.cupMatchId, cupMatches.id))
    .where(
      and(
        eq(cupMatches.serverId, serverId),
        eq(competitions.status, "in_progress"),
        inArray(cupMatches.status, ["ready", "in_progress"]),
        isNotNull(cupMatches.player1SteamId),
        isNotNull(cupMatches.player2SteamId),
      ),
    )
    .orderBy(asc(cupMatches.id))
    .limit(1);

  const row = rows[0];
  if (!row || !row.player1SteamId || !row.player2SteamId) {
    return {
      version: computeCupAssignmentVersion(null),
      assignment: null,
    };
  }

  const vetoMode = row.vetoMode as CupVetoMode;
  const vetoVenue = row.vetoVenue as CupVetoVenue;
  const poolMaps =
    row.vetoPoolMaps && row.vetoPoolMaps.length > 0
      ? row.vetoPoolMaps.map((m) => normalizeMapSlug(m)).filter(Boolean)
      : row.mappoolSlugs.map((m) => normalizeMapSlug(m)).filter(Boolean);
  const pickedMaps = (row.vetoPickedMaps ?? [])
    .map((m) => normalizeMapSlug(m))
    .filter(Boolean);
  const vetoStatus =
    vetoMode === "none" ? "none" : (row.vetoStatus ?? "pending");

  const assignment: CupServerAssignment = {
    cupMatchId: row.cupMatchId,
    competitionId: row.competitionId,
    bestOf: row.bestOf,
    player1MapAdvantage: row.player1MapAdvantage,
    vetoMode,
    vetoVenue,
    vetoStatus,
    player1SteamId: row.player1SteamId,
    player2SteamId: row.player2SteamId,
    poolMaps,
    pickedMaps,
  };

  return {
    version: computeCupAssignmentVersion(assignment),
    assignment,
  };
}

/**
 * Purely replays and validates a `veto_completed` payload from an in-game
 * server against `@warfork-ranked/shared`'s deterministic veto engine.
 */
export function validateCompletedVetoEvent(params: {
  mode: ActiveCupVetoMode;
  poolMaps: readonly string[];
  maxMaps: number;
  player1SteamId: string;
  player2SteamId: string;
  event: Extract<InternalVetoEvent, { eventType: "veto_completed" }>;
}): { ok: true; state: CupVetoState } | { ok: false; error: string } {
  const { mode, poolMaps, maxMaps, player1SteamId, player2SteamId, event } =
    params;

  const actorSet = new Set([event.firstActorSteamId, event.secondActorSteamId]);
  if (!actorSet.has(player1SteamId) || !actorSet.has(player2SteamId)) {
    return {
      ok: false,
      error: "Veto actors do not match cup match participants.",
    };
  }
  if (event.coinTossWinnerSteamId !== event.firstActorSteamId) {
    return {
      ok: false,
      error: "coinTossWinnerSteamId must match firstActorSteamId.",
    };
  }

  let state: CupVetoState;
  try {
    state = initializeVetoState({
      mode,
      poolMaps,
      maxMaps,
      player1SteamId,
      player2SteamId,
      coinTossWinnerSteamId: event.coinTossWinnerSteamId,
    });
  } catch (err: unknown) {
    return {
      ok: false,
      error:
        err instanceof Error ? err.message : "Failed to initialize veto state.",
    };
  }

  // Sort or verify sequential stepIndex 0..N-1
  for (let i = 0; i < event.steps.length; i++) {
    const step = event.steps[i]!;
    if (step.stepIndex !== i) {
      return {
        ok: false,
        error: `Unexpected veto stepIndex ${step.stepIndex} at position ${i}.`,
      };
    }

    if (step.action === "decider") {
      if (i !== event.steps.length - 1) {
        return {
          ok: false,
          error: "Decider step must be the final step in veto sequence.",
        };
      }
      if (!isVetoComplete(state)) {
        return {
          ok: false,
          error: "Decider step reported before veto sequence completed.",
        };
      }
      const computedDecider = state.steps[state.steps.length - 1];
      if (
        !computedDecider ||
        computedDecider.action !== "decider" ||
        computedDecider.mapSlug !== normalizeMapSlug(step.mapSlug)
      ) {
        return {
          ok: false,
          error: `Decider map "${step.mapSlug}" does not match remaining map.`,
        };
      }
      continue;
    }

    if (!step.actorSteamId) {
      return {
        ok: false,
        error: `Missing actorSteamId for step ${i}.`,
      };
    }

    try {
      state = applyVetoAction(state, {
        actorSteamId: step.actorSteamId,
        mapSlug: step.mapSlug,
        at: normalizeStepTimestamp(step.at),
      });
    } catch (err: unknown) {
      return {
        ok: false,
        error:
          err instanceof Error
            ? err.message
            : `Invalid veto action at step ${i}.`,
      };
    }

    // Verify reported action/actor match the deterministic sequence
    const appliedStep = state.steps[i];
    if (
      !appliedStep ||
      appliedStep.action !== step.action ||
      appliedStep.actor !== step.actor
    ) {
      return {
        ok: false,
        error: `Veto step ${i} action/actor mismatch (expected ${appliedStep?.action}/${appliedStep?.actor}, got ${step.action}/${step.actor}).`,
      };
    }
  }

  if (!isVetoComplete(state)) {
    return {
      ok: false,
      error: "Reported veto steps did not reach completion.",
    };
  }

  const normalizedPicked = event.pickedMaps.map((m) => normalizeMapSlug(m));
  const normalizedBanned = event.bannedMaps.map((m) => normalizeMapSlug(m));

  if (
    normalizedPicked.length !== state.pickedMaps.length ||
    normalizedPicked.some((m, idx) => m !== state.pickedMaps[idx])
  ) {
    return {
      ok: false,
      error: "Reported pickedMaps do not match deterministic veto replay.",
    };
  }

  if (
    normalizedBanned.length !== state.bannedMaps.length ||
    normalizedBanned.some((m, idx) => m !== state.bannedMaps[idx])
  ) {
    return {
      ok: false,
      error: "Reported bannedMaps do not match deterministic veto replay.",
    };
  }

  return { ok: true, state };
}

/**
 * Processes an in-game sidecar veto event (`POST /api/internal/competitions/veto-events`).
 * Enforces server ownership, `veto_venue !== 'discord_only'`, transactional
 * race lockout (`409 Conflict` if Discord/manual veto is already active or
 * completed), deterministic validation via `@warfork-ranked/shared`, and emits
 * `pg_notify('warfork_competition_event', ...)`.
 */
export async function processInternalVetoEvent(
  db: Database,
  serverId: number,
  event: InternalVetoEvent,
  options: ProcessInternalVetoEventOptions = {},
): Promise<VetoEventProcessResult> {
  const logger = options.logger ?? defaultLogger;
  const nowFn = options.now ?? (() => new Date());

  const result = await db.transaction(async (tx): Promise<VetoEventProcessResult> => {
    const matchRows = await tx
      .select({
        id: cupMatches.id,
        competitionId: cupMatches.competitionId,
        status: cupMatches.status,
        bestOf: cupMatches.bestOf,
        player1MapAdvantage: cupMatches.player1MapAdvantage,
        player1SteamId: cupMatches.player1SteamId,
        player2SteamId: cupMatches.player2SteamId,
        serverId: cupMatches.serverId,
      })
      .from(cupMatches)
      .where(eq(cupMatches.id, event.cupMatchId))
      .for("update");

    const match = matchRows[0];
    if (!match) {
      return { status: 404, body: { error: "Cup match not found." } };
    }

    if (match.serverId !== serverId) {
      return {
        status: 403,
        body: { error: "Server is not assigned to this cup match." },
      };
    }

    if (match.status !== "ready" && match.status !== "in_progress") {
      return {
        status: 409,
        body: { error: "Cup match is no longer active." },
      };
    }

    if (!match.player1SteamId || !match.player2SteamId) {
      return {
        status: 422,
        body: { error: "Cup match does not have two assigned players." },
      };
    }

    const compRows = await tx
      .select({
        id: competitions.id,
        status: competitions.status,
        mappoolSlugs: competitions.mappoolSlugs,
      })
      .from(competitions)
      .where(eq(competitions.id, match.competitionId))
      .limit(1);
    const comp = compRows[0];
    if (!comp || comp.status !== "in_progress") {
      return {
        status: 409,
        body: { error: "Parent competition is not in progress." },
      };
    }

    const settingsRows = await tx
      .select({
        vetoMode: cupSettings.vetoMode,
        vetoVenue: cupSettings.vetoVenue,
      })
      .from(cupSettings)
      .where(eq(cupSettings.competitionId, match.competitionId))
      .limit(1);
    const settings = settingsRows[0];
    if (!settings) {
      return {
        status: 404,
        body: { error: "Competition cup settings not found." },
      };
    }

    if (settings.vetoMode === "none") {
      return {
        status: 422,
        body: { error: "Map veto is not enabled for this competition." },
      };
    }

    if (settings.vetoVenue === "discord_only") {
      return {
        status: 409,
        body: {
          error:
            "In-game veto is disabled for this competition (discord_only).",
        },
      };
    }

    const actorSet = new Set([
      event.firstActorSteamId,
      event.secondActorSteamId,
    ]);
    if (
      !actorSet.has(match.player1SteamId) ||
      !actorSet.has(match.player2SteamId) ||
      event.coinTossWinnerSteamId !== event.firstActorSteamId
    ) {
      return {
        status: 422,
        body: { error: "Veto actors or coin toss winner do not match cup match participants." },
      };
    }

    // Serialize with Discord bot veto mutations on the same match (S6-02)
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`cup_veto:${match.id}`}))`,
    );

    const existingVetoRows = await tx
      .select({
        cupMatchId: cupMatchVetoes.cupMatchId,
        venue: cupMatchVetoes.venue,
        status: cupMatchVetoes.status,
        poolMaps: cupMatchVetoes.poolMaps,
        pickedMaps: cupMatchVetoes.pickedMaps,
        startedAt: cupMatchVetoes.startedAt,
      })
      .from(cupMatchVetoes)
      .where(eq(cupMatchVetoes.cupMatchId, match.id))
      .for("update");
    const existingVeto = existingVetoRows[0] ?? null;

    // Transactional race guard: reject if Discord or manual veto already won
    if (
      existingVeto &&
      (existingVeto.venue === "discord" || existingVeto.venue === "manual") &&
      (existingVeto.status === "in_progress" ||
        existingVeto.status === "completed")
    ) {
      return {
        status: 409,
        body: {
          error:
            "A Discord or manual map veto is already active or completed for this match.",
        },
      };
    }

    const now = nowFn();
    const occurredAt = parseOccurredAt(event.occurredAt, now);
    const vetoMode = settings.vetoMode as ActiveCupVetoMode;
    const poolMaps =
      existingVeto?.poolMaps && existingVeto.poolMaps.length > 0
        ? existingVeto.poolMaps
        : comp.mappoolSlugs;
    const maxMaps = getMaxMapsForMatch(
      match.bestOf as CupBestOf,
      match.player1MapAdvantage === 1 ? 1 : 0,
    );

    if (event.eventType === "veto_started") {
      if (existingVeto?.status === "completed") {
        return {
          status: 409,
          body: { error: "Veto is already completed for this match." },
        };
      }
      if (
        existingVeto?.venue === "ingame" &&
        existingVeto.status === "in_progress"
      ) {
        return {
          status: 200,
          body: {
            status: "already_started",
            eventType: "veto_started",
            cupMatchId: match.id,
          },
        };
      }

      await tx
        .insert(cupMatchVetoes)
        .values({
          cupMatchId: match.id,
          competitionId: match.competitionId,
          mode: vetoMode,
          venue: "ingame",
          status: "in_progress",
          poolMaps,
          maxMaps,
          coinTossWinnerSteamId: event.coinTossWinnerSteamId,
          firstActorSteamId: event.firstActorSteamId,
          secondActorSteamId: event.secondActorSteamId,
          currentStepIndex: 0,
          stepsJson: [],
          pickedMaps: [],
          bannedMaps: [],
          startedAt: occurredAt,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: cupMatchVetoes.cupMatchId,
          set: {
            mode: vetoMode,
            venue: "ingame",
            status: "in_progress",
            poolMaps,
            maxMaps,
            coinTossWinnerSteamId: event.coinTossWinnerSteamId,
            firstActorSteamId: event.firstActorSteamId,
            secondActorSteamId: event.secondActorSteamId,
            currentStepIndex: 0,
            stepsJson: [],
            pickedMaps: [],
            bannedMaps: [],
            startedAt: occurredAt,
            updatedAt: now,
          },
        });

      const notifyPayload: VetoNotifyPayload = {
        competitionType: "cup",
        eventType: "veto_started",
        competitionId: match.competitionId,
        cupMatchId: match.id,
      };
      await tx.execute(
        sql`SELECT pg_notify(${COMPETITION_EVENT_NOTIFY_CHANNEL}, ${JSON.stringify(notifyPayload)})`,
      );

      return {
        status: 200,
        body: {
          status: "recorded",
          eventType: "veto_started",
          cupMatchId: match.id,
        },
      };
    }

    // veto_completed
    if (
      existingVeto?.venue === "ingame" &&
      existingVeto.status === "completed"
    ) {
      return {
        status: 200,
        body: {
          status: "already_completed",
          eventType: "veto_completed",
          cupMatchId: match.id,
          pickedMaps: existingVeto.pickedMaps,
        },
      };
    }

    const validated = validateCompletedVetoEvent({
      mode: vetoMode,
      poolMaps,
      maxMaps,
      player1SteamId: match.player1SteamId,
      player2SteamId: match.player2SteamId,
      event,
    });
    if (!validated.ok) {
      return {
        status: 422,
        body: { error: validated.error },
      };
    }

    const { state } = validated;
    await tx
      .insert(cupMatchVetoes)
      .values({
        cupMatchId: match.id,
        competitionId: match.competitionId,
        mode: vetoMode,
        venue: "ingame",
        status: "completed",
        poolMaps: state.poolMaps,
        maxMaps,
        coinTossWinnerSteamId: state.coinTossWinnerSteamId,
        firstActorSteamId: state.firstActorSteamId,
        secondActorSteamId: state.secondActorSteamId,
        currentStepIndex: state.currentStepIndex,
        stepsJson: state.steps,
        pickedMaps: state.pickedMaps,
        bannedMaps: state.bannedMaps,
        startedAt: existingVeto?.startedAt ?? occurredAt,
        completedAt: occurredAt,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: cupMatchVetoes.cupMatchId,
        set: {
          mode: vetoMode,
          venue: "ingame",
          status: "completed",
          poolMaps: state.poolMaps,
          maxMaps,
          coinTossWinnerSteamId: state.coinTossWinnerSteamId,
          firstActorSteamId: state.firstActorSteamId,
          secondActorSteamId: state.secondActorSteamId,
          currentStepIndex: state.currentStepIndex,
          stepsJson: state.steps,
          pickedMaps: state.pickedMaps,
          bannedMaps: state.bannedMaps,
          startedAt: existingVeto?.startedAt ?? occurredAt,
          completedAt: occurredAt,
          updatedAt: now,
        },
      });

    const notifyPayload: VetoNotifyPayload = {
      competitionType: "cup",
      eventType: "veto_completed",
      competitionId: match.competitionId,
      cupMatchId: match.id,
    };
    await tx.execute(
      sql`SELECT pg_notify(${COMPETITION_EVENT_NOTIFY_CHANNEL}, ${JSON.stringify(notifyPayload)})`,
    );

    return {
      status: 200,
      body: {
        status: "recorded",
        eventType: "veto_completed",
        cupMatchId: match.id,
        pickedMaps: state.pickedMaps,
      },
    };
  });

  if (result.status === 200) {
    logger.info("cup_veto_event_processed", {
      serverId,
      cupMatchId: event.cupMatchId,
      eventType: event.eventType,
      outcome: result.body.status,
    });
  } else {
    logger.warn("cup_veto_event_rejected", {
      serverId,
      cupMatchId: event.cupMatchId,
      eventType: event.eventType,
      status: result.status,
      error: result.body.error,
    });
  }

  return result;
}
