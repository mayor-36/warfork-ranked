import { createHash, randomInt } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import {
  competitions,
  discordChannelConfigs,
  discordLinks,
  discordServerConfigs,
  maps,
  pickupActivePlayers,
  pickupMappools,
  pickupMatches,
  pickupMatchPlayers,
  pickupQueueEntries,
  pickupUserPrefs,
  playerRatings,
  servers,
  type Database,
  type DiscordChannelConfig,
  type DiscordServerConfig,
  type GameMap,
  type PickupMatch,
  type PickupMatchPlayer,
  type PickupOriginChannel,
  type PickupSavedQueueEntry,
} from "@warfork-ranked/db";
import {
  ACTIVE_COMPETITION_MAPPOOL_STATUSES,
  getPickupQueueConfig,
  isSupportedPickupGametype,
  isUnrankedGametype,
  UNRANKED_ANY_REGION,
  type AdminRole,
  type PickupGametype,
} from "@warfork-ranked/shared";
import { writeBotAuditLog } from "../audit.js";
import { getActiveBannedSteamIds, isSteamIdBanned } from "./playerContext.js";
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

export function isWaitingPlayerAutoReady(
  waitingJoinedAt: Date,
  waitingAutoReady: boolean,
  now: Date,
): boolean {
  const ageMs = now.getTime() - waitingJoinedAt.getTime();
  return ageMs <= FRESH_READY_WINDOW_MS || waitingAutoReady;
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
  const waitingReady = isWaitingPlayerAutoReady(
    params.waitingJoinedAt,
    params.waitingAutoReady,
    params.now,
  );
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

export const GLOBAL_MATCHMAKING_LOCK_KEY = "warfork:pickup:matchmaking:v1";

export function computeBucketLockKeys(bucketKey: string): [number, number] {
  const digest = createHash("sha256").update(bucketKey, "utf8").digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

async function acquireMatchmakingLock(
  tx: Pick<Database, "execute">,
): Promise<void> {
  const [lockHi, lockLo] = computeBucketLockKeys(GLOBAL_MATCHMAKING_LOCK_KEY);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockHi}, ${lockLo})`);
}

async function findActivePickupIdForPlayer(
  tx: Pick<Database, "select">,
  discordUserId: string,
  steamId: string | null,
): Promise<number | null> {
  const activeCond = steamId
    ? or(
        eq(pickupActivePlayers.discordUserId, discordUserId),
        eq(pickupActivePlayers.steamId, steamId),
      )
    : eq(pickupActivePlayers.discordUserId, discordUserId);

  const activeFast = await tx
    .select({ pickupMatchId: pickupActivePlayers.pickupMatchId })
    .from(pickupActivePlayers)
    .where(activeCond)
    .limit(1);
  if (activeFast[0]) {
    return activeFast[0].pickupMatchId;
  }

  const playerCond = steamId
    ? or(
        eq(pickupMatchPlayers.discordUserId, discordUserId),
        eq(pickupMatchPlayers.steamId, steamId),
      )
    : eq(pickupMatchPlayers.discordUserId, discordUserId);

  const activeMatchRows = await tx
    .select({ pickupMatchId: pickupMatchPlayers.pickupMatchId })
    .from(pickupMatchPlayers)
    .innerJoin(
      pickupMatches,
      eq(pickupMatchPlayers.pickupMatchId, pickupMatches.id),
    )
    .where(
      and(
        playerCond,
        inArray(pickupMatches.status, ["check_in", "active"]),
      ),
    )
    .limit(1);

  return activeMatchRows[0]?.pickupMatchId ?? null;
}

export function normalizeChannelAllowedGametypes(
  raw: readonly string[] | null | undefined,
): PickupGametype[] {
  if (!raw || raw.length === 0) {
    return ["duel"];
  }
  const out: PickupGametype[] = [];
  const seen = new Set<PickupGametype>();
  for (const item of raw) {
    if (isSupportedPickupGametype(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out.length > 0 ? out : ["duel"];
}

export interface ChannelQueueContext {
  channelConfig: DiscordChannelConfig | null;
  serverConfig: DiscordServerConfig | null;
  poolScope: string;
  scopeLabel: "global" | "private";
  allowedGametypes: PickupGametype[];
  allowedRegions: string[] | null;
  mode: "pickup" | "feed" | "both";
  configuredLockedMappool: string | null;
  effectiveLockedMappool: string | null;
  lockedMappoolDisplayName: string | null;
  lockedMappoolFallback: boolean;
}

export interface ActivePickupMappool {
  slug: string;
  displayName: string;
  source: "competition" | "pickup";
  mapSlugs: string[];
  activeMaps: GameMap[];
}

export interface EffectiveLockedMappoolInfo {
  configuredLockedMappool: string | null;
  effectiveLockedMappool: string | null;
  lockedMappoolDisplayName: string | null;
  lockedMappoolFallback: boolean;
}

export type ChannelMappoolLockResult =
  | { ok: true; mappoolSlug: string | null }
  | { ok: false; error: string };

export function applyChannelMappoolLock(params: {
  parsedMappoolSlug: string | null;
  explicitDefaultPool: boolean;
  effectiveLockedMappool?: string | null;
}): ChannelMappoolLockResult {
  const { parsedMappoolSlug, explicitDefaultPool } = params;
  const effectiveLockedMappool = params.effectiveLockedMappool ?? null;

  if (effectiveLockedMappool === null) {
    return { ok: true, mappoolSlug: parsedMappoolSlug };
  }

  if (effectiveLockedMappool === "default") {
    if (parsedMappoolSlug !== null) {
      return {
        ok: false,
        error:
          "This channel is locked to the **default** Warfork Ranked Duel mappool.",
      };
    }
    return { ok: true, mappoolSlug: null };
  }

  if (explicitDefaultPool) {
    return {
      ok: false,
      error: `This channel is locked to the \`${effectiveLockedMappool}\` mappool.`,
    };
  }

  if (
    parsedMappoolSlug !== null &&
    parsedMappoolSlug !== effectiveLockedMappool
  ) {
    return {
      ok: false,
      error: `This channel is locked to the \`${effectiveLockedMappool}\` mappool.`,
    };
  }

  return { ok: true, mappoolSlug: effectiveLockedMappool };
}

export async function loadActivePickupMappools(
  db: Pick<Database, "select">,
): Promise<{
  activeDuelMaps: GameMap[];
  pools: ActivePickupMappool[];
}> {
  const [activeDuelMaps, liveCups, customPools] = await Promise.all([
    db
      .select()
      .from(maps)
      .where(and(eq(maps.isActive, true), sql`'duel' = ANY(${maps.gametypes})`))
      .orderBy(asc(maps.slug)),
    db
      .select({
        slug: competitions.slug,
        title: competitions.title,
        mappoolSlugs: competitions.mappoolSlugs,
      })
      .from(competitions)
      .where(
        and(
          eq(competitions.gametype, "duel"),
          inArray(competitions.status, [...ACTIVE_COMPETITION_MAPPOOL_STATUSES]),
        ),
      )
      .orderBy(asc(competitions.slug)),
    db
      .select({
        slug: pickupMappools.slug,
        displayName: pickupMappools.displayName,
        mapSlugs: pickupMappools.mapSlugs,
      })
      .from(pickupMappools)
      .where(
        and(
          eq(pickupMappools.gametype, "duel"),
          eq(pickupMappools.isActive, true),
        ),
      )
      .orderBy(asc(pickupMappools.slug)),
  ]);

  const activeBySlug = new Map(
    activeDuelMaps.map((m) => [m.slug.toLowerCase(), m]),
  );

  const intersectMaps = (rawSlugs: readonly string[]): GameMap[] => {
    const seen = new Set<string>();
    const out: GameMap[] = [];
    for (const raw of rawSlugs) {
      const slug = raw.trim().toLowerCase();
      if (!slug || seen.has(slug)) {
        continue;
      }
      const found = activeBySlug.get(slug);
      if (found) {
        seen.add(slug);
        out.push(found);
      }
    }
    return out;
  };

  const pools: ActivePickupMappool[] = [];
  const seenPoolSlugs = new Set<string>(["default"]);

  // Live/upcoming competitions take precedence on slug collision
  for (const comp of liveCups) {
    const slug = comp.slug.trim().toLowerCase();
    if (!slug || seenPoolSlugs.has(slug)) {
      continue;
    }
    const activeMaps = intersectMaps(comp.mappoolSlugs);
    if (activeMaps.length === 0) {
      continue;
    }
    seenPoolSlugs.add(slug);
    pools.push({
      slug,
      displayName: comp.title.trim() || slug,
      source: "competition",
      mapSlugs: activeMaps.map((m) => m.slug),
      activeMaps,
    });
  }

  for (const pool of customPools) {
    const slug = pool.slug.trim().toLowerCase();
    if (!slug || seenPoolSlugs.has(slug)) {
      continue;
    }
    const activeMaps = intersectMaps(pool.mapSlugs);
    if (activeMaps.length === 0) {
      continue;
    }
    seenPoolSlugs.add(slug);
    pools.push({
      slug,
      displayName: pool.displayName.trim() || slug,
      source: "pickup",
      mapSlugs: activeMaps.map((m) => m.slug),
      activeMaps,
    });
  }

  return { activeDuelMaps, pools };
}

export async function resolveEffectiveLockedMappool(
  db: Pick<Database, "select">,
  configuredLockedMappool: string | null | undefined,
): Promise<EffectiveLockedMappoolInfo> {
  const raw = configuredLockedMappool?.trim().toLowerCase() || null;
  if (!raw) {
    return {
      configuredLockedMappool: null,
      effectiveLockedMappool: null,
      lockedMappoolDisplayName: null,
      lockedMappoolFallback: false,
    };
  }

  if (raw === "default") {
    return {
      configuredLockedMappool: "default",
      effectiveLockedMappool: "default",
      lockedMappoolDisplayName: "Warfork Ranked Active Duel Pool",
      lockedMappoolFallback: false,
    };
  }

  const loaded = await loadCandidateDuelMaps(db, raw);
  if (!loaded.mappoolNotFound && loaded.maps.length > 0) {
    return {
      configuredLockedMappool: raw,
      effectiveLockedMappool: raw,
      lockedMappoolDisplayName: loaded.displayName ?? raw,
      lockedMappoolFallback: false,
    };
  }

  return {
    configuredLockedMappool: raw,
    effectiveLockedMappool: "default",
    lockedMappoolDisplayName: "Warfork Ranked Active Duel Pool",
    lockedMappoolFallback: true,
  };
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

  const allowedGametypes = normalizeChannelAllowedGametypes(
    channelConfig?.allowedGametypes,
  );

  const lockInfo = await resolveEffectiveLockedMappool(
    db,
    channelConfig?.lockedMappool ?? null,
  );

  return {
    channelConfig,
    serverConfig,
    poolScope,
    scopeLabel,
    allowedGametypes,
    allowedRegions,
    mode,
    ...lockInfo,
  };
}

export async function loadCandidateDuelMaps(
  db: Pick<Database, "select">,
  mappoolSlug: string | null,
): Promise<{
  maps: GameMap[];
  mappoolNotFound: boolean;
  source?: "default" | "competition" | "pickup";
  displayName?: string;
}> {
  const activeDuelMaps = await db
    .select()
    .from(maps)
    .where(and(eq(maps.isActive, true), sql`'duel' = ANY(${maps.gametypes})`))
    .orderBy(asc(maps.slug));

  const normalizedSlug = mappoolSlug?.trim().toLowerCase() || null;
  if (!normalizedSlug) {
    return {
      maps: activeDuelMaps,
      mappoolNotFound: false,
      source: "default",
      displayName: "Warfork Ranked Active Duel Pool",
    };
  }

  const activeBySlug = new Map(
    activeDuelMaps.map((m) => [m.slug.toLowerCase(), m]),
  );

  const intersect = (rawSlugs: readonly string[]): GameMap[] => {
    const seen = new Set<string>();
    const filtered: GameMap[] = [];
    for (const raw of rawSlugs) {
      const slug = raw.trim().toLowerCase();
      if (!slug || seen.has(slug)) {
        continue;
      }
      const found = activeBySlug.get(slug);
      if (found) {
        seen.add(slug);
        filtered.push(found);
      }
    }
    return filtered;
  };

  // 1. Live/upcoming Duel competition takes precedence on slug collision
  const compRows = await db
    .select({
      slug: competitions.slug,
      title: competitions.title,
      mappoolSlugs: competitions.mappoolSlugs,
    })
    .from(competitions)
    .where(
      and(
        eq(competitions.slug, normalizedSlug),
        eq(competitions.gametype, "duel"),
        inArray(competitions.status, [...ACTIVE_COMPETITION_MAPPOOL_STATUSES]),
      ),
    )
    .limit(1);

  const comp = compRows[0];
  if (comp) {
    return {
      maps: intersect(comp.mappoolSlugs),
      mappoolNotFound: false,
      source: "competition",
      displayName: comp.title.trim() || comp.slug,
    };
  }

  // 2. Fallback to manual active pickup_mappools
  const poolRows = await db
    .select()
    .from(pickupMappools)
    .where(
      and(
        eq(pickupMappools.slug, normalizedSlug),
        eq(pickupMappools.gametype, "duel"),
        eq(pickupMappools.isActive, true),
      ),
    )
    .limit(1);

  const pool = poolRows[0];
  if (!pool) {
    return { maps: [], mappoolNotFound: true };
  }

  return {
    maps: intersect(pool.mapSlugs),
    mappoolNotFound: false,
    source: "pickup",
    displayName: pool.displayName.trim() || pool.slug,
  };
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

export type RepoppedPickup =
  | {
      outcome: "check_in";
      pickup: PickupMatch;
      players: PickupMatchPlayer[];
      affectedScopes: string[];
    }
  | {
      outcome: "started";
      pickup: PickupMatch;
      players: PickupMatchPlayer[];
      pickedMap: GameMap;
      candidateMapCount: number;
      affectedScopes: string[];
    }
  | {
      outcome: "unranked_popped";
      pickup: PickupMatch;
      players: PickupMatchPlayer[];
      affectedScopes: string[];
    };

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
      steamId: string | null;
      gametype: PickupGametype;
      poolScope: string;
      region: string;
      mappoolSlug: string | null;
      expiresAt: Date;
      queueSize: number;
      requiredPlayers: number;
      affectedScopes: string[];
    }
  | ({ ok: true } & RepoppedPickup);

type PgTx = Parameters<Parameters<Database["transaction"]>[0]>[0];

function buildSavedQueuesForPlayer(
  deletedRows: ReadonlyArray<{
    discordUserId: string;
    poolScope: string;
    gametype: string;
    region: string;
    mappoolSlug: string | null;
    originServerId: string;
    originChannelId: string;
    joinedAt: Date;
  }>,
  discordUserId: string,
  extraEntry?: {
    poolScope: string;
    gametype: PickupGametype;
    region: string;
    mappoolSlug: string | null;
    originServerId: string;
    originChannelId: string;
    joinedAt: Date;
  },
): PickupSavedQueueEntry[] {
  const out: PickupSavedQueueEntry[] = [];
  const seen = new Set<string>();
  const add = (row: {
    poolScope: string;
    gametype: string;
    region: string;
    mappoolSlug: string | null;
    originServerId: string;
    originChannelId: string;
    joinedAt: Date;
  }) => {
    const normalizedGametype: PickupGametype = isSupportedPickupGametype(
      row.gametype,
    )
      ? row.gametype
      : "duel";
    const key = `${row.poolScope}|${normalizedGametype}|${row.region}|${row.mappoolSlug ?? ""}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    out.push({
      poolScope: row.poolScope,
      gametype: normalizedGametype,
      region: row.region,
      mappoolSlug: row.mappoolSlug,
      originServerId: row.originServerId,
      originChannelId: row.originChannelId,
      joinedAt: row.joinedAt.toISOString(),
    });
  };

  for (const row of deletedRows) {
    if (row.discordUserId === discordUserId) {
      add(row);
    }
  }
  if (extraEntry) {
    add(extraEntry);
  }
  return out;
}

/**
 * Core matchmaking & queue insertion helper. MUST be called inside a
 * transaction that already holds `acquireMatchmakingLock(tx)`.
 */
async function tryMatchOrInsertInLockedTx(
  tx: PgTx,
  params: {
    discordUserId: string;
    steamId: string | null;
    discordDisplayName: string | null;
    guildId: string;
    channelId: string;
    poolScope: string;
    gametype: PickupGametype;
    region: string;
    mappoolSlug: string | null;
    candidateMaps: GameMap[];
    joinedAt: Date;
    now: Date;
    rng: RandomIntFn;
  },
): Promise<JoinQueueResult> {
  const modeCfg = getPickupQueueConfig(params.gametype);
  const requiredPlayers = modeCfg.requiredPlayers;
  const isUnranked = !modeCfg.isRanked;
  const effectiveRegion = isUnranked ? UNRANKED_ANY_REGION : params.region;
  const effectiveMappoolSlug = isUnranked ? null : params.mappoolSlug;

  const activeId = await findActivePickupIdForPlayer(
    tx,
    params.discordUserId,
    params.steamId,
  );
  if (activeId !== null) {
    return {
      ok: false as const,
      code: "already_in_match" as const,
      pickupId: activeId,
    };
  }

  const mappoolCond = effectiveMappoolSlug
    ? eq(pickupQueueEntries.mappoolSlug, effectiveMappoolSlug)
    : isNull(pickupQueueEntries.mappoolSlug);

  // Purge expired entries in this bucket
  await tx
    .delete(pickupQueueEntries)
    .where(
      and(
        eq(pickupQueueEntries.poolScope, params.poolScope),
        eq(pickupQueueEntries.gametype, params.gametype),
        eq(pickupQueueEntries.region, effectiveRegion),
        mappoolCond,
        lte(pickupQueueEntries.expiresAt, params.now),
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
  const expiresAt = new Date(params.now.getTime() + expireMinutes * 60_000);

  const bucketEntries = await tx
    .select()
    .from(pickupQueueEntries)
    .where(
      and(
        eq(pickupQueueEntries.poolScope, params.poolScope),
        eq(pickupQueueEntries.gametype, params.gametype),
        eq(pickupQueueEntries.region, effectiveRegion),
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
        ...(params.discordDisplayName !== null
          ? { discordDisplayName: params.discordDisplayName }
          : {}),
      })
      .where(eq(pickupQueueEntries.id, existingSelf.id));

    return {
      ok: true as const,
      outcome: "already_queued" as const,
      steamId: params.steamId,
      gametype: params.gametype,
      poolScope: params.poolScope,
      region: effectiveRegion,
      mappoolSlug: effectiveMappoolSlug,
      expiresAt,
      queueSize: bucketEntries.length,
      requiredPlayers,
      affectedScopes: [params.poolScope],
    };
  }

  // Collect up to (requiredPlayers - 1) oldest valid waiting players.
  // Batch ban & active-pickup checks in parallel before looping to avoid N+1
  // queries while holding GLOBAL_MATCHMAKING_LOCK_KEY.
  const candidateDiscordIds = Array.from(
    new Set(
      bucketEntries
        .map((c) => c.discordUserId)
        .filter((id) => id !== params.discordUserId),
    ),
  );
  const candidateSteamIds = Array.from(
    new Set(
      bucketEntries
        .map((c) => c.steamId)
        .filter(
          (id): id is string =>
            typeof id === "string" && id.length > 0 && id !== params.steamId,
        ),
    ),
  );

  const [bannedSteamSet, activeFastRows, activeMatchRows] =
    candidateDiscordIds.length > 0
      ? await Promise.all([
          getActiveBannedSteamIds(tx, candidateSteamIds, params.now),
          tx
            .select({
              discordUserId: pickupActivePlayers.discordUserId,
              steamId: pickupActivePlayers.steamId,
            })
            .from(pickupActivePlayers)
            .where(
              candidateSteamIds.length > 0
                ? or(
                    inArray(
                      pickupActivePlayers.discordUserId,
                      candidateDiscordIds,
                    ),
                    inArray(pickupActivePlayers.steamId, candidateSteamIds),
                  )
                : inArray(
                    pickupActivePlayers.discordUserId,
                    candidateDiscordIds,
                  ),
            ),
          tx
            .select({
              discordUserId: pickupMatchPlayers.discordUserId,
              steamId: pickupMatchPlayers.steamId,
            })
            .from(pickupMatchPlayers)
            .innerJoin(
              pickupMatches,
              eq(pickupMatchPlayers.pickupMatchId, pickupMatches.id),
            )
            .where(
              and(
                inArray(pickupMatches.status, ["check_in", "active"]),
                candidateSteamIds.length > 0
                  ? or(
                      inArray(
                        pickupMatchPlayers.discordUserId,
                        candidateDiscordIds,
                      ),
                      inArray(pickupMatchPlayers.steamId, candidateSteamIds),
                    )
                  : inArray(
                      pickupMatchPlayers.discordUserId,
                      candidateDiscordIds,
                    ),
              ),
            ),
        ])
      : [new Set<string>(), [], []];

  const activeDiscordSet = new Set<string>();
  const activeSteamSet = new Set<string>();
  for (const row of [...activeFastRows, ...activeMatchRows]) {
    activeDiscordSet.add(row.discordUserId);
    if (row.steamId) {
      activeSteamSet.add(row.steamId);
    }
  }

  const selectedWaiting: Array<(typeof bucketEntries)[number]> = [];
  const staleDiscordIdsToPrune: string[] = [];
  const seenDiscordIds = new Set<string>([params.discordUserId]);
  const seenSteamIds = new Set<string>(
    params.steamId ? [params.steamId] : [],
  );

  for (const candidate of bucketEntries) {
    if (seenDiscordIds.has(candidate.discordUserId)) {
      continue;
    }
    if (candidate.steamId !== null && seenSteamIds.has(candidate.steamId)) {
      continue;
    }
    if (candidate.steamId !== null && bannedSteamSet.has(candidate.steamId)) {
      staleDiscordIdsToPrune.push(candidate.discordUserId);
      continue;
    }
    if (
      activeDiscordSet.has(candidate.discordUserId) ||
      (candidate.steamId !== null && activeSteamSet.has(candidate.steamId))
    ) {
      staleDiscordIdsToPrune.push(candidate.discordUserId);
      continue;
    }
    seenDiscordIds.add(candidate.discordUserId);
    if (candidate.steamId !== null) {
      seenSteamIds.add(candidate.steamId);
    }
    selectedWaiting.push(candidate);
    if (selectedWaiting.length >= requiredPlayers - 1) {
      break;
    }
  }

  if (staleDiscordIdsToPrune.length > 0) {
    await tx
      .delete(pickupQueueEntries)
      .where(
        inArray(
          pickupQueueEntries.discordUserId,
          Array.from(new Set(staleDiscordIdsToPrune)),
        ),
      );
  }

  if (selectedWaiting.length < requiredPlayers - 1) {
    await tx.insert(pickupQueueEntries).values({
      poolScope: params.poolScope,
      gametype: params.gametype,
      region: effectiveRegion,
      mappoolSlug: effectiveMappoolSlug,
      discordUserId: params.discordUserId,
      steamId: params.steamId,
      discordDisplayName: params.discordDisplayName,
      originServerId: params.guildId,
      originChannelId: params.channelId,
      joinedAt: params.joinedAt,
      expiresAt,
    });

    return {
      ok: true as const,
      outcome: "queued" as const,
      steamId: params.steamId,
      gametype: params.gametype,
      poolScope: params.poolScope,
      region: effectiveRegion,
      mappoolSlug: effectiveMappoolSlug,
      expiresAt,
      queueSize: selectedWaiting.length + 1,
      requiredPlayers,
      affectedScopes: [params.poolScope],
    };
  }

  // Atomically remove ALL matched players from ALL queues across all gametypes/scopes/mappools
  const matchedDiscordIds = [
    ...selectedWaiting.map((w) => w.discordUserId),
    params.discordUserId,
  ];
  const deletedEntries = await tx
    .delete(pickupQueueEntries)
    .where(inArray(pickupQueueEntries.discordUserId, matchedDiscordIds))
    .returning({
      id: pickupQueueEntries.id,
      discordUserId: pickupQueueEntries.discordUserId,
      poolScope: pickupQueueEntries.poolScope,
      gametype: pickupQueueEntries.gametype,
      region: pickupQueueEntries.region,
      mappoolSlug: pickupQueueEntries.mappoolSlug,
      originServerId: pickupQueueEntries.originServerId,
      originChannelId: pickupQueueEntries.originChannelId,
      joinedAt: pickupQueueEntries.joinedAt,
    });

  const deletedIdSet = new Set(deletedEntries.map((row) => row.id));
  if (!selectedWaiting.every((w) => deletedIdSet.has(w.id))) {
    await tx.insert(pickupQueueEntries).values({
      poolScope: params.poolScope,
      gametype: params.gametype,
      region: effectiveRegion,
      mappoolSlug: effectiveMappoolSlug,
      discordUserId: params.discordUserId,
      steamId: params.steamId,
      discordDisplayName: params.discordDisplayName,
      originServerId: params.guildId,
      originChannelId: params.channelId,
      joinedAt: params.joinedAt,
      expiresAt,
    });

    return {
      ok: true as const,
      outcome: "queued" as const,
      steamId: params.steamId,
      gametype: params.gametype,
      poolScope: params.poolScope,
      region: effectiveRegion,
      mappoolSlug: effectiveMappoolSlug,
      expiresAt,
      queueSize: 1,
      requiredPlayers,
      affectedScopes: [params.poolScope],
    };
  }

  const affectedScopes = Array.from(
    new Set([
      params.poolScope,
      ...deletedEntries.map((row) => row.poolScope),
    ]),
  );

  const waitingDiscordIds = selectedWaiting.map((w) => w.discordUserId);
  const nonNullSteamIds = [
    ...selectedWaiting.map((w) => w.steamId),
    params.steamId,
  ].filter((id): id is string => typeof id === "string" && id.length > 0);

  const [waitingPrefRows, ratingRows] = await Promise.all([
    tx
      .select({
        discordUserId: pickupUserPrefs.discordUserId,
        autoReady: pickupUserPrefs.autoReady,
      })
      .from(pickupUserPrefs)
      .where(inArray(pickupUserPrefs.discordUserId, waitingDiscordIds)),
    !isUnranked && nonNullSteamIds.length > 0
      ? tx
          .select({
            steamId: playerRatings.steamId,
            displayRating: playerRatings.displayRating,
            isProvisional: playerRatings.isProvisional,
          })
          .from(playerRatings)
          .where(
            and(
              inArray(playerRatings.steamId, nonNullSteamIds),
              eq(playerRatings.gametype, "duel"),
              eq(playerRatings.seasonId, "all-time"),
              eq(playerRatings.region, effectiveRegion),
              eq(playerRatings.mapName, "all"),
            ),
          )
      : Promise.resolve([]),
  ]);

  const autoReadyByDiscord = new Map(
    waitingPrefRows.map((r) => [r.discordUserId, r.autoReady]),
  );
  const ratingBySteam = new Map(ratingRows.map((r) => [r.steamId, r]));

  const waitingReadyFlags = selectedWaiting.map((w) =>
    isWaitingPlayerAutoReady(
      w.joinedAt,
      autoReadyByDiscord.get(w.discordUserId) ?? false,
      params.now,
    ),
  );
  const immediateStart = waitingReadyFlags.every(Boolean);

  const originChannelsJson = dedupeOriginChannels([
    ...selectedWaiting.map((w) => ({
      serverId: w.originServerId,
      channelId: w.originChannelId,
    })),
    {
      serverId: params.guildId,
      channelId: params.channelId,
    },
  ]);

  const joiningSavedQueues = buildSavedQueuesForPlayer(
    deletedEntries,
    params.discordUserId,
    {
      poolScope: params.poolScope,
      gametype: params.gametype,
      region: effectiveRegion,
      mappoolSlug: effectiveMappoolSlug,
      originServerId: params.guildId,
      originChannelId: params.channelId,
      joinedAt: params.joinedAt,
    },
  );

  // Case A: All players auto-ready & Unranked mode -> immediate completion, zero active-player locks
  if (immediateStart && isUnranked) {
    const [pickup] = await tx
      .insert(pickupMatches)
      .values({
        poolScope: params.poolScope,
        gametype: params.gametype,
        teamCount: modeCfg.teamCount,
        playersPerTeam: modeCfg.playersPerTeam,
        region: effectiveRegion,
        mappoolSlug: null,
        status: "completed",
        pickedMapSlug: null,
        excludedMapSlugs: [],
        rerollCount: 0,
        startedAt: params.now,
        completedAt: params.now,
        expiresAt: null,
        originChannelsJson,
        createdAt: params.now,
        updatedAt: params.now,
      })
      .returning();

    const playerValues = [
      ...selectedWaiting.map((w) => ({
        pickupMatchId: pickup!.id,
        discordUserId: w.discordUserId,
        steamId: w.steamId,
        discordDisplayName: w.discordDisplayName,
        teamIndex: 0,
        isReady: true,
        wantsReroll: false,
        wantsCancel: false,
        ratingBefore: null,
        isProvisionalBefore: null,
        originServerId: w.originServerId,
        originChannelId: w.originChannelId,
        queueJoinedAt: w.joinedAt,
        savedQueuesJson: buildSavedQueuesForPlayer(
          deletedEntries,
          w.discordUserId,
        ),
      })),
      {
        pickupMatchId: pickup!.id,
        discordUserId: params.discordUserId,
        steamId: params.steamId,
        discordDisplayName: params.discordDisplayName,
        teamIndex: 0,
        isReady: true,
        wantsReroll: false,
        wantsCancel: false,
        ratingBefore: null,
        isProvisionalBefore: null,
        originServerId: params.guildId,
        originChannelId: params.channelId,
        queueJoinedAt: params.joinedAt,
        savedQueuesJson: joiningSavedQueues,
      },
    ];

    const insertedPlayers = await tx
      .insert(pickupMatchPlayers)
      .values(playerValues)
      .returning();

    return {
      ok: true as const,
      outcome: "unranked_popped" as const,
      pickup: pickup!,
      players: insertedPlayers,
      affectedScopes,
    };
  }

  // Case B: All players auto-ready & Ranked Duel -> immediate active match
  if (immediateStart) {
    const waitingEntry = selectedWaiting[0]!;
    const pickedMap =
      params.candidateMaps[params.rng(0, params.candidateMaps.length)]!;
    const [pickup] = await tx
      .insert(pickupMatches)
      .values({
        poolScope: params.poolScope,
        gametype: "duel",
        teamCount: 2,
        playersPerTeam: 1,
        region: effectiveRegion,
        mappoolSlug: effectiveMappoolSlug,
        status: "active",
        pickedMapSlug: pickedMap.slug,
        excludedMapSlugs: [],
        rerollCount: 0,
        startedAt: params.now,
        expiresAt: new Date(params.now.getTime() + ACTIVE_PICKUP_TTL_MS),
        originChannelsJson,
        createdAt: params.now,
        updatedAt: params.now,
      })
      .returning();

    const wRating = waitingEntry.steamId
      ? ratingBySteam.get(waitingEntry.steamId)
      : undefined;
    const jRating = params.steamId
      ? ratingBySteam.get(params.steamId)
      : undefined;

    const insertedPlayers = await tx
      .insert(pickupMatchPlayers)
      .values([
        {
          pickupMatchId: pickup!.id,
          discordUserId: waitingEntry.discordUserId,
          steamId: waitingEntry.steamId,
          discordDisplayName: waitingEntry.discordDisplayName,
          teamIndex: 0,
          isReady: true,
          wantsReroll: false,
          wantsCancel: false,
          ratingBefore: wRating?.displayRating ?? null,
          isProvisionalBefore: wRating?.isProvisional ?? null,
          originServerId: waitingEntry.originServerId,
          originChannelId: waitingEntry.originChannelId,
          queueJoinedAt: waitingEntry.joinedAt,
          savedQueuesJson: buildSavedQueuesForPlayer(
            deletedEntries,
            waitingEntry.discordUserId,
          ),
        },
        {
          pickupMatchId: pickup!.id,
          discordUserId: params.discordUserId,
          steamId: params.steamId,
          discordDisplayName: params.discordDisplayName,
          teamIndex: 1,
          isReady: true,
          wantsReroll: false,
          wantsCancel: false,
          ratingBefore: jRating?.displayRating ?? null,
          isProvisionalBefore: jRating?.isProvisional ?? null,
          originServerId: params.guildId,
          originChannelId: params.channelId,
          queueJoinedAt: params.joinedAt,
          savedQueuesJson: joiningSavedQueues,
        },
      ])
      .returning();

    await tx.insert(pickupActivePlayers).values([
      {
        discordUserId: waitingEntry.discordUserId,
        steamId: waitingEntry.steamId,
        pickupMatchId: pickup!.id,
      },
      {
        discordUserId: params.discordUserId,
        steamId: params.steamId,
        pickupMatchId: pickup!.id,
      },
    ]);

    return {
      ok: true as const,
      outcome: "started" as const,
      pickup: pickup!,
      players: insertedPlayers,
      pickedMap,
      candidateMapCount: params.candidateMaps.length,
      affectedScopes,
    };
  }

  // Case C: At least one waiting player is stale (>2m without /auto_ready) -> 60s check_in
  const [pickup] = await tx
    .insert(pickupMatches)
    .values({
      poolScope: params.poolScope,
      gametype: params.gametype,
      teamCount: modeCfg.teamCount,
      playersPerTeam: modeCfg.playersPerTeam,
      region: effectiveRegion,
      mappoolSlug: effectiveMappoolSlug,
      status: "check_in",
      checkInExpiresAt: new Date(params.now.getTime() + CHECK_IN_TIMEOUT_MS),
      originChannelsJson,
      createdAt: params.now,
      updatedAt: params.now,
    })
    .returning();

  const checkInPlayers = [
    ...selectedWaiting.map((w, idx) => {
      const wRating =
        !isUnranked && w.steamId ? ratingBySteam.get(w.steamId) : undefined;
      return {
        pickupMatchId: pickup!.id,
        discordUserId: w.discordUserId,
        steamId: w.steamId,
        discordDisplayName: w.discordDisplayName,
        teamIndex: isUnranked ? 0 : idx,
        isReady: waitingReadyFlags[idx] ?? false,
        wantsReroll: false,
        wantsCancel: false,
        ratingBefore: wRating?.displayRating ?? null,
        isProvisionalBefore: wRating?.isProvisional ?? null,
        originServerId: w.originServerId,
        originChannelId: w.originChannelId,
        queueJoinedAt: w.joinedAt,
        savedQueuesJson: buildSavedQueuesForPlayer(
          deletedEntries,
          w.discordUserId,
        ),
      };
    }),
    (() => {
      const jRating =
        !isUnranked && params.steamId
          ? ratingBySteam.get(params.steamId)
          : undefined;
      return {
        pickupMatchId: pickup!.id,
        discordUserId: params.discordUserId,
        steamId: params.steamId,
        discordDisplayName: params.discordDisplayName,
        teamIndex: isUnranked ? 0 : 1,
        isReady: true,
        wantsReroll: false,
        wantsCancel: false,
        ratingBefore: jRating?.displayRating ?? null,
        isProvisionalBefore: jRating?.isProvisional ?? null,
        originServerId: params.guildId,
        originChannelId: params.channelId,
        queueJoinedAt: params.joinedAt,
        savedQueuesJson: joiningSavedQueues,
      };
    })(),
  ];

  const insertedPlayers = await tx
    .insert(pickupMatchPlayers)
    .values(checkInPlayers)
    .returning();

  await tx.insert(pickupActivePlayers).values([
    ...selectedWaiting.map((w) => ({
      discordUserId: w.discordUserId,
      steamId: w.steamId,
      pickupMatchId: pickup!.id,
    })),
    {
      discordUserId: params.discordUserId,
      steamId: params.steamId,
      pickupMatchId: pickup!.id,
    },
  ]);

  return {
    ok: true as const,
    outcome: "check_in" as const,
    pickup: pickup!,
    players: insertedPlayers,
    affectedScopes,
  };
}

export async function joinQueue(
  db: Database,
  params: {
    discordUserId: string;
    guildId: string;
    channelId: string;
    poolScope: string;
    gametype?: PickupGametype;
    region: string;
    mappoolSlug: string | null;
    discordDisplayName?: string | null;
    now?: Date;
    randomIntFn?: RandomIntFn;
  },
): Promise<JoinQueueResult> {
  const now = params.now ?? new Date();
  const rng = params.randomIntFn ?? randomInt;
  const gametype: PickupGametype = params.gametype ?? "duel";
  const isUnranked = isUnrankedGametype(gametype);

  return db.transaction(async (tx) => {
    const linkRows = await tx
      .select({ steamId: discordLinks.steamId })
      .from(discordLinks)
      .where(eq(discordLinks.discordUserId, params.discordUserId))
      .limit(1);

    const link = linkRows[0];
    if (!isUnranked && !link) {
      return { ok: false as const, code: "not_linked" as const };
    }

    if (link && (await isSteamIdBanned(tx, link.steamId, now))) {
      return { ok: false as const, code: "banned" as const };
    }

    let candidateMaps: GameMap[] = [];
    if (!isUnranked) {
      const loaded = await loadCandidateDuelMaps(tx, params.mappoolSlug);
      if (loaded.mappoolNotFound) {
        return { ok: false as const, code: "invalid_mappool" as const };
      }
      if (loaded.maps.length === 0) {
        return { ok: false as const, code: "no_active_maps" as const };
      }
      candidateMaps = loaded.maps;
    }

    // Acquire global matchmaking advisory lock BEFORE checking active matches
    // or mutating queue entries so double-joins & cross-bucket pops serialize cleanly.
    await acquireMatchmakingLock(tx);

    return tryMatchOrInsertInLockedTx(tx, {
      discordUserId: params.discordUserId,
      steamId: link?.steamId ?? null,
      discordDisplayName: params.discordDisplayName ?? null,
      guildId: params.guildId,
      channelId: params.channelId,
      poolScope: params.poolScope,
      gametype,
      region: isUnranked ? UNRANKED_ANY_REGION : params.region,
      mappoolSlug: isUnranked ? null : params.mappoolSlug,
      candidateMaps,
      joinedAt: now,
      now,
      rng,
    });
  });
}

export async function removeFromQueue(
  db: Database,
  params: {
    discordUserId: string;
    poolScope?: string;
    gametype?: PickupGametype;
    region?: string;
    mappoolSlug?: string | null;
    matchMappoolExactly?: boolean;
  },
): Promise<{
  removedCount: number;
  removedRegions: string[];
  removedQueues: Array<{
    gametype: PickupGametype;
    region: string;
    mappoolSlug: string | null;
  }>;
  steamId: string | null;
  discordDisplayName: string | null;
  affectedScopes: string[];
}> {
  const conditions = [
    eq(pickupQueueEntries.discordUserId, params.discordUserId),
  ];
  if (params.poolScope) {
    conditions.push(eq(pickupQueueEntries.poolScope, params.poolScope));
  }
  if (params.gametype) {
    conditions.push(eq(pickupQueueEntries.gametype, params.gametype));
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
      steamId: pickupQueueEntries.steamId,
      discordDisplayName: pickupQueueEntries.discordDisplayName,
      poolScope: pickupQueueEntries.poolScope,
      gametype: pickupQueueEntries.gametype,
      region: pickupQueueEntries.region,
      mappoolSlug: pickupQueueEntries.mappoolSlug,
    });

  const removedQueues: Array<{
    gametype: PickupGametype;
    region: string;
    mappoolSlug: string | null;
  }> = [];
  const seenQueues = new Set<string>();
  for (const r of deleted) {
    const gt: PickupGametype = isSupportedPickupGametype(r.gametype)
      ? r.gametype
      : "duel";
    const key = `${gt}|${r.region}|${r.mappoolSlug ?? ""}`;
    if (!seenQueues.has(key)) {
      seenQueues.add(key);
      removedQueues.push({
        gametype: gt,
        region: r.region,
        mappoolSlug: r.mappoolSlug,
      });
    }
  }

  return {
    removedCount: deleted.length,
    removedRegions: Array.from(
      new Set(
        deleted.map((r) =>
          isUnrankedGametype(r.gametype)
            ? r.gametype
            : r.mappoolSlug
              ? `${r.region} ${r.mappoolSlug}`
              : r.region,
        ),
      ),
    ),
    removedQueues,
    steamId: deleted.find((r) => r.steamId !== null)?.steamId ?? null,
    discordDisplayName:
      deleted.find((r) => r.discordDisplayName !== null)?.discordDisplayName ??
      null,
    affectedScopes: Array.from(new Set(deleted.map((r) => r.poolScope))),
  };
}

export type ConfirmCheckInResult =
  | {
      ok: false;
      code:
        | "not_found"
        | "not_in_check_in"
        | "check_in_expired"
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
    }
  | {
      ok: true;
      outcome: "unranked_popped";
      pickup: PickupMatch;
      players: PickupMatchPlayer[];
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
    if (
      pickup.checkInExpiresAt &&
      pickup.checkInExpiresAt.getTime() <= now.getTime()
    ) {
      return { ok: false as const, code: "check_in_expired" as const };
    }

    const playerRows = await tx
      .select()
      .from(pickupMatchPlayers)
      .where(eq(pickupMatchPlayers.pickupMatchId, pickupId))
      .orderBy(
        asc(pickupMatchPlayers.teamIndex),
        asc(pickupMatchPlayers.queueJoinedAt),
        asc(pickupMatchPlayers.discordUserId),
      );

    const self = playerRows.find((p) => p.discordUserId === discordUserId);
    if (!self) {
      return { ok: false as const, code: "not_participant" as const };
    }
    if (self.isReady) {
      return { ok: false as const, code: "already_ready" as const };
    }

    const updatedPlayers = playerRows.map((p) =>
      p.discordUserId === discordUserId ? { ...p, isReady: true } : p,
    );
    const allReady = updatedPlayers.every((p) => p.isReady);
    const isUnranked = isUnrankedGametype(pickup.gametype);

    let candidateMaps: GameMap[] = [];
    if (allReady && !isUnranked) {
      // Load candidate maps BEFORE mutating isReady so no_active_maps never commits partial state
      const loaded = await loadCandidateDuelMaps(tx, pickup.mappoolSlug);
      if (loaded.maps.length === 0) {
        return { ok: false as const, code: "no_active_maps" as const };
      }
      candidateMaps = loaded.maps;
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

    if (!allReady) {
      return {
        ok: true as const,
        outcome: "waiting_for_other" as const,
        pickup,
        players: updatedPlayers,
      };
    }

    if (isUnranked) {
      const [updatedPickup] = await tx
        .update(pickupMatches)
        .set({
          status: "completed",
          startedAt: now,
          completedAt: now,
          checkInExpiresAt: null,
          expiresAt: null,
          updatedAt: now,
        })
        .where(eq(pickupMatches.id, pickupId))
        .returning();

      await tx
        .delete(pickupActivePlayers)
        .where(eq(pickupActivePlayers.pickupMatchId, pickupId));

      return {
        ok: true as const,
        outcome: "unranked_popped" as const,
        pickup: updatedPickup!,
        players: updatedPlayers,
      };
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
      repoppedPickups: RepoppedPickup[];
      affectedScopes: string[];
    };

export async function cancelCheckIn(
  db: Database,
  pickupId: number,
  options: {
    reason: "check_in_declined" | "check_in_timeout";
    decliningDiscordUserId?: string;
    now?: Date;
    randomIntFn?: RandomIntFn;
  },
): Promise<CancelCheckInResult> {
  const now = options.now ?? new Date();
  const rng = options.randomIntFn ?? randomInt;

  return db.transaction(async (tx) => {
    await acquireMatchmakingLock(tx);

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
      .orderBy(
        asc(pickupMatchPlayers.teamIndex),
        asc(pickupMatchPlayers.queueJoinedAt),
        asc(pickupMatchPlayers.discordUserId),
      );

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

    await tx
      .delete(pickupActivePlayers)
      .where(eq(pickupActivePlayers.pickupMatchId, pickupId));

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

    const repoppedPickups: RepoppedPickup[] = [];
    const affectedScopeSet = new Set<string>([pickup.poolScope]);

    // Restore ready/non-declining players through the locked matchmaking path,
    // preserving their original joined_at AND any other saved queues.
    for (const player of restoredPlayers) {
      if (player.steamId && (await isSteamIdBanned(tx, player.steamId, now))) {
        continue;
      }

      const primaryGametype: PickupGametype = isSupportedPickupGametype(
        pickup.gametype,
      )
        ? pickup.gametype
        : "duel";
      const primaryJoinedAt = player.queueJoinedAt ?? pickup.createdAt;
      const bucketsToRestore: Array<{
        poolScope: string;
        gametype: PickupGametype;
        region: string;
        mappoolSlug: string | null;
        originServerId: string;
        originChannelId: string;
        joinedAt: Date;
      }> = [
        {
          poolScope: pickup.poolScope,
          gametype: primaryGametype,
          region: pickup.region,
          mappoolSlug: pickup.mappoolSlug,
          originServerId: player.originServerId,
          originChannelId: player.originChannelId,
          joinedAt: primaryJoinedAt,
        },
      ];

      const primaryKey = `${pickup.poolScope}|${primaryGametype}|${pickup.region}|${pickup.mappoolSlug ?? ""}`;
      for (const saved of player.savedQueuesJson ?? []) {
        const savedGametype: PickupGametype =
          saved.gametype && isSupportedPickupGametype(saved.gametype)
            ? saved.gametype
            : "duel";
        const key = `${saved.poolScope}|${savedGametype}|${saved.region}|${saved.mappoolSlug ?? ""}`;
        if (key === primaryKey) {
          continue;
        }
        const parsedJoined = new Date(saved.joinedAt);
        bucketsToRestore.push({
          poolScope: saved.poolScope,
          gametype: savedGametype,
          region: saved.region,
          mappoolSlug: saved.mappoolSlug,
          originServerId: saved.originServerId,
          originChannelId: saved.originChannelId,
          joinedAt: Number.isNaN(parsedJoined.getTime())
            ? primaryJoinedAt
            : parsedJoined,
        });
      }

      for (const bucket of bucketsToRestore) {
        const bucketUnranked = isUnrankedGametype(bucket.gametype);
        let candidateMaps: GameMap[] = [];
        if (!bucketUnranked) {
          if (!player.steamId) {
            continue;
          }
          const loaded = await loadCandidateDuelMaps(tx, bucket.mappoolSlug);
          if (loaded.mappoolNotFound || loaded.maps.length === 0) {
            continue;
          }
          candidateMaps = loaded.maps;
        }
        const res = await tryMatchOrInsertInLockedTx(tx, {
          discordUserId: player.discordUserId,
          steamId: player.steamId,
          discordDisplayName: player.discordDisplayName ?? null,
          guildId: bucket.originServerId,
          channelId: bucket.originChannelId,
          poolScope: bucket.poolScope,
          gametype: bucket.gametype,
          region: bucketUnranked ? UNRANKED_ANY_REGION : bucket.region,
          mappoolSlug: bucketUnranked ? null : bucket.mappoolSlug,
          candidateMaps,
          joinedAt: bucket.joinedAt,
          now,
          rng,
        });
        if (!res.ok) {
          break;
        }
        for (const s of res.affectedScopes) {
          affectedScopeSet.add(s);
        }
        if (
          res.outcome === "check_in" ||
          res.outcome === "started" ||
          res.outcome === "unranked_popped"
        ) {
          repoppedPickups.push(res);
          // Player is now in a new match; stop restoring additional queues
          break;
        }
      }
    }

    return {
      ok: true as const,
      pickup: updatedPickup!,
      droppedPlayers,
      restoredPlayers,
      repoppedPickups,
      affectedScopes: Array.from(affectedScopeSet),
    };
  });
}

const inFlightProvisionPickups = new Set<number>();

export type ProvisionAndAssignServerResult = BotProvisionResponse & {
  alreadyInProgress?: boolean;
};

export async function provisionAndAssignServer(
  db: Database,
  workerClient: WorkerBotClient,
  params: {
    pickupId: number;
    region: string;
    mapSlug: string;
    playerNames: [string, string];
  },
): Promise<ProvisionAndAssignServerResult> {
  if (inFlightProvisionPickups.has(params.pickupId)) {
    return {
      ok: false,
      server: null,
      mapSwitched: false,
      alreadyInProgress: true,
      warning: "Server assignment is already in progress for this pickup.",
    };
  }

  inFlightProvisionPickups.add(params.pickupId);
  try {
    // Check inside a locked transaction whether pickup is still active and unassigned
    const precheck = await db.transaction(async (tx) => {
      const rows = await tx
        .select({
          status: pickupMatches.status,
          serverId: pickupMatches.serverId,
        })
        .from(pickupMatches)
        .where(eq(pickupMatches.id, params.pickupId))
        .for("update");

      const row = rows[0];
      if (!row || row.status !== "active") {
        return { kind: "not_active" as const };
      }
      if (row.serverId !== null) {
        const srvRows = await tx
          .select({
            id: servers.id,
            slug: servers.slug,
            name: servers.name,
            host: servers.host,
            udpPort: servers.udpPort,
          })
          .from(servers)
          .where(eq(servers.id, row.serverId))
          .limit(1);
        const srv = srvRows[0];
        return {
          kind: "already_assigned" as const,
          server: srv
            ? { ...srv, connectAddress: `${srv.host}:${srv.udpPort}` }
            : null,
        };
      }
      return { kind: "unassigned" as const };
    });

    if (precheck.kind === "not_active") {
      return {
        ok: false,
        server: null,
        mapSwitched: false,
        warning: "Pickup is no longer active.",
      };
    }

    if (precheck.kind === "already_assigned") {
      return {
        ok: true,
        server: precheck.server,
        mapSwitched: true,
      };
    }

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
      try {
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
              or(
                isNull(pickupMatches.serverId),
                eq(pickupMatches.serverId, response.server.id),
              ),
            ),
          );
      } catch {
        // Worker already atomically claimed server_id in DB; ignore duplicate races
      }
    }

    return response;
  } finally {
    inFlightProvisionPickups.delete(params.pickupId);
  }
}

/**
 * Atomically merges non-null `messageId`s into `pickup_matches.origin_channels_json`
 * inside a `FOR UPDATE` transaction so concurrent check-in posts and fast Ready clicks
 * never overwrite each other's recorded message IDs.
 */
export async function mergeOriginChannelMessageIds(
  db: Database,
  pickupId: number,
  updates: ReadonlyArray<{ channelId: string; messageId: string | null }>,
  options: { expectedStatuses?: readonly string[] } = {},
): Promise<PickupOriginChannel[]> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({
        status: pickupMatches.status,
        originChannelsJson: pickupMatches.originChannelsJson,
      })
      .from(pickupMatches)
      .where(eq(pickupMatches.id, pickupId))
      .for("update");

    const row = rows[0];
    if (!row) {
      return [];
    }
    if (
      options.expectedStatuses &&
      options.expectedStatuses.length > 0 &&
      !options.expectedStatuses.includes(row.status)
    ) {
      return row.originChannelsJson;
    }

    const updateByChannel = new Map<string, string>();
    for (const u of updates) {
      if (u.messageId) {
        updateByChannel.set(u.channelId, u.messageId);
      }
    }

    if (updateByChannel.size === 0) {
      return row.originChannelsJson;
    }

    const merged: PickupOriginChannel[] = row.originChannelsJson.map(
      (origin) => {
        const nextMsgId = updateByChannel.get(origin.channelId);
        return nextMsgId
          ? { ...origin, messageId: nextMsgId }
          : origin;
      },
    );

    await tx
      .update(pickupMatches)
      .set({
        originChannelsJson: merged,
        updatedAt: new Date(),
      })
      .where(eq(pickupMatches.id, pickupId));

    return merged;
  });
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
      .orderBy(
        asc(pickupMatchPlayers.teamIndex),
        asc(pickupMatchPlayers.queueJoinedAt),
        asc(pickupMatchPlayers.discordUserId),
      );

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
      repoppedPickups?: RepoppedPickup[];
      affectedScopes?: string[];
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
      repoppedPickups: res.repoppedPickups,
      affectedScopes: res.affectedScopes,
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
      .orderBy(
        asc(pickupMatchPlayers.teamIndex),
        asc(pickupMatchPlayers.queueJoinedAt),
        asc(pickupMatchPlayers.discordUserId),
      );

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

    await tx
      .delete(pickupActivePlayers)
      .where(eq(pickupActivePlayers.pickupMatchId, targetPickupId));

    return {
      ok: true as const,
      cancelled: true as const,
      reason: "mutual_cancel" as const,
      pickup: updatedPickup!,
      players: updatedPlayers,
      affectedScopes: [updatedPickup!.poolScope],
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
      .orderBy(
        asc(pickupMatchPlayers.teamIndex),
        asc(pickupMatchPlayers.queueJoinedAt),
        asc(pickupMatchPlayers.discordUserId),
      );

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

    await tx
      .delete(pickupActivePlayers)
      .where(eq(pickupActivePlayers.pickupMatchId, params.pickupId));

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
    repoppedPickups: RepoppedPickup[];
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
      for (const s of res.affectedScopes) {
        affectedScopeSet.add(s);
      }
      timedOutCheckIns.push({
        pickup: res.pickup,
        droppedPlayers: res.droppedPlayers,
        restoredPlayers: res.restoredPlayers,
        repoppedPickups: res.repoppedPickups,
      });
    }
  }

  // 3. Expire unplayed active pickups (45m TTL)
  const expiredActiveRows = await db.transaction(async (tx) => {
    const rows = await tx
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

    if (rows.length > 0) {
      await tx
        .delete(pickupActivePlayers)
        .where(
          inArray(
            pickupActivePlayers.pickupMatchId,
            rows.map((r) => r.id),
          ),
        );
    }
    return rows;
  });

  const expiredActivePickups: SweepExpiredResult["expiredActivePickups"] = [];
  for (const pickup of expiredActiveRows) {
    affectedScopeSet.add(pickup.poolScope);
    const pRows = await db
      .select()
      .from(pickupMatchPlayers)
      .where(eq(pickupMatchPlayers.pickupMatchId, pickup.id))
      .orderBy(
        asc(pickupMatchPlayers.teamIndex),
        asc(pickupMatchPlayers.queueJoinedAt),
        asc(pickupMatchPlayers.discordUserId),
      );
    expiredActivePickups.push({ pickup, players: pRows });
  }

  return {
    expiredQueueCount: expiredQueues.length,
    affectedScopes: Array.from(affectedScopeSet),
    timedOutCheckIns,
    expiredActivePickups,
  };
}
