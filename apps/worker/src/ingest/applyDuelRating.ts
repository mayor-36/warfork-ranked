import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  ALL_MAPS_SCOPE,
  createInitialPlayerRating,
  getProvisionalMatchThreshold,
  normalizeMapSlug,
  rateDuelMatch,
  toDisplayRating,
  type DuelOutcome,
  type PlayerRatingInput,
  type PlayerRatingUpdate,
} from "@warfork-ranked/shared";
import {
  maps,
  playerRatings,
  ratingHistory,
  type Database,
  type PlayerRating,
} from "@warfork-ranked/db";

export const DEFAULT_SEASON_ID = "all-time";
export const RATING_REPLAY_ADVISORY_LOCK_KEY = 74291042;
export const RATING_REGION_ADVISORY_LOCK_NAMESPACE = 74291043;

export type DbTransaction = Parameters<
  Parameters<Database["transaction"]>[0]
>[0];

export interface ApplyDuelRatingParams {
  matchId: number;
  gametype: string;
  region: string;
  mapName?: string;
  seasonId?: string;
  endedAt: Date;
  winnerTeam: number | null;
  team0SteamId: string;
  team1SteamId: string;
  team0Index?: number;
  team1Index?: number;
}

export interface AppliedPlayerRating {
  steamId: string;
  before: PlayerRatingInput;
  displayBefore: number;
  after: PlayerRatingUpdate;
  peakDisplayRating: number;
  wins: number;
  losses: number;
  draws: number;
}

export interface ApplyDuelRatingResult {
  outcome: DuelOutcome;
  playerA: AppliedPlayerRating;
  playerB: AppliedPlayerRating;
}

export function resolveDuelOutcome(
  winnerTeam: number | null,
  team0Index = 0,
  team1Index = 1,
): DuelOutcome {
  if (winnerTeam === team0Index) {
    return "team0_win";
  }
  if (winnerTeam === team1Index) {
    return "team1_win";
  }
  return "draw";
}

function toBeforeState(existing: PlayerRating | undefined): {
  input: PlayerRatingInput;
  displayBefore: number;
  wins: number;
  losses: number;
  draws: number;
} {
  if (existing) {
    return {
      input: {
        mu: existing.mu,
        sigma: existing.sigma,
        matchesPlayed: existing.matchesPlayed,
        lastMatchAt: existing.lastMatchAt,
      },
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
}

/**
 * Applies OpenSkill rating updates for a single ranked 1v1 Duel match inside an
 * active PostgreSQL transaction. Shared by both live/offline ingestion (`processor.ts`)
 * and deterministic replay (`recalculate.ts`) to guarantee bit-for-bit parity.
 */
export async function applyDuelMatchRating(
  tx: DbTransaction,
  params: ApplyDuelRatingParams,
): Promise<ApplyDuelRatingResult> {
  const seasonId = params.seasonId ?? DEFAULT_SEASON_ID;
  const mapScope = normalizeMapSlug(params.mapName) || ALL_MAPS_SCOPE;
  const provisionalThreshold = getProvisionalMatchThreshold(mapScope);
  const team0Index = params.team0Index ?? 0;
  const team1Index = params.team1Index ?? 1;

  const existingRows = await tx
    .select()
    .from(playerRatings)
    .where(
      and(
        eq(playerRatings.gametype, params.gametype),
        eq(playerRatings.seasonId, seasonId),
        eq(playerRatings.region, params.region),
        eq(playerRatings.mapName, mapScope),
        inArray(playerRatings.steamId, [
          params.team0SteamId,
          params.team1SteamId,
        ]),
      ),
    )
    .orderBy(asc(playerRatings.steamId))
    .for("update");

  const existingBySteamId = new Map<string, PlayerRating>();
  for (const row of existingRows) {
    existingBySteamId.set(row.steamId, row);
  }

  const existingA = existingBySteamId.get(params.team0SteamId);
  const existingB = existingBySteamId.get(params.team1SteamId);

  const stateA = toBeforeState(existingA);
  const stateB = toBeforeState(existingB);

  const outcome = resolveDuelOutcome(
    params.winnerTeam,
    team0Index,
    team1Index,
  );
  const rated = rateDuelMatch(stateA.input, stateB.input, outcome, {
    provisionalThreshold,
    matchEndedAt: params.endedAt,
  });

  const updatedEntries: Array<{
    steamId: string;
    existing: PlayerRating | undefined;
    before: PlayerRatingInput;
    displayBefore: number;
    after: PlayerRatingUpdate;
    wins: number;
    losses: number;
    draws: number;
  }> = [
    {
      steamId: params.team0SteamId,
      existing: existingA,
      before: stateA.input,
      displayBefore: stateA.displayBefore,
      after: rated.playerA,
      wins: stateA.wins + (outcome === "team0_win" ? 1 : 0),
      losses: stateA.losses + (outcome === "team1_win" ? 1 : 0),
      draws: stateA.draws + (outcome === "draw" ? 1 : 0),
    },
    {
      steamId: params.team1SteamId,
      existing: existingB,
      before: stateB.input,
      displayBefore: stateB.displayBefore,
      after: rated.playerB,
      wins: stateB.wins + (outcome === "team1_win" ? 1 : 0),
      losses: stateB.losses + (outcome === "team0_win" ? 1 : 0),
      draws: stateB.draws + (outcome === "draw" ? 1 : 0),
    },
  ];

  const now = new Date();
  const appliedResults: AppliedPlayerRating[] = [];

  for (const entry of updatedEntries) {
    const peakDisplayRating = entry.existing
      ? Math.max(entry.existing.peakDisplayRating, entry.after.displayRating)
      : entry.after.displayRating;

    await tx
      .insert(playerRatings)
      .values({
        steamId: entry.steamId,
        gametype: params.gametype,
        seasonId,
        region: params.region,
        mapName: mapScope,
        mu: entry.after.mu,
        sigma: entry.after.sigma,
        ordinal: entry.after.ordinal,
        displayRating: entry.after.displayRating,
        peakDisplayRating,
        matchesPlayed: entry.after.matchesPlayed,
        wins: entry.wins,
        losses: entry.losses,
        draws: entry.draws,
        isProvisional: entry.after.isProvisional,
        lastMatchAt: params.endedAt,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          playerRatings.steamId,
          playerRatings.gametype,
          playerRatings.seasonId,
          playerRatings.region,
          playerRatings.mapName,
        ],
        set: {
          mu: entry.after.mu,
          sigma: entry.after.sigma,
          ordinal: entry.after.ordinal,
          displayRating: entry.after.displayRating,
          peakDisplayRating,
          matchesPlayed: entry.after.matchesPlayed,
          wins: entry.wins,
          losses: entry.losses,
          draws: entry.draws,
          isProvisional: entry.after.isProvisional,
          lastMatchAt: params.endedAt,
          updatedAt: now,
        },
      });

    appliedResults.push({
      steamId: entry.steamId,
      before: entry.before,
      displayBefore: entry.displayBefore,
      after: entry.after,
      peakDisplayRating,
      wins: entry.wins,
      losses: entry.losses,
      draws: entry.draws,
    });
  }

  await tx.insert(ratingHistory).values(
    appliedResults.map((entry) => ({
      matchId: params.matchId,
      steamId: entry.steamId,
      gametype: params.gametype,
      seasonId,
      region: params.region,
      mapName: mapScope,
      muBefore: entry.before.mu,
      sigmaBefore: entry.before.sigma,
      muAfter: entry.after.mu,
      sigmaAfter: entry.after.sigma,
      displayBefore: entry.displayBefore,
      displayAfter: entry.after.displayRating,
      displayDelta: entry.after.displayDelta,
      recordedAt: params.endedAt,
    })),
  );

  const [playerA, playerB] = appliedResults;
  if (!playerA || !playerB) {
    throw new Error("Expected exactly two duel rating updates");
  }

  return {
    outcome,
    playerA,
    playerB,
  };
}

/**
 * Checks whether a map slug is registered in `maps` for the given gametype.
 */
export async function isMapRegisteredForGametype(
  tx: DbTransaction,
  mapSlug: string,
  gametype: string,
): Promise<boolean> {
  const normalized = normalizeMapSlug(mapSlug);
  if (!normalized || normalized === ALL_MAPS_SCOPE) {
    return false;
  }

  const rows = await tx
    .select({ slug: maps.slug })
    .from(maps)
    .where(
      and(
        eq(maps.isActive, true),
        sql`lower(${maps.slug}) = ${normalized}`,
        sql`${gametype} = ANY(${maps.gametypes})`,
      ),
    )
    .limit(1);

  return rows.length > 0;
}

export interface DualScopeDuelRatingResult {
  overall: ApplyDuelRatingResult;
  map: ApplyDuelRatingResult | null;
}

/**
 * Applies OpenSkill rating updates for both the overall regional pool (`"all"`)
 * and, when the match map is registered for the gametype, the per-`(region, map)` pool.
 */
export async function applyDuelMatchRatingsForScopes(
  tx: DbTransaction,
  params: Omit<ApplyDuelRatingParams, "mapName"> & {
    matchMapName: string;
    isMapRegistered?: boolean;
  },
): Promise<DualScopeDuelRatingResult> {
  const normalizedMap = normalizeMapSlug(params.matchMapName);
  const overall = await applyDuelMatchRating(tx, {
    ...params,
    mapName: ALL_MAPS_SCOPE,
  });

  const registered =
    params.isMapRegistered ??
    (await isMapRegisteredForGametype(tx, normalizedMap, params.gametype));

  if (!registered || !normalizedMap || normalizedMap === ALL_MAPS_SCOPE) {
    return { overall, map: null };
  }

  const map = await applyDuelMatchRating(tx, {
    ...params,
    mapName: normalizedMap,
  });

  return { overall, map };
}
