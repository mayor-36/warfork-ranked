import { createHash, randomInt } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import {
  discordChannelConfigs,
  discordLinks,
  discordServerConfigs,
  maps,
  pickupMappools,
  pickupMatches,
  pickupMatchPlayers,
  pickupQueueEntries,
  pickupUserPrefs,
  playerRatings,
  type Database,
  type DiscordChannelConfig,
  type DiscordServerConfig,
  type GameMap,
  type PickupMatch,
  type PickupMatchPlayer,
  type PickupOriginChannel,
} from "@warfork-ranked/db";
import type { AdminRole } from "@warfork-ranked/shared";
import { writeBotAuditLog } from "../audit.js";
import { isSteamIdBanned } from "./playerContext.js";
import type {
  BotProvisionResponse,
  WorkerBotClient,
} from "./workerClient.js";

export const FRESH_READY_WINDOW_MS = 2 * 60 * 1000; // 2 minutes
export const CHECK_IN_TIMEOUT_MS = 60 * 1000; // 60 seconds
export const ACTIVE_PICKUP_TTL_MS = 45 * 60 * 1000; // 45 minutes
export const DEFAULT_EXPIRE_MINUTES = 60;
export const MIN_EXPIRE_MINUTES = 10;
export const MAX_EXPIRE_MINUTES = 240;
export const MAX_REROLLS = 2;

export type RandomIntFn = (min: number, max: number) => number;

export function computePoolScope(
  scope: string | null | undefined,
  guildId: string,
): string {
  return scope === "private" ? guildId : "global";
}

/**
 * Pure Smart Ready Check decision:
 * Joining player is always auto-ready; waiting player is auto-ready if they
 * joined within 2 minutes OR have `/auto_ready` enabled.
 */
export function evaluateSmartReadyCheck(params: {
  waitingJoinedAt: Date;
  waitingAutoReady: boolean;
  now: Date;
}): {
  waitingReady: boolean;
  joiningReady: true;
  immediateStart: boolean;
} {
  const ageMs = params.now.getTime() - params.waitingJoinedAt.getTime();
  const waitingFresh = ageMs <= FRESH_READY_WINDOW_MS;
  const waitingReady = waitingFresh || params.waitingAutoReady;
  return {
    waitingReady,
    joiningReady: true,
    immediateStart: waitingReady,
  };
}

/**
 * Pure helper computing max allowed rerolls and picking the next map excluding
 * all previously rolled maps.
 */
export function selectNextRerollMap(params: {
  candidateSlugs: readonly string[];
  currentMapSlug: string | null;
  excludedMapSlugs: readonly string[];
  rerollCount: number;
  randomIntFn?: RandomIntFn;
}):
  | {
      ok: true;
      nextMapSlug: string;
      nextExcluded: string[];
      nextRerollCount: number;
      maxRerolls: number;
    }
  | {
      ok: false;
      code: "reroll_limit_reached" | "no_maps_remaining";
      maxRerolls: number;
    } {
  const uniqueCandidates = Array.from(new Set(params.candidateSlugs));
  const maxRerolls = Math.min(
    MAX_REROLLS,
    Math.max(0, uniqueCandidates.length - 1),
  );
  if (params.rerollCount >= maxRerolls) {
    return { ok: false, code: "reroll_limit_reached", maxRerolls };
  }

  const nextExcludedSet = new Set(params.excludedMapSlugs);
  if (params.currentMapSlug) {
    nextExcludedSet.add(params.currentMapSlug);
  }
  const remaining = uniqueCandidates.filter(
    (slug) => !nextExcludedSet.has(slug),
  );
  if (remaining.length === 0) {
    return { ok: false, code: "no_maps_remaining", maxRerolls };
  }

  const rng = params.randomIntFn ?? randomInt;
  const picked = remaining[rng(0, remaining.length)]!;
  return {
    ok: true,
    nextMapSlug: picked,
    nextExcluded: Array.from(nextExcludedSet),
    nextRerollCount: params.rerollCount + 1,
    maxRerolls,
  };
}

export function computeBucketLockKeys(bucketKey: string): [number, number] {
  const digest = createHash("sha256").update(bucketKey, "utf8").digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

export interface ChannelQueueContext {
  channelConfig: DiscordChannelConfig | null;
  serverConfig: DiscordServerConfig | null;
  poolScope: string;
  scopeLabel: "global" | "private";
  allowedRegions: string[] | null;
  mode: "pickup" | "feed" | "both";
}

export async function resolveChannelContext(
  db: Database,
  guildId: string,
  channelId: string,
): Promise<ChannelQueueContext> {
  const [channelRows, serverRows] = await Promise.all([
    db
      .select()
      .from(discordChannelConfigs)
      .where(eq(discordChannelConfigs.channelId, channelId))
      .limit(1),
    db
      .select()
      .from(discordServerConfigs)
      .where(eq(discordServerConfigs.discordServerId, guildId))
      .limit(1),
  ]);

  const channelConfig = channelRows[0] ?? null;
  const serverConfig = serverRows[0] ?? null;

  const rawScope =
    channelConfig?.queueScope ?? serverConfig?.defaultScope ?? "global";
  const scopeLabel: "global" | "private" =
    rawScope === "private" ? "private" : "global";
  const poolScope = computePoolScope(scopeLabel, guildId);

  const rawMode = channelConfig?.mode ?? "pickup";
  const mode: "pickup" | "feed" | "both" =
    rawMode === "feed" || rawMode === "both" ? rawMode : "pickup";

  const allowedRegions =
    channelConfig?.allowedRegions && channelConfig.allowedRegions.length > 0
      ? channelConfig.allowedRegions
      : null;

  return {
    channelConfig,
    serverConfig,
    poolScope,
    scopeLabel,
    allowedRegions,
    mode,
  };
}

export async function loadCandidateDuelMaps(
  db: Pick<Database, "select">,
  mappoolSlug: string | null,
): Promise<{
  maps: GameMap[];
  mappoolNotFound: boolean;
}> {
  const activeDuelMaps = await db
    .select()
    .from(maps)
    .where(and(eq(maps.isActive, true), sql`'duel' = ANY(${maps.gametypes})`))
    .orderBy(asc(maps.slug));

  if (!mappoolSlug) {
    return { maps: activeDuelMaps, mappoolNotFound: false };
  }

  const poolRows = await db
    .select()
    .from(pickupMappools)
    .where(
      and(
        eq(pickupMappools.slug, mappoolSlug),
        eq(pickupMappools.gametype, "duel"),
        eq(pickupMappools.isActive, true),
      ),
    )
    .limit(1);

  const pool = poolRows[0];
  if (!pool) {
    return { maps: [], mappoolNotFound: true };
  }

  const activeBySlug = new Map(activeDuelMaps.map((m) => [m.slug, m]));
  const filtered: GameMap[] = [];
  for (const slug of pool.mapSlugs) {
    const found = activeBySlug.get(slug.toLowerCase());
    if (found) {
      filtered.push(found);
    }
  }

  return { maps: filtered, mappoolNotFound: false };
}

function dedupeOriginChannels(
  entries: ReadonlyArray<{ serverId: string; channelId: string }>,
): PickupOriginChannel[] {
  const seen = new Set<string>();
  const out: PickupOriginChannel[] = [];
  for (const item of entries) {
    if (!seen.has(item.channelId)) {
      seen.add(item.channelId);
      out.push({
        serverId: item.serverId,
        channelId: item.channelId,
        messageId: null,
      });
    }
  }
  return out;
}

export type JoinQueueResult =
  | {
      ok: false;
      code:
        | "not_linked"
        | "banned"
        | "already_in_match"
        | "invalid_mappool"
        | "no_active_maps";
      pickupId?: number;
    }
  | {
      ok: true;
      outcome: "queued" | "already_queued";
      steamId: string;
      poolScope: string;
      region: string;
      mappoolSlug: string | null;
      expiresAt: Date;
      queueSize: number;
      affectedScopes: string[];
    }
  | {
      ok: true;
      outcome: "check_in";
      pickup: PickupMatch;
      players: PickupMatchPlayer[];
      affectedScopes: string[];
    }
  | {
      ok: true;
      outcome: "started";
      pickup: PickupMatch;
      players: PickupMatchPlayer[];
      pickedMap: GameMap;
      candidateMapCount: number;
      affectedScopes: string[];
    };

export async function joinQueue(
  db: Database,
  params: {
    discordUserId: string;
    guildId: string;
    channelId: string;
    poolScope: string;
    region: string;
    mappoolSlug: string | null;
    now?: Date;
    randomIntFn?: RandomIntFn;
  },
): Promise<JoinQueueResult> {
  const now = params.now ?? new Date();
  const rng = params.randomIntFn ?? randomInt;

  return db.transaction(async (tx) => {
    const linkRows = await tx
      .select({ steamId: discordLinks.steamId })
      .from(discordLinks)
      .where(eq(discordLinks.discordUserId, params.discordUserId))
      .limit(1);

    const link = linkRows[0];
    if (!link) {
      return { ok: false as const, code: "not_linked" as const };
    }

    if (await isSteamIdBanned(tx, link.steamId, now)) {
      return { ok: false as const, code: "banned" as const };
    }

    const activeMatchRows = await tx
      .select({ pickupMatchId: pickupMatchPlayers.pickupMatchId })
      .from(pickupMatchPlayers)
      .innerJoin(
        pickupMatches,
        eq(pickupMatchPlayers.pickupMatchId, pickupMatches.id),
      )
      .where(
        and(
          or(
            eq(pickupMatchPlayers.discordUserId, params.discordUserId),
            eq(pickupMatchPlayers.steamId, link.steamId),
          ),
          inArray(pickupMatches.status, ["check_in", "active"]),
        ),
      )
      .limit(1);

    if (activeMatchRows[0]) {
      return {
        ok: false as const,
        code: "already_in_match" as const,
        pickupId: activeMatchRows[0].pickupMatchId,
      };
    }

    const { maps: candidateMaps, mappoolNotFound } =
      await loadCandidateDuelMaps(tx, params.mappoolSlug);
    if (mappoolNotFound) {
      return { ok: false as const, code: "invalid_mappool" as const };
    }
    if (candidateMaps.length === 0) {
      return { ok: false as const, code: "no_active_maps" as const };
    }

    const bucketKey = `${params.poolScope}|duel|${params.region}|${params.mappoolSlug ?? ""}`;
    const [lockHi, lockLo] = computeBucketLockKeys(bucketKey);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockHi}, ${lockLo})`);

    const mappoolCond = params.mappoolSlug
      ? eq(pickupQueueEntries.mappoolSlug, params.mappoolSlug)
      : isNull(pickupQueueEntries.mappoolSlug);

    // Purge expired entries in this bucket
    await tx
      .delete(pickupQueueEntries)
      .where(
        and(
          eq(pickupQueueEntries.poolScope, params.poolScope),
          eq(pickupQueueEntries.gametype, "duel"),
          eq(pickupQueueEntries.region, params.region),
          mappoolCond,
          lte(pickupQueueEntries.expiresAt, now),
        ),
      );

    const prefRows = await tx
      .select()
      .from(pickupUserPrefs)
      .where(eq(pickupUserPrefs.discordUserId, params.discordUserId))
      .limit(1);
    const expireMinutes = Math.min(
      MAX_EXPIRE_MINUTES,
      Math.max(
        MIN_EXPIRE_MINUTES,
        prefRows[0]?.expireMinutes ?? DEFAULT_EXPIRE_MINUTES,
      ),
    );
    const expiresAt = new Date(now.getTime() + expireMinutes * 60_000);

    const bucketEntries = await tx
      .select()
      .from(pickupQueueEntries)
      .where(
        and(
          eq(pickupQueueEntries.poolScope, params.poolScope),
          eq(pickupQueueEntries.gametype, "duel"),
          eq(pickupQueueEntries.region, params.region),
          mappoolCond,
        ),
      )
      .orderBy(asc(pickupQueueEntries.joinedAt))
      .for("update");

    const existingSelf = bucketEntries.find(
      (e) => e.discordUserId === params.discordUserId,
    );
    if (existingSelf) {
      await tx
        .update(pickupQueueEntries)
        .set({
          expiresAt,
          originServerId: params.guildId,
          originChannelId: params.channelId,
        })
        .where(eq(pickupQueueEntries.id, existingSelf.id));

      return {
        ok: true as const,
        outcome: "already_queued" as const,
        steamId: link.steamId,
        poolScope: params.poolScope,
        region: params.region,
        mappoolSlug: params.mappoolSlug,
        expiresAt,
        queueSize: bucketEntries.length,
        affectedScopes: [params.poolScope],
      };
    }

    // Find oldest valid waiting opponent
    let waitingEntry = null;
    for (const candidate of bucketEntries) {
      if (
        candidate.discordUserId === params.discordUserId ||
        candidate.steamId === link.steamId
      ) {
        continue;
      }
      if (await isSteamIdBanned(tx, candidate.steamId, now)) {
        await tx
          .delete(pickupQueueEntries)
          .where(eq(pickupQueueEntries.discordUserId, candidate.discordUserId));
        continue;
      }
      const busyRows = await tx
        .select({ pickupMatchId: pickupMatchPlayers.pickupMatchId })
        .from(pickupMatchPlayers)
        .innerJoin(
          pickupMatches,
          eq(pickupMatchPlayers.pickupMatchId, pickupMatches.id),
        )
        .where(
          and(
            eq(pickupMatchPlayers.discordUserId, candidate.discordUserId),
            inArray(pickupMatches.status, ["check_in", "active"]),
          ),
        )
        .limit(1);
      if (busyRows.length > 0) {
        await tx
          .delete(pickupQueueEntries)
          .where(eq(pickupQueueEntries.discordUserId, candidate.discordUserId));
        continue;
      }
      waitingEntry = candidate;
      break;
    }

    if (!waitingEntry) {
      await tx.insert(pickupQueueEntries).values({
        poolScope: params.poolScope,
        gametype: "duel",
        region: params.region,
        mappoolSlug: params.mappoolSlug,
        discordUserId: params.discordUserId,
        steamId: link.steamId,
        originServerId: params.guildId,
        originChannelId: params.channelId,
        joinedAt: now,
        expiresAt,
      });

      return {
        ok: true as const,
        outcome: "queued" as const,
        steamId: link.steamId,
        poolScope: params.poolScope,
        region: params.region,
        mappoolSlug: params.mappoolSlug,
        expiresAt,
        queueSize: 1,
        affectedScopes: [params.poolScope],
      };
    }

    // Atomically remove BOTH players from ALL queues across all scopes/mappools
    const deletedEntries = await tx
      .delete(pickupQueueEntries)
      .where(
        inArray(pickupQueueEntries.discordUserId, [
          waitingEntry.discordUserId,
          params.discordUserId,
        ]),
      )
      .returning({
        id: pickupQueueEntries.id,
        poolScope: pickupQueueEntries.poolScope,
      });

    // Verify waitingEntry was actually still present (guards multi-queue pop race)
    if (!deletedEntries.some((row) => row.id === waitingEntry.id)) {
      await tx.insert(pickupQueueEntries).values({
        poolScope: params.poolScope,
        gametype: "duel",
        region: params.region,
        mappoolSlug: params.mappoolSlug,
        discordUserId: params.discordUserId,
        steamId: link.steamId,
        originServerId: params.guildId,
        originChannelId: params.channelId,
        joinedAt: now,
        expiresAt,
      });

      return {
        ok: true as const,
        outcome: "queued" as const,
        steamId: link.steamId,
        poolScope: params.poolScope,
        region: params.region,
        mappoolSlug: params.mappoolSlug,
        expiresAt,
        queueSize: 1,
        affectedScopes: [params.poolScope],
      };
    }

    const affectedScopes = Array.from(
      new Set([
        params.poolScope,
        ...deletedEntries.map((row) => row.poolScope),
      ]),
    );

    const [waitingPrefRows, ratingRows] = await Promise.all([
      tx
        .select({ autoReady: pickupUserPrefs.autoReady })
        .from(pickupUserPrefs)
        .where(eq(pickupUserPrefs.discordUserId, waitingEntry.discordUserId))
        .limit(1),
      tx
        .select({
          steamId: playerRatings.steamId,
          displayRating: playerRatings.displayRating,
          isProvisional: playerRatings.isProvisional,
        })
        .from(playerRatings)
        .where(
          and(
            inArray(playerRatings.steamId, [waitingEntry.steamId, link.steamId]),
            eq(playerRatings.gametype, "duel"),
            eq(playerRatings.seasonId, "all-time"),
            eq(playerRatings.region, params.region),
            eq(playerRatings.mapName, "all"),
          ),
        ),
    ]);

    const ratingBySteam = new Map(ratingRows.map((r) => [r.steamId, r]));
    const readyDecision = evaluateSmartReadyCheck({
      waitingJoinedAt: waitingEntry.joinedAt,
      waitingAutoReady: waitingPrefRows[0]?.autoReady ?? false,
      now,
    });

    const originChannelsJson = dedupeOriginChannels([
      {
        serverId: waitingEntry.originServerId,
        channelId: waitingEntry.originChannelId,
      },
      {
        serverId: params.guildId,
        channelId: params.channelId,
      },
    ]);

    if (readyDecision.immediateStart) {
      const pickedMap = candidateMaps[rng(0, candidateMaps.length)]!;
      const [pickup] = await tx
        .insert(pickupMatches)
        .values({
          poolScope: params.poolScope,
          gametype: "duel",
          teamCount: 2,
          playersPerTeam: 1,
          region: params.region,
          mappoolSlug: params.mappoolSlug,
          status: "active",
          pickedMapSlug: pickedMap.slug,
          excludedMapSlugs: [],
          rerollCount: 0,
          startedAt: now,
          expiresAt: new Date(now.getTime() + ACTIVE_PICKUP_TTL_MS),
          originChannelsJson,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const wRating = ratingBySteam.get(waitingEntry.steamId);
      const jRating = ratingBySteam.get(link.steamId);

      const insertedPlayers = await tx
        .insert(pickupMatchPlayers)
        .values([
          {
            pickupMatchId: pickup!.id,
            discordUserId: waitingEntry.discordUserId,
            steamId: waitingEntry.steamId,
            teamIndex: 0,
            isReady: true,
            wantsReroll: false,
            wantsCancel: false,
            ratingBefore: wRating?.displayRating ?? null,
            isProvisionalBefore: wRating?.isProvisional ?? null,
            originServerId: waitingEntry.originServerId,
            originChannelId: waitingEntry.originChannelId,
          },
          {
            pickupMatchId: pickup!.id,
            discordUserId: params.discordUserId,
            steamId: link.steamId,
            teamIndex: 1,
            isReady: true,
            wantsReroll: false,
            wantsCancel: false,
            ratingBefore: jRating?.displayRating ?? null,
            isProvisionalBefore: jRating?.isProvisional ?? null,
            originServerId: params.guildId,
            originChannelId: params.channelId,
          },
        ])
        .returning();

      return {
        ok: true as const,
        outcome: "started" as const,
        pickup: pickup!,
        players: insertedPlayers,
        pickedMap,
        candidateMapCount: candidateMaps.length,
        affectedScopes,
      };
    }

    const [pickup] = await tx
      .insert(pickupMatches)
      .values({
        poolScope: params.poolScope,
        gametype: "duel",
        teamCount: 2,
        playersPerTeam: 1,
        region: params.region,
        mappoolSlug: params.mappoolSlug,
        status: "check_in",
        checkInExpiresAt: new Date(now.getTime() + CHECK_IN_TIMEOUT_MS),
        originChannelsJson,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    const wRating = ratingBySteam.get(waitingEntry.steamId);
    const jRating = ratingBySteam.get(link.steamId);

    const insertedPlayers = await tx
      .insert(pickupMatchPlayers)
      .values([
        {
          pickupMatchId: pickup!.id,
          discordUserId: waitingEntry.discordUserId,
          steamId: waitingEntry.steamId,
          teamIndex: 0,
          isReady: false,
          wantsReroll: false,
          wantsCancel: false,
          ratingBefore: wRating?.displayRating ?? null,
          isProvisionalBefore: wRating?.isProvisional ?? null,
          originServerId: waitingEntry.originServerId,
          originChannelId: waitingEntry.originChannelId,
        },
        {
          pickupMatchId: pickup!.id,
          discordUserId: params.discordUserId,
          steamId: link.steamId,
          teamIndex: 1,
          isReady: true,
          wantsReroll: false,
          wantsCancel: false,
          ratingBefore: jRating?.displayRating ?? null,
          isProvisionalBefore: jRating?.isProvisional ?? null,
          originServerId: params.guildId,
          originChannelId: params.channelId,
        },
      ])
      .returning();

    return {
      ok: true as const,
      outcome: "check_in" as const,
      pickup: pickup!,
      players: insertedPlayers,
      affectedScopes,
    };
  });
}

export async function removeFromQueue(
  db: Database,
  params: {
    discordUserId: string;
    poolScope?: string;
    region?: string;
    mappoolSlug?: string | null;
    matchMappoolExactly?: boolean;
  },
): Promise<{
  removedCount: number;
  removedRegions: string[];
  affectedScopes: string[];
}> {
  const conditions = [eq(pickupQueueEntries.discordUserId, params.discordUserId)];
  if (params.poolScope) {
    conditions.push(eq(pickupQueueEntries.poolScope, params.poolScope));
  }
  if (params.region) {
    conditions.push(eq(pickupQueueEntries.region, params.region));
  }
  if (params.matchMappoolExactly) {
    if (params.mappoolSlug) {
      conditions.push(eq(pickupQueueEntries.mappoolSlug, params.mappoolSlug));
    } else {
      conditions.push(isNull(pickupQueueEntries.mappoolSlug));
    }
  } else if (params.mappoolSlug) {
    conditions.push(eq(pickupQueueEntries.mappoolSlug, params.mappoolSlug));
  }

  const deleted = await db
    .delete(pickupQueueEntries)
    .where(and(...conditions))
    .returning({
      poolScope: pickupQueueEntries.poolScope,
      region: pickupQueueEntries.region,
      mappoolSlug: pickupQueueEntries.mappoolSlug,
    });

  return {
    removedCount: deleted.length,
    removedRegions: Array.from(
      new Set(
        deleted.map((r) =>
          r.mappoolSlug ? `${r.region} ${r.mappoolSlug}` : r.region,
        ),
      ),
    ),
    affectedScopes: Array.from(new Set(deleted.map((r) => r.poolScope))),
  };
}

export type ConfirmCheckInResult =
  | {
      ok: false;
      code:
        | "not_found"
        | "not_in_check_in"
        | "not_participant"
        | "already_ready"
        | "no_active_maps";
    }
  | {
      ok: true;
      outcome: "waiting_for_other";
      pickup: PickupMatch;
      players: PickupMatchPlayer[];
    }
  | {
      ok: true;
      outcome: "started";
      pickup: PickupMatch;
      players: PickupMatchPlayer[];
      pickedMap: GameMap;
      candidateMapCount: number;
    };

export async function confirmCheckInReady(
  db: Database,
  pickupId: number,
  discordUserId: string,
  options: { now?: Date; randomIntFn?: RandomIntFn } = {},
): Promise<ConfirmCheckInResult> {
  const now = options.now ?? new Date();
  const rng = options.randomIntFn ?? randomInt;

  return db.transaction(async (tx) => {
    const pickupRows = await tx
      .select()
      .from(pickupMatches)
      .where(eq(pickupMatches.id, pickupId))
      .for("update");

    const pickup = pickupRows[0];
    if (!pickup) {
      return { ok: false as const, code: "not_found" as const };
    }
    if (pickup.status !== "check_in") {
      return { ok: false as const, code: "not_in_check_in" as const };
    }

    const playerRows = await tx
      .select()
      .from(pickupMatchPlayers)
      .where(eq(pickupMatchPlayers.pickupMatchId, pickupId))
      .orderBy(asc(pickupMatchPlayers.teamIndex));

    const self = playerRows.find((p) => p.discordUserId === discordUserId);
    if (!self) {
      return { ok: false as const, code: "not_participant" as const };
    }
    if (self.isReady) {
      return { ok: false as const, code: "already_ready" as const };
    }

    await tx
      .update(pickupMatchPlayers)
      .set({ isReady: true })
      .where(
        and(
          eq(pickupMatchPlayers.pickupMatchId, pickupId),
          eq(pickupMatchPlayers.discordUserId, discordUserId),
        ),
      );

    const updatedPlayers = playerRows.map((p) =>
      p.discordUserId === discordUserId ? { ...p, isReady: true } : p,
    );

    if (!updatedPlayers.every((p) => p.isReady)) {
      return {
        ok: true as const,
        outcome: "waiting_for_other" as const,
        pickup,
        players: updatedPlayers,
      };
    }

    const { maps: candidateMaps } = await loadCandidateDuelMaps(
      tx,
      pickup.mappoolSlug,
    );
    if (candidateMaps.length === 0) {
      return { ok: false as const, code: "no_active_maps" as const };
    }

    const pickedMap = candidateMaps[rng(0, candidateMaps.length)]!;
    const [updatedPickup] = await tx
      .update(pickupMatches)
      .set({
        status: "active",
        pickedMapSlug: pickedMap.slug,
        startedAt: now,
        expiresAt: new Date(now.getTime() + ACTIVE_PICKUP_TTL_MS),
        checkInExpiresAt: null,
        updatedAt: now,
      })
      .where(eq(pickupMatches.id, pickupId))
      .returning();

    return {
      ok: true as const,
      outcome: "started" as const,
      pickup: updatedPickup!,
      players: updatedPlayers,
      pickedMap,
      candidateMapCount: candidateMaps.length,
    };
  });
}

export type CancelCheckInResult =
  | {
      ok: false;
      code: "not_found" | "not_in_check_in" | "not_participant";
    }
  | {
      ok: true;
      pickup: PickupMatch;
      droppedPlayers: PickupMatchPlayer[];
      restoredPlayers: PickupMatchPlayer[];
    };

export async function cancelCheckIn(
  db: Database,
  pickupId: number,
  options: {
    reason: "check_in_declined" | "check_in_timeout";
    decliningDiscordUserId?: string;
    now?: Date;
  },
): Promise<CancelCheckInResult> {
  const now = options.now ?? new Date();

  return db.transaction(async (tx) => {
    const pickupRows = await tx
      .select()
      .from(pickupMatches)
      .where(eq(pickupMatches.id, pickupId))
      .for("update");

    const pickup = pickupRows[0];
    if (!pickup) {
      return { ok: false as const, code: "not_found" as const };
    }
    if (pickup.status !== "check_in") {
      return { ok: false as const, code: "not_in_check_in" as const };
    }

    const playerRows = await tx
      .select()
      .from(pickupMatchPlayers)
      .where(eq(pickupMatchPlayers.pickupMatchId, pickupId))
      .orderBy(asc(pickupMatchPlayers.teamIndex));

    if (
      options.decliningDiscordUserId &&
      !playerRows.some(
        (p) => p.discordUserId === options.decliningDiscordUserId,
      )
    ) {
      return { ok: false as const, code: "not_participant" as const };
    }

    const [updatedPickup] = await tx
      .update(pickupMatches)
      .set({
        status: "cancelled",
        cancelReason: options.reason,
        checkInExpiresAt: null,
        updatedAt: now,
      })
      .where(eq(pickupMatches.id, pickupId))
      .returning();

    const droppedPlayers: PickupMatchPlayer[] = [];
    const restoredPlayers: PickupMatchPlayer[] = [];

    for (const player of playerRows) {
      const shouldDrop =
        options.reason === "check_in_declined"
          ? player.discordUserId === options.decliningDiscordUserId
          : !player.isReady;

      if (shouldDrop) {
        droppedPlayers.push(player);
      } else {
        restoredPlayers.push(player);
      }
    }

    // Restore ready/non-declining players to the original queue (zero cooldown for dropped player)
    for (const player of restoredPlayers) {
      const prefRows = await tx
        .select({ expireMinutes: pickupUserPrefs.expireMinutes })
        .from(pickupUserPrefs)
        .where(eq(pickupUserPrefs.discordUserId, player.discordUserId))
        .limit(1);
      const expireMinutes = Math.min(
        MAX_EXPIRE_MINUTES,
        Math.max(
          MIN_EXPIRE_MINUTES,
          prefRows[0]?.expireMinutes ?? DEFAULT_EXPIRE_MINUTES,
        ),
      );
      await tx
        .insert(pickupQueueEntries)
        .values({
          poolScope: pickup.poolScope,
          gametype: pickup.gametype,
          region: pickup.region,
          mappoolSlug: pickup.mappoolSlug,
          discordUserId: player.discordUserId,
          steamId: player.steamId,
          originServerId: player.originServerId,
          originChannelId: player.originChannelId,
          joinedAt: pickup.createdAt,
          expiresAt: new Date(now.getTime() + expireMinutes * 60_000),
        })
        .onConflictDoNothing();
    }

    return {
      ok: true as const,
      pickup: updatedPickup!,
      droppedPlayers,
      restoredPlayers,
    };
  });
}

export async function provisionAndAssignServer(
  db: Database,
  workerClient: WorkerBotClient,
  params: {
    pickupId: number;
    region: string;
    mapSlug: string;
    playerNames: [string, string];
  },
): Promise<BotProvisionResponse> {
  const reservedRows = await db
    .select({ serverId: pickupMatches.serverId })
    .from(pickupMatches)
    .where(
      and(
        eq(pickupMatches.status, "active"),
        isNotNull(pickupMatches.serverId),
        ne(pickupMatches.id, params.pickupId),
      ),
    );

  const reservedServerIds = reservedRows
    .map((r) => r.serverId)
    .filter((id): id is number => typeof id === "number");

  const response = await workerClient.provisionServer({
    pickupId: params.pickupId,
    region: params.region as Parameters<
      WorkerBotClient["provisionServer"]
    >[0]["region"],
    mapSlug: params.mapSlug,
    playerNames: params.playerNames,
    reservedServerIds,
  });

  if (response.server) {
    await db
      .update(pickupMatches)
      .set({
        serverId: response.server.id,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(pickupMatches.id, params.pickupId),
          eq(pickupMatches.status, "active"),
        ),
      );
  }

  return response;
}

export type ToggleRerollResult =
  | {
      ok: false;
      code:
        | "not_found"
        | "not_active"
        | "not_participant"
        | "reroll_limit_reached"
        | "no_maps_remaining";
      maxRerolls?: number;
    }
  | {
      ok: true;
      rerolled: false;
      votes: number;
      voted: boolean;
      maxRerolls: number;
      pickup: PickupMatch;
      players: PickupMatchPlayer[];
    }
  | {
      ok: true;
      rerolled: true;
      newMap: GameMap;
      rerollCount: number;
      maxRerolls: number;
      pickup: PickupMatch;
      players: PickupMatchPlayer[];
    };

export async function toggleMapRerollVote(
  db: Database,
  pickupId: number,
  discordUserId: string,
  options: { now?: Date; randomIntFn?: RandomIntFn } = {},
): Promise<ToggleRerollResult> {
  const now = options.now ?? new Date();
  const rng = options.randomIntFn ?? randomInt;

  return db.transaction(async (tx) => {
    const pickupRows = await tx
      .select()
      .from(pickupMatches)
      .where(eq(pickupMatches.id, pickupId))
      .for("update");

    const pickup = pickupRows[0];
    if (!pickup) {
      return { ok: false as const, code: "not_found" as const };
    }
    if (pickup.status !== "active") {
      return { ok: false as const, code: "not_active" as const };
    }

    const playerRows = await tx
      .select()
      .from(pickupMatchPlayers)
      .where(eq(pickupMatchPlayers.pickupMatchId, pickupId))
      .orderBy(asc(pickupMatchPlayers.teamIndex));

    const self = playerRows.find((p) => p.discordUserId === discordUserId);
    if (!self) {
      return { ok: false as const, code: "not_participant" as const };
    }

    const { maps: candidateMaps } = await loadCandidateDuelMaps(
      tx,
      pickup.mappoolSlug,
    );
    const maxRerolls = Math.min(
      MAX_REROLLS,
      Math.max(0, candidateMaps.length - 1),
    );
    if (pickup.rerollCount >= maxRerolls) {
      return {
        ok: false as const,
        code: "reroll_limit_reached" as const,
        maxRerolls,
      };
    }

    const nextVote = !self.wantsReroll;
    await tx
      .update(pickupMatchPlayers)
      .set({ wantsReroll: nextVote })
      .where(
        and(
          eq(pickupMatchPlayers.pickupMatchId, pickupId),
          eq(pickupMatchPlayers.discordUserId, discordUserId),
        ),
      );

    const updatedPlayers = playerRows.map((p) =>
      p.discordUserId === discordUserId ? { ...p, wantsReroll: nextVote } : p,
    );
    const votes = updatedPlayers.filter((p) => p.wantsReroll).length;

    if (votes < updatedPlayers.length) {
      return {
        ok: true as const,
        rerolled: false as const,
        votes,
        voted: nextVote,
        maxRerolls,
        pickup,
        players: updatedPlayers,
      };
    }

    const selection = selectNextRerollMap({
      candidateSlugs: candidateMaps.map((m) => m.slug),
      currentMapSlug: pickup.pickedMapSlug,
      excludedMapSlugs: pickup.excludedMapSlugs,
      rerollCount: pickup.rerollCount,
      randomIntFn: rng,
    });
    if (!selection.ok) {
      return {
        ok: false as const,
        code: selection.code,
        maxRerolls: selection.maxRerolls,
      };
    }

    const newMap = candidateMaps.find((m) => m.slug === selection.nextMapSlug)!;

    const [updatedPickup] = await tx
      .update(pickupMatches)
      .set({
        pickedMapSlug: selection.nextMapSlug,
        excludedMapSlugs: selection.nextExcluded,
        rerollCount: selection.nextRerollCount,
        updatedAt: now,
      })
      .where(eq(pickupMatches.id, pickupId))
      .returning();

    await tx
      .update(pickupMatchPlayers)
      .set({ wantsReroll: false })
      .where(eq(pickupMatchPlayers.pickupMatchId, pickupId));

    return {
      ok: true as const,
      rerolled: true as const,
      newMap,
      rerollCount: selection.nextRerollCount,
      maxRerolls: selection.maxRerolls,
      pickup: updatedPickup!,
      players: updatedPlayers.map((p) => ({ ...p, wantsReroll: false })),
    };
  });
}

export type VoteCancelResult =
  | {
      ok: false;
      code: "not_found" | "not_active" | "not_participant";
    }
  | {
      ok: true;
      cancelled: false;
      votes: number;
      voted: boolean;
      pickup: PickupMatch;
      players: PickupMatchPlayer[];
    }
  | {
      ok: true;
      cancelled: true;
      reason: "mutual_cancel" | "check_in_declined";
      pickup: PickupMatch;
      players: PickupMatchPlayer[];
      restoredPlayers?: PickupMatchPlayer[];
    };

export async function voteCancelPickup(
  db: Database,
  params: {
    discordUserId: string;
    pickupId?: number;
    mode: "toggle" | "set";
    now?: Date;
  },
): Promise<VoteCancelResult> {
  const now = params.now ?? new Date();

  let targetPickupId = params.pickupId;
  if (!targetPickupId) {
    const activeRows = await db
      .select({
        pickupMatchId: pickupMatchPlayers.pickupMatchId,
        status: pickupMatches.status,
      })
      .from(pickupMatchPlayers)
      .innerJoin(
        pickupMatches,
        eq(pickupMatchPlayers.pickupMatchId, pickupMatches.id),
      )
      .where(
        and(
          eq(pickupMatchPlayers.discordUserId, params.discordUserId),
          inArray(pickupMatches.status, ["check_in", "active"]),
        ),
      )
      .limit(1);

    if (!activeRows[0]) {
      return { ok: false, code: "not_found" };
    }
    targetPickupId = activeRows[0].pickupMatchId;
  }

  // Check if it's in check_in first
  const peekRows = await db
    .select({ status: pickupMatches.status })
    .from(pickupMatches)
    .where(eq(pickupMatches.id, targetPickupId))
    .limit(1);

  if (!peekRows[0]) {
    return { ok: false, code: "not_found" };
  }
  if (peekRows[0].status === "check_in") {
    const res = await cancelCheckIn(db, targetPickupId, {
      reason: "check_in_declined",
      decliningDiscordUserId: params.discordUserId,
      now,
    });
    if (!res.ok) {
      return {
        ok: false,
        code: res.code === "not_participant" ? "not_participant" : "not_active",
      };
    }
    return {
      ok: true,
      cancelled: true,
      reason: "check_in_declined",
      pickup: res.pickup,
      players: [...res.droppedPlayers, ...res.restoredPlayers],
      restoredPlayers: res.restoredPlayers,
    };
  }

  return db.transaction(async (tx) => {
    const pickupRows = await tx
      .select()
      .from(pickupMatches)
      .where(eq(pickupMatches.id, targetPickupId))
      .for("update");

    const pickup = pickupRows[0];
    if (!pickup) {
      return { ok: false as const, code: "not_found" as const };
    }
    if (pickup.status !== "active") {
      return { ok: false as const, code: "not_active" as const };
    }

    const playerRows = await tx
      .select()
      .from(pickupMatchPlayers)
      .where(eq(pickupMatchPlayers.pickupMatchId, targetPickupId))
      .orderBy(asc(pickupMatchPlayers.teamIndex));

    const self = playerRows.find(
      (p) => p.discordUserId === params.discordUserId,
    );
    if (!self) {
      return { ok: false as const, code: "not_participant" as const };
    }

    const nextVote = params.mode === "toggle" ? !self.wantsCancel : true;
    await tx
      .update(pickupMatchPlayers)
      .set({ wantsCancel: nextVote })
      .where(
        and(
          eq(pickupMatchPlayers.pickupMatchId, targetPickupId),
          eq(pickupMatchPlayers.discordUserId, params.discordUserId),
        ),
      );

    const updatedPlayers = playerRows.map((p) =>
      p.discordUserId === params.discordUserId
        ? { ...p, wantsCancel: nextVote }
        : p,
    );
    const votes = updatedPlayers.filter((p) => p.wantsCancel).length;

    if (votes < updatedPlayers.length) {
      return {
        ok: true as const,
        cancelled: false as const,
        votes,
        voted: nextVote,
        pickup,
        players: updatedPlayers,
      };
    }

    const [updatedPickup] = await tx
      .update(pickupMatches)
      .set({
        status: "cancelled",
        cancelReason: "mutual_cancel",
        updatedAt: now,
      })
      .where(eq(pickupMatches.id, targetPickupId))
      .returning();

    return {
      ok: true as const,
      cancelled: true as const,
      reason: "mutual_cancel" as const,
      pickup: updatedPickup!,
      players: updatedPlayers,
    };
  });
}

export type ForceCancelResult =
  | { ok: false; code: "not_found" | "not_cancellable" }
  | { ok: true; pickup: PickupMatch; players: PickupMatchPlayer[] };

export async function forceCancelPickup(
  db: Database,
  params: {
    pickupId: number;
    actorSteamId: string;
    actorRole: AdminRole;
    reason?: string | null;
    discordUserId: string;
    discordServerId?: string | null;
    now?: Date;
  },
): Promise<ForceCancelResult> {
  const now = params.now ?? new Date();

  return db.transaction(async (tx) => {
    const pickupRows = await tx
      .select()
      .from(pickupMatches)
      .where(eq(pickupMatches.id, params.pickupId))
      .for("update");

    const pickup = pickupRows[0];
    if (!pickup) {
      return { ok: false as const, code: "not_found" as const };
    }
    if (pickup.status !== "check_in" && pickup.status !== "active") {
      return { ok: false as const, code: "not_cancellable" as const };
    }

    const previousStatus = pickup.status;
    const playerRows = await tx
      .select()
      .from(pickupMatchPlayers)
      .where(eq(pickupMatchPlayers.pickupMatchId, params.pickupId))
      .orderBy(asc(pickupMatchPlayers.teamIndex));

    const [updatedPickup] = await tx
      .update(pickupMatches)
      .set({
        status: "cancelled",
        cancelReason: "staff_cancel",
        checkInExpiresAt: null,
        updatedAt: now,
      })
      .where(eq(pickupMatches.id, params.pickupId))
      .returning();

    await writeBotAuditLog(tx, {
      actorSteamId: params.actorSteamId,
      actorRole: params.actorRole,
      action: "pickup.force_cancel",
      targetType: "pickup_match",
      targetId: String(params.pickupId),
      payload: {
        pickupId: params.pickupId,
        previousStatus,
        reason: params.reason?.trim() || null,
        discordUserId: params.discordUserId,
        discordServerId: params.discordServerId ?? null,
      },
    });

    return {
      ok: true as const,
      pickup: updatedPickup!,
      players: playerRows,
    };
  });
}

export async function updateUserExpireMinutes(
  db: Database,
  discordUserId: string,
  minutes: number,
  now: Date = new Date(),
): Promise<{ expireMinutes: number; updatedQueues: number }> {
  const clamped = Math.min(
    MAX_EXPIRE_MINUTES,
    Math.max(MIN_EXPIRE_MINUTES, Math.round(minutes)),
  );
  const expiresAt = new Date(now.getTime() + clamped * 60_000);

  return db.transaction(async (tx) => {
    await tx
      .insert(pickupUserPrefs)
      .values({
        discordUserId,
        expireMinutes: clamped,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: pickupUserPrefs.discordUserId,
        set: {
          expireMinutes: clamped,
          updatedAt: now,
        },
      });

    const updated = await tx
      .update(pickupQueueEntries)
      .set({ expiresAt })
      .where(eq(pickupQueueEntries.discordUserId, discordUserId))
      .returning({ id: pickupQueueEntries.id });

    return { expireMinutes: clamped, updatedQueues: updated.length };
  });
}

export async function updateUserAutoReady(
  db: Database,
  discordUserId: string,
  enabled: boolean,
  now: Date = new Date(),
): Promise<void> {
  await db
    .insert(pickupUserPrefs)
    .values({
      discordUserId,
      autoReady: enabled,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: pickupUserPrefs.discordUserId,
      set: {
        autoReady: enabled,
        updatedAt: now,
      },
    });
}

export interface SweepExpiredResult {
  expiredQueueCount: number;
  affectedScopes: string[];
  timedOutCheckIns: Array<{
    pickup: PickupMatch;
    droppedPlayers: PickupMatchPlayer[];
    restoredPlayers: PickupMatchPlayer[];
  }>;
  expiredActivePickups: Array<{
    pickup: PickupMatch;
    players: PickupMatchPlayer[];
  }>;
}

export async function sweepExpiredPickups(
  db: Database,
  now: Date = new Date(),
): Promise<SweepExpiredResult> {
  const affectedScopeSet = new Set<string>();

  // 1. Purge expired queue entries
  const expiredQueues = await db
    .delete(pickupQueueEntries)
    .where(lte(pickupQueueEntries.expiresAt, now))
    .returning({ poolScope: pickupQueueEntries.poolScope });

  for (const row of expiredQueues) {
    affectedScopeSet.add(row.poolScope);
  }

  // 2. Expire timed-out check-ins
  const timedOutCheckInRows = await db
    .select({ id: pickupMatches.id })
    .from(pickupMatches)
    .where(
      and(
        eq(pickupMatches.status, "check_in"),
        lte(pickupMatches.checkInExpiresAt, now),
      ),
    );

  const timedOutCheckIns: SweepExpiredResult["timedOutCheckIns"] = [];
  for (const row of timedOutCheckInRows) {
    const res = await cancelCheckIn(db, row.id, {
      reason: "check_in_timeout",
      now,
    });
    if (res.ok) {
      affectedScopeSet.add(res.pickup.poolScope);
      timedOutCheckIns.push({
        pickup: res.pickup,
        droppedPlayers: res.droppedPlayers,
        restoredPlayers: res.restoredPlayers,
      });
    }
  }

  // 3. Expire unplayed active pickups (45m TTL)
  const expiredActiveRows = await db
    .update(pickupMatches)
    .set({
      status: "expired",
      updatedAt: now,
    })
    .where(
      and(
        eq(pickupMatches.status, "active"),
        lte(pickupMatches.expiresAt, now),
      ),
    )
    .returning();

  const expiredActivePickups: SweepExpiredResult["expiredActivePickups"] = [];
  for (const pickup of expiredActiveRows) {
    affectedScopeSet.add(pickup.poolScope);
    const pRows = await db
      .select()
      .from(pickupMatchPlayers)
      .where(eq(pickupMatchPlayers.pickupMatchId, pickup.id))
      .orderBy(asc(pickupMatchPlayers.teamIndex));
    expiredActivePickups.push({ pickup, players: pRows });
  }

  return {
    expiredQueueCount: expiredQueues.length,
    affectedScopes: Array.from(affectedScopeSet),
    timedOutCheckIns,
    expiredActivePickups,
  };
}
