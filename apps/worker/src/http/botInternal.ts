import net from "node:net";
import { and, asc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import {
  CUP_STOCK_WFDM_MAP_SLUG_SET,
  isPublicIpv4Address,
  isStockWfdmMap,
  normalizeMapSlug,
  sanitizeRconAnnouncementName,
  stripWarforkColors,
  type BotInternalCeremonialDmProvision,
  type BotInternalCommunityProbe,
  type BotInternalCompetitionProvision,
  type BotInternalProvision,
  type BotInternalReroll,
  type UnrankedPickupGametype,
} from "@warfork-ranked/shared";
import {
  cupCeremonialDm,
  cupMatches,
  maps,
  pickupCommunityServers,
  pickupMatches,
  servers,
  type Database,
  type PickupCommunityServer,
  type Server,
} from "@warfork-ranked/db";
import { executeServerRcon, isPrivateRconHost } from "../admin/rconControl.js";
import { defaultLogger, serializeError, type Logger } from "../logger.js";
import {
  queryServerStatus,
  type ParsedStatusPlayer,
  type UdpServerQueryResult,
} from "../udp/query.js";
import {
  extractBearerToken,
  hashApiToken,
  verifyApiTokenHash,
} from "./auth.js";

export const BOT_UDP_PROBE_TIMEOUT_MS = 2_000;
export const MIN_BOT_INTERNAL_TOKEN_LENGTH = 32;
const BOT_RCON_TIMEOUT_MS = 2_500;
const BOT_RCON_NONCRITICAL_TIMEOUT_MS = 1_500;
const MAX_RCON_SAY_LENGTH = 180;
const SERVER_LEASE_TTL_MS = 30_000;

const GENERIC_RCON_MAP_WARNING =
  "Server assigned, but automatic map switch failed. Switch the map manually in-game or retry.";
const GENERIC_RCON_SAY_WARNING =
  "Map switched, but the in-game pickup announcement could not be sent.";
const GENERIC_CUP_RCON_MAPPOOL_WARNING =
  "Server assigned, but automatic competition mappool switch failed. Use callvote mappool in-game.";
const GENERIC_CUP_RCON_MAP_WARNING =
  "Server assigned, but automatic map switch failed. Switch the map manually in-game or retry.";
const GENERIC_CUP_RCON_SAY_WARNING =
  "Map switched, but the in-game competition announcement could not be sent.";
const GENERIC_CUP_RCON_ASSIGN_WARNING =
  "Map switched, but the in-game cup assignment refresh cvar could not be set.";
const GENERIC_DM_RCON_START_WARNING =
  "Server assigned, but automatic Ceremonial DM startup failed. Switch to dm_ranked manually or retry.";
const GENERIC_DM_RCON_SAY_WARNING =
  "Ceremonial DM started, but the in-game announcement could not be sent.";

export type BotCandidateServer = Pick<
  Server,
  | "id"
  | "slug"
  | "name"
  | "host"
  | "udpPort"
  | "region"
  | "rconHost"
  | "rconPasswordEnc"
> & {
  installedMaps?: string[] | null;
};

export interface ProvisionedServerInfo {
  id: number;
  slug: string;
  name: string;
  host: string;
  udpPort: number;
  connectAddress: string;
}

export interface BotProvisionResponse {
  ok: boolean;
  server: ProvisionedServerInfo | null;
  mapSwitched: boolean;
  poolSwitched?: boolean;
  mapSlug?: string | null;
  warning?: string;
}

export interface ProbedCommunityServerInfo {
  id: number;
  gametype: UnrankedPickupGametype;
  host: string;
  udpPort: number;
  connectAddress: string;
  locationLabel: string;
  password: string | null;
  isOnline: boolean;
  hostname: string | null;
  mapName: string | null;
  clients: number | null;
  maxPlayers: number | null;
  activePlayers: number | null;
  latencyMs: number | null;
}

export interface BotCommunityProbeResponse {
  ok: true;
  servers: ProbedCommunityServerInfo[];
}

export type BotCommunityProbeEndpointResult =
  | { status: 200; body: BotCommunityProbeResponse }
  | { status: 400 | 403 | 404 | 409; body: { error: string } };

export type BotEndpointResult =
  | { status: 200; body: BotProvisionResponse }
  | { status: 400 | 403 | 404 | 409; body: { error: string } };

export type ClaimPickupServerOutcome =
  | "claimed"
  | "already_assigned"
  | "not_active"
  | "server_taken";

export interface ReserveServerExclude {
  excludePickupId?: number;
  excludeCupMatchId?: number;
  excludeCeremonialDmCompetitionId?: number;
}

export interface BotInternalDeps {
  db?: Database;
  rconEncKey?: string;
  allowPublicRcon?: boolean;
  logger?: Logger;
  randomFn?: () => number;
  queryServerStatusFn?: (
    host: string,
    port: number,
    timeoutMs: number,
  ) => Promise<UdpServerQueryResult>;
  executeServerRconFn?: typeof executeServerRcon;
  loadActiveDuelMapSlugsFn?: () => Promise<Set<string>>;
  loadActiveDmMapSlugsFn?: () => Promise<Set<string>>;
  loadRegionalServersFn?: (region: string) => Promise<BotCandidateServer[]>;
  loadServerByIdFn?: (serverId: number) => Promise<BotCandidateServer | null>;
  loadActiveReservedServerIdsFn?: (
    excludePickupId: number,
  ) => Promise<number[]>;
  loadActiveCupReservedServerIdsFn?: (
    excludeCupMatchId: number,
  ) => Promise<number[]>;
  loadActiveDmReservedServerIdsFn?: (
    excludeCompetitionId: number,
  ) => Promise<number[]>;
  claimPickupServerFn?: (params: {
    pickupId: number;
    region: string;
    serverId: number;
  }) => Promise<ClaimPickupServerOutcome>;
  claimCupMatchServerFn?: (params: {
    competitionId: number;
    cupMatchId: number;
    serverId: number;
  }) => Promise<ClaimPickupServerOutcome>;
  claimCeremonialDmServerFn?: (params: {
    competitionId: number;
    serverId: number;
  }) => Promise<ClaimPickupServerOutcome>;
  verifyPickupServerOwnershipFn?: (params: {
    pickupId: number;
    serverId: number;
    serverRegion: string;
    mapSlug: string;
  }) => Promise<boolean>;
  loadCommunityServersFn?: (
    gametype: UnrankedPickupGametype,
  ) => Promise<PickupCommunityServer[]>;
  enableCommunityProbeCache?: boolean;
}

// ============================================================================
// In-process per-region mutex + per-server lease table (prevents concurrent
// pickup and cup /provision calls from selecting and RCON'ing the same server)
// ============================================================================

interface ServerLease {
  ownerKey: string;
  expiresAtMs: number;
}

const serverLeases = new Map<number, ServerLease>();
const regionLocks = new Map<string, Promise<void>>();

function pruneExpiredLeases(nowMs: number = Date.now()): void {
  for (const [serverId, lease] of serverLeases.entries()) {
    if (lease.expiresAtMs <= nowMs) {
      serverLeases.delete(serverId);
    }
  }
}

function getActiveLeasedServerIds(
  excludeOwnerKey: string,
  nowMs: number = Date.now(),
): number[] {
  pruneExpiredLeases(nowMs);
  const out: number[] = [];
  for (const [serverId, lease] of serverLeases.entries()) {
    if (lease.ownerKey !== excludeOwnerKey) {
      out.push(serverId);
    }
  }
  return out;
}

function tryAcquireServerLease(
  serverId: number,
  ownerKey: string,
  nowMs: number = Date.now(),
): boolean {
  pruneExpiredLeases(nowMs);
  const existing = serverLeases.get(serverId);
  if (existing && existing.ownerKey !== ownerKey) {
    return false;
  }
  serverLeases.set(serverId, {
    ownerKey,
    expiresAtMs: nowMs + SERVER_LEASE_TTL_MS,
  });
  return true;
}

function releaseServerLease(serverId: number, ownerKey: string): void {
  const existing = serverLeases.get(serverId);
  if (existing && existing.ownerKey === ownerKey) {
    serverLeases.delete(serverId);
  }
}

async function withRegionProvisionLock<T>(
  region: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = regionLocks.get(region) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  regionLocks.set(region, chained);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (regionLocks.get(region) === chained) {
      regionLocks.delete(region);
    }
  }
}

async function withRegionsProvisionLock<T>(
  regions: readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  const sorted = [...new Set(regions)].sort((a, b) => a.localeCompare(b));
  const acquire = (index: number): Promise<T> => {
    const region = sorted[index];
    if (!region) {
      return fn();
    }
    return withRegionProvisionLock(region, () => acquire(index + 1));
  };
  return acquire(0);
}

/** Test-only helper to reset in-process server leases between test cases. */
export function resetBotServerLeasesForTests(): void {
  serverLeases.clear();
}

/**
 * Verifies that the HTTP socket peer IP is a private/RFC1918/Docker/loopback address.
 */
export function isAllowedBotSourceIp(
  remoteAddress: string | undefined | null,
): boolean {
  if (!remoteAddress) {
    return false;
  }
  const trimmed = remoteAddress.trim();
  const normalized = trimmed.toLowerCase().startsWith("::ffff:")
    ? trimmed.slice(7)
    : trimmed;
  if (net.isIP(normalized) === 0) {
    return false;
  }
  return isPrivateRconHost(normalized);
}

/**
 * Verifies `Authorization: Bearer <BOT_INTERNAL_API_TOKEN>` using constant-time SHA-256 comparison.
 * Returns `503` if `BOT_INTERNAL_API_TOKEN` is unset or shorter than `MIN_BOT_INTERNAL_TOKEN_LENGTH`.
 */
export function verifyBotInternalToken(
  authorizationHeader: string | string[] | undefined,
  expectedToken: string | undefined,
): { ok: true } | { ok: false; status: 401 | 503; error: string } {
  const configured = expectedToken?.trim();
  if (!configured || configured.length < MIN_BOT_INTERNAL_TOKEN_LENGTH) {
    return {
      ok: false,
      status: 503,
      error:
        "Bot internal API token is not configured or does not meet minimum strength requirements.",
    };
  }

  const candidate = extractBearerToken(authorizationHeader);
  if (!candidate) {
    return {
      ok: false,
      status: 401,
      error: "Missing or malformed Authorization Bearer token.",
    };
  }

  const expectedHash = hashApiToken(configured);
  if (!verifyApiTokenHash(candidate, expectedHash)) {
    return {
      ok: false,
      status: 401,
      error: "Invalid bot internal API token.",
    };
  }

  return { ok: true };
}

function isSpectatorPlayer(player: ParsedStatusPlayer): boolean {
  return player.score === -9999 || player.team === 0;
}

function toProvisionedServerInfo(
  server: BotCandidateServer,
): ProvisionedServerInfo {
  return {
    id: server.id,
    slug: server.slug,
    name: server.name,
    host: server.host,
    udpPort: server.udpPort,
    connectAddress: `${server.host}:${server.udpPort}`,
  };
}

function buildProvisionAnnouncement(
  pickupId: number,
  playerNames: readonly [string, string],
  mapSlug: string,
): string {
  const p0 = sanitizeRconAnnouncementName(playerNames[0]);
  const p1 = sanitizeRconAnnouncementName(playerNames[1]);
  return `Warfork Ranked Pickup #${pickupId}: ${p0} vs ${p1} on ${mapSlug}`.slice(
    0,
    MAX_RCON_SAY_LENGTH,
  );
}

function buildRerollAnnouncement(
  pickupId: number,
  playerNames: readonly [string, string],
  mapSlug: string,
): string {
  const p0 = sanitizeRconAnnouncementName(playerNames[0]);
  const p1 = sanitizeRconAnnouncementName(playerNames[1]);
  return `Warfork Ranked Pickup #${pickupId}: Map rerolled to ${mapSlug} (${p0} vs ${p1})`.slice(
    0,
    MAX_RCON_SAY_LENGTH,
  );
}

function buildCupProvisionAnnouncement(
  cupMatchId: number,
  poolSlug: string,
  playerNames: readonly [string, string],
  mapSlug: string,
): string {
  const p0 = sanitizeRconAnnouncementName(playerNames[0]);
  const p1 = sanitizeRconAnnouncementName(playerNames[1]);
  return `Warfork Ranked Cup #${cupMatchId}: ${p0} vs ${p1} on ${mapSlug} (pool: ${poolSlug})`.slice(
    0,
    MAX_RCON_SAY_LENGTH,
  );
}

function buildCeremonialDmAnnouncement(
  competitionTitle: string,
  mapSlug: string,
  timeLimitMin: number,
): string {
  const safeTitle = sanitizeRconAnnouncementName(competitionTitle);
  return `Warfork Ranked Cup Ceremonial DM: ${safeTitle} on ${mapSlug} (${timeLimitMin}m FFA)`.slice(
    0,
    MAX_RCON_SAY_LENGTH,
  );
}

function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const rec = err as { code?: unknown; cause?: { code?: unknown } };
  return rec.code === "23505" || rec.cause?.code === "23505";
}

async function defaultLoadActiveDuelMapSlugs(
  db: Database,
): Promise<Set<string>> {
  const rows = await db
    .select({ slug: maps.slug })
    .from(maps)
    .where(and(eq(maps.isActive, true), sql`'duel' = ANY(${maps.gametypes})`));

  return new Set(rows.map((row) => normalizeMapSlug(row.slug)).filter(Boolean));
}

async function defaultLoadActiveDmMapSlugs(
  db: Database,
): Promise<Set<string>> {
  const rows = await db
    .select({ slug: maps.slug })
    .from(maps)
    .where(eq(maps.isActive, true));

  return new Set(rows.map((row) => normalizeMapSlug(row.slug)).filter(Boolean));
}

async function defaultLoadRegionalServers(
  db: Database,
  region: string,
): Promise<BotCandidateServer[]> {
  return db
    .select({
      id: servers.id,
      slug: servers.slug,
      name: servers.name,
      host: servers.host,
      udpPort: servers.udpPort,
      region: servers.region,
      rconHost: servers.rconHost,
      rconPasswordEnc: servers.rconPasswordEnc,
      installedMaps: servers.installedMaps,
    })
    .from(servers)
    .where(
      and(
        eq(servers.region, region),
        eq(servers.isActive, true),
        isNull(servers.archivedAt),
      ),
    )
    .orderBy(asc(servers.id));
}

async function defaultLoadServerById(
  db: Database,
  serverId: number,
): Promise<BotCandidateServer | null> {
  const rows = await db
    .select({
      id: servers.id,
      slug: servers.slug,
      name: servers.name,
      host: servers.host,
      udpPort: servers.udpPort,
      region: servers.region,
      rconHost: servers.rconHost,
      rconPasswordEnc: servers.rconPasswordEnc,
      installedMaps: servers.installedMaps,
    })
    .from(servers)
    .where(
      and(
        eq(servers.id, serverId),
        eq(servers.isActive, true),
        isNull(servers.archivedAt),
      ),
    )
    .limit(1);

  return rows[0] ?? null;
}

export async function defaultLoadActiveReservedServerIds(
  db: Database,
  exclude: number | ReserveServerExclude = {},
): Promise<number[]> {
  const excludePickupId =
    typeof exclude === "number" ? exclude : exclude.excludePickupId;
  const excludeCupMatchId =
    typeof exclude === "number" ? undefined : exclude.excludeCupMatchId;
  const excludeCeremonialDmCompetitionId =
    typeof exclude === "number"
      ? undefined
      : exclude.excludeCeremonialDmCompetitionId;

  const pickupWhere =
    excludePickupId !== undefined
      ? and(
          eq(pickupMatches.status, "active"),
          isNotNull(pickupMatches.serverId),
          ne(pickupMatches.id, excludePickupId),
        )
      : and(
          eq(pickupMatches.status, "active"),
          isNotNull(pickupMatches.serverId),
        );

  const cupWhere =
    excludeCupMatchId !== undefined
      ? and(
          inArray(cupMatches.status, ["ready", "in_progress"]),
          isNotNull(cupMatches.serverId),
          ne(cupMatches.id, excludeCupMatchId),
        )
      : and(
          inArray(cupMatches.status, ["ready", "in_progress"]),
          isNotNull(cupMatches.serverId),
        );

  const dmWhere =
    excludeCeremonialDmCompetitionId !== undefined
      ? and(
          inArray(cupCeremonialDm.status, ["provisioned", "in_progress"]),
          isNotNull(cupCeremonialDm.serverId),
          ne(cupCeremonialDm.competitionId, excludeCeremonialDmCompetitionId),
        )
      : and(
          inArray(cupCeremonialDm.status, ["provisioned", "in_progress"]),
          isNotNull(cupCeremonialDm.serverId),
        );

  const [pickupRows, cupRows, dmRows] = await Promise.all([
    db
      .select({ serverId: pickupMatches.serverId })
      .from(pickupMatches)
      .where(pickupWhere),
    db
      .select({ serverId: cupMatches.serverId })
      .from(cupMatches)
      .where(cupWhere),
    db
      .select({ serverId: cupCeremonialDm.serverId })
      .from(cupCeremonialDm)
      .where(dmWhere),
  ]);

  const reserved = new Set<number>();
  for (const row of pickupRows) {
    if (typeof row.serverId === "number") {
      reserved.add(row.serverId);
    }
  }
  for (const row of cupRows) {
    if (typeof row.serverId === "number") {
      reserved.add(row.serverId);
    }
  }
  for (const row of dmRows) {
    if (typeof row.serverId === "number") {
      reserved.add(row.serverId);
    }
  }
  return [...reserved];
}

async function defaultClaimPickupServer(
  db: Database,
  params: { pickupId: number; region: string; serverId: number },
): Promise<ClaimPickupServerOutcome> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${`warfork_server_claim:${params.serverId}`}))`,
      );

      const cupReservation = await tx
        .select({ id: cupMatches.id })
        .from(cupMatches)
        .where(
          and(
            inArray(cupMatches.status, ["ready", "in_progress"]),
            eq(cupMatches.serverId, params.serverId),
          ),
        )
        .limit(1);
      if (cupReservation[0]) {
        return "server_taken";
      }

      const dmReservation = await tx
        .select({ competitionId: cupCeremonialDm.competitionId })
        .from(cupCeremonialDm)
        .where(
          and(
            inArray(cupCeremonialDm.status, ["provisioned", "in_progress"]),
            eq(cupCeremonialDm.serverId, params.serverId),
          ),
        )
        .limit(1);
      if (dmReservation[0]) {
        return "server_taken";
      }

      const updated = await tx
        .update(pickupMatches)
        .set({
          serverId: params.serverId,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(pickupMatches.id, params.pickupId),
            eq(pickupMatches.status, "active"),
            eq(pickupMatches.region, params.region),
            isNull(pickupMatches.serverId),
          ),
        )
        .returning({ id: pickupMatches.id });

      if (updated.length > 0) {
        return "claimed";
      }

      const current = await tx
        .select({
          status: pickupMatches.status,
          serverId: pickupMatches.serverId,
        })
        .from(pickupMatches)
        .where(eq(pickupMatches.id, params.pickupId))
        .limit(1);

      if (!current[0] || current[0].status !== "active") {
        return "not_active";
      }
      return "already_assigned";
    });
  } catch (err: unknown) {
    if (isPgUniqueViolation(err)) {
      return "server_taken";
    }
    throw err;
  }
}

async function defaultClaimCupMatchServer(
  db: Database,
  params: { competitionId: number; cupMatchId: number; serverId: number },
): Promise<ClaimPickupServerOutcome> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${`warfork_server_claim:${params.serverId}`}))`,
      );

      const pickupReservation = await tx
        .select({ id: pickupMatches.id })
        .from(pickupMatches)
        .where(
          and(
            eq(pickupMatches.status, "active"),
            eq(pickupMatches.serverId, params.serverId),
          ),
        )
        .limit(1);
      if (pickupReservation[0]) {
        return "server_taken";
      }

      const dmReservation = await tx
        .select({ competitionId: cupCeremonialDm.competitionId })
        .from(cupCeremonialDm)
        .where(
          and(
            inArray(cupCeremonialDm.status, ["provisioned", "in_progress"]),
            eq(cupCeremonialDm.serverId, params.serverId),
          ),
        )
        .limit(1);
      if (dmReservation[0]) {
        return "server_taken";
      }

      const now = new Date();
      const updated = await tx
        .update(cupMatches)
        .set({
          serverId: params.serverId,
          serverProvisionedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(cupMatches.id, params.cupMatchId),
            eq(cupMatches.competitionId, params.competitionId),
            inArray(cupMatches.status, ["ready", "in_progress"]),
            isNull(cupMatches.serverId),
          ),
        )
        .returning({ id: cupMatches.id });

      if (updated.length > 0) {
        return "claimed";
      }

      const current = await tx
        .select({
          competitionId: cupMatches.competitionId,
          status: cupMatches.status,
          serverId: cupMatches.serverId,
        })
        .from(cupMatches)
        .where(eq(cupMatches.id, params.cupMatchId))
        .limit(1);

      if (
        !current[0] ||
        current[0].competitionId !== params.competitionId ||
        (current[0].status !== "ready" && current[0].status !== "in_progress")
      ) {
        return "not_active";
      }
      return "already_assigned";
    });
  } catch (err: unknown) {
    if (isPgUniqueViolation(err)) {
      return "server_taken";
    }
    throw err;
  }
}

async function defaultClaimCeremonialDmServer(
  db: Database,
  params: { competitionId: number; serverId: number },
): Promise<ClaimPickupServerOutcome> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${`warfork_server_claim:${params.serverId}`}))`,
      );

      const pickupReservation = await tx
        .select({ id: pickupMatches.id })
        .from(pickupMatches)
        .where(
          and(
            eq(pickupMatches.status, "active"),
            eq(pickupMatches.serverId, params.serverId),
          ),
        )
        .limit(1);
      if (pickupReservation[0]) {
        return "server_taken";
      }

      const cupReservation = await tx
        .select({ id: cupMatches.id })
        .from(cupMatches)
        .where(
          and(
            inArray(cupMatches.status, ["ready", "in_progress"]),
            eq(cupMatches.serverId, params.serverId),
          ),
        )
        .limit(1);
      if (cupReservation[0]) {
        return "server_taken";
      }

      const now = new Date();
      const updated = await tx
        .update(cupCeremonialDm)
        .set({
          serverId: params.serverId,
          status: "provisioned",
          serverProvisionedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(cupCeremonialDm.competitionId, params.competitionId),
            inArray(cupCeremonialDm.status, ["pending", "provisioned"]),
            isNull(cupCeremonialDm.serverId),
          ),
        )
        .returning({ competitionId: cupCeremonialDm.competitionId });

      if (updated.length > 0) {
        return "claimed";
      }

      const current = await tx
        .select({
          status: cupCeremonialDm.status,
          serverId: cupCeremonialDm.serverId,
        })
        .from(cupCeremonialDm)
        .where(eq(cupCeremonialDm.competitionId, params.competitionId))
        .limit(1);

      if (
        !current[0] ||
        (current[0].status !== "pending" &&
          current[0].status !== "provisioned")
      ) {
        return "not_active";
      }
      return "already_assigned";
    });
  } catch (err: unknown) {
    if (isPgUniqueViolation(err)) {
      return "server_taken";
    }
    throw err;
  }
}

async function defaultVerifyPickupServerOwnership(
  db: Database,
  params: {
    pickupId: number;
    serverId: number;
    serverRegion: string;
    mapSlug: string;
  },
): Promise<boolean> {
  const rows = await db
    .select({
      id: pickupMatches.id,
      status: pickupMatches.status,
      serverId: pickupMatches.serverId,
      region: pickupMatches.region,
      pickedMapSlug: pickupMatches.pickedMapSlug,
    })
    .from(pickupMatches)
    .where(
      and(
        eq(pickupMatches.id, params.pickupId),
        eq(pickupMatches.status, "active"),
        eq(pickupMatches.serverId, params.serverId),
        eq(pickupMatches.region, params.serverRegion),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (!row) {
    return false;
  }
  if (row.pickedMapSlug && row.pickedMapSlug !== params.mapSlug) {
    return false;
  }
  return true;
}

/**
 * Selects an idle regional server via fresh parallel UDP `getstatus` probes,
 * claims it atomically (in-memory lease + DB `pickup_matches.server_id` when
 * DB is connected), and runs RCON `map <slug>` + `say` announcement.
 */
export async function provisionPickupServer(
  input: BotInternalProvision,
  deps: BotInternalDeps,
): Promise<BotEndpointResult> {
  const logger = deps.logger ?? defaultLogger;

  const loadMaps =
    deps.loadActiveDuelMapSlugsFn ??
    (() => {
      if (!deps.db) {
        throw new Error("Database connection is required for map validation.");
      }
      return defaultLoadActiveDuelMapSlugs(deps.db);
    });

  const activeDuelMaps = await loadMaps();
  if (!activeDuelMaps.has(input.mapSlug)) {
    return {
      status: 400,
      body: {
        error: `Map "${input.mapSlug}" is not an active Duel map.`,
      },
    };
  }

  const loadServers =
    deps.loadRegionalServersFn ??
    ((region: string) => {
      if (!deps.db) {
        throw new Error("Database connection is required for server lookup.");
      }
      return defaultLoadRegionalServers(deps.db, region);
    });

  const loadReservedIds =
    deps.loadActiveReservedServerIdsFn ??
    (deps.db
      ? (excludeId: number) =>
          defaultLoadActiveReservedServerIds(deps.db!, excludeId)
      : async () => []);

  const claimFn =
    deps.claimPickupServerFn ??
    (deps.db
      ? (p: { pickupId: number; region: string; serverId: number }) =>
          defaultClaimPickupServer(deps.db!, p)
      : null);

  const ownerKey = `pickup:${input.pickupId}`;
  const selection = await withRegionProvisionLock(input.region, async () => {
    const dbReserved = await loadReservedIds(input.pickupId);
    const leasedIds = getActiveLeasedServerIds(ownerKey);
    const reservedSet = new Set<number>([
      ...input.reservedServerIds,
      ...dbReserved,
      ...leasedIds,
    ]);

    const regionalServers = await loadServers(input.region);
    const candidates = regionalServers.filter((srv) => !reservedSet.has(srv.id));

    if (candidates.length === 0) {
      return {
        kind: "none" as const,
        warning: `No unreserved active servers available in region "${input.region}".`,
      };
    }

    const probeFn = deps.queryServerStatusFn ?? queryServerStatus;
    const probes = await Promise.all(
      candidates.map(async (server) => ({
        server,
        probe: await probeFn(
          server.host,
          server.udpPort,
          BOT_UDP_PROBE_TIMEOUT_MS,
        ),
      })),
    );

    interface RankedCandidate {
      server: BotCandidateServer;
      totalPlayers: number;
      activePlayers: number;
      latencyMs: number;
    }

    const emptyServers: RankedCandidate[] = [];
    const spectatorOnlyServers: RankedCandidate[] = [];

    for (const { server, probe } of probes) {
      if (!probe.isOnline) {
        continue;
      }
      const totalPlayers = probe.status.players.length;
      const activePlayers = probe.status.players.filter(
        (p) => !isSpectatorPlayer(p),
      ).length;

      if (totalPlayers === 0) {
        emptyServers.push({
          server,
          totalPlayers,
          activePlayers,
          latencyMs: probe.latencyMs,
        });
      } else if (activePlayers === 0) {
        spectatorOnlyServers.push({
          server,
          totalPlayers,
          activePlayers,
          latencyMs: probe.latencyMs,
        });
      }
    }

    emptyServers.sort(
      (a, b) => a.latencyMs - b.latencyMs || a.server.id - b.server.id,
    );
    spectatorOnlyServers.sort(
      (a, b) =>
        a.totalPlayers - b.totalPlayers ||
        a.latencyMs - b.latencyMs ||
        a.server.id - b.server.id,
    );

    const ordered = [...emptyServers, ...spectatorOnlyServers];
    for (const candidate of ordered) {
      if (!tryAcquireServerLease(candidate.server.id, ownerKey)) {
        continue;
      }
      if (claimFn) {
        const claimOutcome = await claimFn({
          pickupId: input.pickupId,
          region: input.region,
          serverId: candidate.server.id,
        });
        if (claimOutcome === "server_taken") {
          releaseServerLease(candidate.server.id, ownerKey);
          continue;
        }
        if (claimOutcome === "not_active" || claimOutcome === "already_assigned") {
          releaseServerLease(candidate.server.id, ownerKey);
          return {
            kind: "aborted" as const,
            warning:
              "Pickup is no longer active or already has a server assigned.",
          };
        }
      }
      return {
        kind: "chosen" as const,
        server: candidate.server,
      };
    }

    return {
      kind: "none" as const,
      warning: `All unreserved servers in region "${input.region}" are busy or offline.`,
    };
  });

  if (selection.kind !== "chosen") {
    return {
      status: 200,
      body: {
        ok: false,
        server: null,
        mapSwitched: false,
        warning: selection.warning,
      },
    };
  }

  const chosenServer = selection.server;
  const serverInfo = toProvisionedServerInfo(chosenServer);
  const rconFn = deps.executeServerRconFn ?? executeServerRcon;

  try {
    const mapRes = await rconFn(
      chosenServer,
      { command: "map", mapSlug: input.mapSlug },
      {
        rconEncKey: deps.rconEncKey,
        allowPublicRcon: deps.allowPublicRcon ?? false,
        registeredMapSlugs: activeDuelMaps,
        timeoutMs: BOT_RCON_TIMEOUT_MS,
      },
    );

    if (!mapRes.ok) {
      logger.warn("bot_internal_rcon_map_failed", {
        pickupId: input.pickupId,
        serverId: chosenServer.id,
        serverSlug: chosenServer.slug,
        mapSlug: input.mapSlug,
        error: mapRes.error,
      });
      return {
        status: 200,
        body: {
          ok: false,
          server: serverInfo,
          mapSwitched: false,
          warning: GENERIC_RCON_MAP_WARNING,
        },
      };
    }

    const sayMessage = buildProvisionAnnouncement(
      input.pickupId,
      input.playerNames,
      input.mapSlug,
    );
    const sayRes = await rconFn(
      chosenServer,
      { command: "say", message: sayMessage },
      {
        rconEncKey: deps.rconEncKey,
        allowPublicRcon: deps.allowPublicRcon ?? false,
        timeoutMs: BOT_RCON_TIMEOUT_MS,
      },
    );

    if (!sayRes.ok) {
      logger.warn("bot_internal_rcon_say_failed", {
        pickupId: input.pickupId,
        serverId: chosenServer.id,
        serverSlug: chosenServer.slug,
        error: sayRes.error,
      });
    }

    return {
      status: 200,
      body: {
        ok: true,
        server: serverInfo,
        mapSwitched: true,
        ...(sayRes.ok ? {} : { warning: GENERIC_RCON_SAY_WARNING }),
      },
    };
  } finally {
    // Keep lease briefly if no DB is backing reservations; if DB claimed server_id,
    // DB now holds the reservation and lease can be released cleanly.
    if (deps.db) {
      releaseServerLease(chosenServer.id, ownerKey);
    }
  }
}

/**
 * Switches the map on an already-assigned pickup server via RCON `map <slug>` + `say`.
 * Verifies that `pickupId` is active and actually owns `serverId` before sending RCON.
 */
export async function rerollPickupServer(
  input: BotInternalReroll,
  deps: BotInternalDeps,
): Promise<BotEndpointResult> {
  const logger = deps.logger ?? defaultLogger;

  const loadMaps =
    deps.loadActiveDuelMapSlugsFn ??
    (() => {
      if (!deps.db) {
        throw new Error("Database connection is required for map validation.");
      }
      return defaultLoadActiveDuelMapSlugs(deps.db);
    });

  const activeDuelMaps = await loadMaps();
  if (!activeDuelMaps.has(input.mapSlug)) {
    return {
      status: 400,
      body: {
        error: `Map "${input.mapSlug}" is not an active Duel map.`,
      },
    };
  }

  const loadServer =
    deps.loadServerByIdFn ??
    ((serverId: number) => {
      if (!deps.db) {
        throw new Error("Database connection is required for server lookup.");
      }
      return defaultLoadServerById(deps.db, serverId);
    });

  const server = await loadServer(input.serverId);
  if (!server) {
    return {
      status: 404,
      body: {
        error: `Active server id=${input.serverId} not found.`,
      },
    };
  }

  // Verify pickup ownership before executing any RCON command (fails closed)
  const verifyOwnership =
    deps.verifyPickupServerOwnershipFn ??
    (deps.db
      ? (p: {
          pickupId: number;
          serverId: number;
          serverRegion: string;
          mapSlug: string;
        }) => defaultVerifyPickupServerOwnership(deps.db!, p)
      : async () => false);

  const ownsServer = await verifyOwnership({
    pickupId: input.pickupId,
    serverId: server.id,
    serverRegion: server.region,
    mapSlug: input.mapSlug,
  });

  if (!ownsServer) {
    logger.warn("bot_internal_reroll_ownership_denied", {
      pickupId: input.pickupId,
      serverId: server.id,
      serverSlug: server.slug,
      mapSlug: input.mapSlug,
    });
    return {
      status: 409,
      body: {
        error: "Server is not assigned to this active pickup.",
      },
    };
  }

  const serverInfo = toProvisionedServerInfo(server);
  const rconFn = deps.executeServerRconFn ?? executeServerRcon;

  const mapRes = await rconFn(
    server,
    { command: "map", mapSlug: input.mapSlug },
    {
      rconEncKey: deps.rconEncKey,
      allowPublicRcon: deps.allowPublicRcon ?? false,
      registeredMapSlugs: activeDuelMaps,
      timeoutMs: BOT_RCON_TIMEOUT_MS,
    },
  );

  if (!mapRes.ok) {
    logger.warn("bot_internal_rcon_reroll_map_failed", {
      pickupId: input.pickupId,
      serverId: server.id,
      serverSlug: server.slug,
      mapSlug: input.mapSlug,
      error: mapRes.error,
    });
    return {
      status: 200,
      body: {
        ok: false,
        server: serverInfo,
        mapSwitched: false,
        warning: GENERIC_RCON_MAP_WARNING,
      },
    };
  }

  const sayMessage = buildRerollAnnouncement(
    input.pickupId,
    input.playerNames,
    input.mapSlug,
  );
  const sayRes = await rconFn(
    server,
    { command: "say", message: sayMessage },
    {
      rconEncKey: deps.rconEncKey,
      allowPublicRcon: deps.allowPublicRcon ?? false,
      timeoutMs: BOT_RCON_TIMEOUT_MS,
    },
  );

  if (!sayRes.ok) {
    logger.warn("bot_internal_rcon_reroll_say_failed", {
      pickupId: input.pickupId,
      serverId: server.id,
      serverSlug: server.slug,
      error: sayRes.error,
    });
  }

  return {
    status: 200,
    body: {
      ok: true,
      server: serverInfo,
      mapSwitched: true,
      ...(sayRes.ok ? {} : { warning: GENERIC_RCON_SAY_WARNING }),
    },
  };
}

/**
 * Selects an idle server across `input.regions` via parallel fresh UDP
 * `getstatus` probes (excluding active pickup AND cup reservations plus shared
 * in-process leases), atomically claims `cup_matches.server_id`, and runs
 * hardened RCON: `competition_mappool`, `map`, and `say` announcement.
 */
export async function provisionCupMatchServer(
  input: Omit<BotInternalCompetitionProvision, "initialMapSlug"> & {
    initialMapSlug?: string | null;
  },
  deps: BotInternalDeps,
): Promise<BotEndpointResult> {
  const logger = deps.logger ?? defaultLogger;

  const loadMaps =
    deps.loadActiveDuelMapSlugsFn ??
    (() => {
      if (!deps.db) {
        throw new Error("Database connection is required for map validation.");
      }
      return defaultLoadActiveDuelMapSlugs(deps.db);
    });

  const activeDuelMaps = await loadMaps();
  const validPoolMaps = input.mappoolSlugs.filter((slug) =>
    activeDuelMaps.has(slug),
  );
  if (validPoolMaps.length === 0) {
    return {
      status: 400,
      body: {
        error: "No active Duel maps found in competition mappool.",
      },
    };
  }

  let chosenMap: string;
  if (input.initialMapSlug) {
    const normalizedInitial = normalizeMapSlug(input.initialMapSlug);
    if (!activeDuelMaps.has(normalizedInitial)) {
      return {
        status: 400,
        body: {
          error: `Initial map "${input.initialMapSlug}" is not an active Duel map.`,
        },
      };
    }
    chosenMap = normalizedInitial;
  } else {
    const randomVal = (deps.randomFn ?? Math.random)();
    const clampedIdx = Math.min(
      validPoolMaps.length - 1,
      Math.max(0, Math.floor(randomVal * validPoolMaps.length)),
    );
    chosenMap = validPoolMaps[clampedIdx] ?? validPoolMaps[0]!;
  }

  const loadServers =
    deps.loadRegionalServersFn ??
    ((region: string) => {
      if (!deps.db) {
        throw new Error("Database connection is required for server lookup.");
      }
      return defaultLoadRegionalServers(deps.db, region);
    });

  const loadReservedIds =
    deps.loadActiveCupReservedServerIdsFn ??
    (deps.loadActiveReservedServerIdsFn
      ? () => deps.loadActiveReservedServerIdsFn!(0)
      : deps.db
        ? (excludeCupMatchId: number) =>
            defaultLoadActiveReservedServerIds(deps.db!, { excludeCupMatchId })
        : async () => []);

  const claimFn =
    deps.claimCupMatchServerFn ??
    (deps.db
      ? (p: { competitionId: number; cupMatchId: number; serverId: number }) =>
          defaultClaimCupMatchServer(deps.db!, p)
      : null);

  const ownerKey = `cup:${input.cupMatchId}`;
  const selection = await withRegionsProvisionLock(input.regions, async () => {
    const dbReserved = await loadReservedIds(input.cupMatchId);
    const leasedIds = getActiveLeasedServerIds(ownerKey);
    const reservedSet = new Set<number>([
      ...input.reservedServerIds,
      ...dbReserved,
      ...leasedIds,
    ]);

    const seenServerIds = new Set<number>();
    const candidates: BotCandidateServer[] = [];
    for (const region of input.regions) {
      const regionServers = await loadServers(region);
      for (const srv of regionServers) {
        if (!reservedSet.has(srv.id) && !seenServerIds.has(srv.id)) {
          seenServerIds.add(srv.id);
          candidates.push(srv);
        }
      }
    }

    if (candidates.length === 0) {
      return {
        kind: "none" as const,
        warning: `No unreserved active servers available in regions "${input.regions.join(", ")}".`,
      };
    }

    const probeFn = deps.queryServerStatusFn ?? queryServerStatus;
    const probes = await Promise.all(
      candidates.map(async (server) => ({
        server,
        probe: await probeFn(
          server.host,
          server.udpPort,
          BOT_UDP_PROBE_TIMEOUT_MS,
        ),
      })),
    );

    interface RankedCandidate {
      server: BotCandidateServer;
      totalPlayers: number;
      activePlayers: number;
      latencyMs: number;
    }

    const emptyServers: RankedCandidate[] = [];
    const spectatorOnlyServers: RankedCandidate[] = [];

    for (const { server, probe } of probes) {
      if (!probe.isOnline) {
        continue;
      }
      const totalPlayers = probe.status.players.length;
      const activePlayers = probe.status.players.filter(
        (p) => !isSpectatorPlayer(p),
      ).length;

      if (totalPlayers === 0) {
        emptyServers.push({
          server,
          totalPlayers,
          activePlayers,
          latencyMs: probe.latencyMs,
        });
      } else if (activePlayers === 0) {
        spectatorOnlyServers.push({
          server,
          totalPlayers,
          activePlayers,
          latencyMs: probe.latencyMs,
        });
      }
    }

    emptyServers.sort(
      (a, b) => a.latencyMs - b.latencyMs || a.server.id - b.server.id,
    );
    spectatorOnlyServers.sort(
      (a, b) =>
        a.totalPlayers - b.totalPlayers ||
        a.latencyMs - b.latencyMs ||
        a.server.id - b.server.id,
    );

    const ordered = [...emptyServers, ...spectatorOnlyServers];
    for (const candidate of ordered) {
      if (!tryAcquireServerLease(candidate.server.id, ownerKey)) {
        continue;
      }
      if (claimFn) {
        const claimOutcome = await claimFn({
          competitionId: input.competitionId,
          cupMatchId: input.cupMatchId,
          serverId: candidate.server.id,
        });
        if (claimOutcome === "server_taken") {
          releaseServerLease(candidate.server.id, ownerKey);
          continue;
        }
        if (claimOutcome === "not_active" || claimOutcome === "already_assigned") {
          releaseServerLease(candidate.server.id, ownerKey);
          return {
            kind: "aborted" as const,
            warning:
              "Cup match is no longer active or already has a server assigned.",
          };
        }
      }
      return {
        kind: "chosen" as const,
        server: candidate.server,
      };
    }

    return {
      kind: "none" as const,
      warning: `All unreserved servers in regions "${input.regions.join(", ")}" are busy or offline.`,
    };
  });

  if (selection.kind !== "chosen") {
    return {
      status: 200,
      body: {
        ok: false,
        server: null,
        mapSwitched: false,
        poolSwitched: false,
        mapSlug: null,
        warning: selection.warning,
      },
    };
  }

  const chosenServer = selection.server;
  const serverInfo = toProvisionedServerInfo(chosenServer);
  const rconFn = deps.executeServerRconFn ?? executeServerRcon;

  try {
    const poolRes = await rconFn(
      chosenServer,
      { command: "competition_mappool", poolSlug: input.poolSlug },
      {
        rconEncKey: deps.rconEncKey,
        allowPublicRcon: deps.allowPublicRcon ?? false,
        timeoutMs: BOT_RCON_TIMEOUT_MS,
      },
    );

    if (!poolRes.ok) {
      logger.warn("bot_internal_cup_rcon_mappool_failed", {
        competitionId: input.competitionId,
        cupMatchId: input.cupMatchId,
        serverId: chosenServer.id,
        serverSlug: chosenServer.slug,
        poolSlug: input.poolSlug,
        error: poolRes.error,
      });
    }

    const mapRes = await rconFn(
      chosenServer,
      { command: "map", mapSlug: chosenMap },
      {
        rconEncKey: deps.rconEncKey,
        allowPublicRcon: deps.allowPublicRcon ?? false,
        registeredMapSlugs: activeDuelMaps,
        timeoutMs: BOT_RCON_TIMEOUT_MS,
      },
    );

    if (!mapRes.ok) {
      logger.warn("bot_internal_cup_rcon_map_failed", {
        competitionId: input.competitionId,
        cupMatchId: input.cupMatchId,
        serverId: chosenServer.id,
        serverSlug: chosenServer.slug,
        mapSlug: chosenMap,
        error: mapRes.error,
      });
      return {
        status: 200,
        body: {
          ok: false,
          server: serverInfo,
          mapSwitched: false,
          poolSwitched: poolRes.ok,
          mapSlug: chosenMap,
          warning: GENERIC_CUP_RCON_MAP_WARNING,
        },
      };
    }

    const assignRefreshRes = await rconFn(
      chosenServer,
      { command: "competition_assign_refresh", cupMatchId: input.cupMatchId },
      {
        rconEncKey: deps.rconEncKey,
        allowPublicRcon: deps.allowPublicRcon ?? false,
        timeoutMs: BOT_RCON_NONCRITICAL_TIMEOUT_MS,
      },
    );

    if (!assignRefreshRes.ok) {
      logger.warn("bot_internal_cup_rcon_assign_refresh_failed", {
        competitionId: input.competitionId,
        cupMatchId: input.cupMatchId,
        serverId: chosenServer.id,
        serverSlug: chosenServer.slug,
        error: assignRefreshRes.error,
      });
    }

    const sayMessage = buildCupProvisionAnnouncement(
      input.cupMatchId,
      input.poolSlug,
      input.playerNames,
      chosenMap,
    );
    const sayRes = await rconFn(
      chosenServer,
      { command: "say", message: sayMessage },
      {
        rconEncKey: deps.rconEncKey,
        allowPublicRcon: deps.allowPublicRcon ?? false,
        timeoutMs: BOT_RCON_NONCRITICAL_TIMEOUT_MS,
      },
    );

    if (!sayRes.ok) {
      logger.warn("bot_internal_cup_rcon_say_failed", {
        competitionId: input.competitionId,
        cupMatchId: input.cupMatchId,
        serverId: chosenServer.id,
        serverSlug: chosenServer.slug,
        error: sayRes.error,
      });
    }

    const warnings: string[] = [];
    if (!poolRes.ok) {
      warnings.push(GENERIC_CUP_RCON_MAPPOOL_WARNING);
    }
    if (!assignRefreshRes.ok) {
      warnings.push(GENERIC_CUP_RCON_ASSIGN_WARNING);
    }
    if (!sayRes.ok) {
      warnings.push(GENERIC_CUP_RCON_SAY_WARNING);
    }

    return {
      status: 200,
      body: {
        ok: true,
        server: serverInfo,
        mapSwitched: true,
        poolSwitched: poolRes.ok,
        mapSlug: chosenMap,
        ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
      },
    };
  } finally {
    if (deps.db) {
      releaseServerLease(chosenServer.id, ownerKey);
    }
  }
}

/**
 * Selects an idle server across `input.regions` via parallel fresh UDP
 * `getstatus` probes (excluding active pickup, cup match, and ceremonial DM
 * reservations plus shared in-process leases), atomically claims
 * `cup_ceremonial_dm.server_id`, and executes sequential allowlisted RCON
 * packets (`competition_dm_timelimit`, `competition_dm_return`,
 * `competition_dm_gametype`, `map`, and `say`) — never chaining with `;`.
 */
export async function provisionCeremonialDmServer(
  input: BotInternalCeremonialDmProvision,
  deps: BotInternalDeps,
): Promise<BotEndpointResult> {
  const logger = deps.logger ?? defaultLogger;

  const loadMaps =
    deps.loadActiveDmMapSlugsFn ??
    (deps.db
      ? () => defaultLoadActiveDmMapSlugs(deps.db!)
      : deps.loadActiveDuelMapSlugsFn ??
        (() => {
          throw new Error(
            "Database connection is required for DM map validation.",
          );
        }));

  const loadServers =
    deps.loadRegionalServersFn ??
    ((region: string) => {
      if (!deps.db) {
        throw new Error("Database connection is required for server lookup.");
      }
      return defaultLoadRegionalServers(deps.db, region);
    });

  const activeMaps = await loadMaps();
  const normalizedMap = normalizeMapSlug(input.mapSlug);

  // Load regional servers up front so we can validate against both active DB maps
  // and maps actually installed on active servers in the cup's selected regions.
  const allRegionalServersById = new Map<number, BotCandidateServer>();
  for (const region of input.regions) {
    const regionServers = await loadServers(region);
    for (const srv of regionServers) {
      if (!allRegionalServersById.has(srv.id)) {
        allRegionalServersById.set(srv.id, srv);
      }
    }
  }
  const allRegionalServers = [...allRegionalServersById.values()];
  const installedOnRegionalServers = new Set<string>();
  for (const srv of allRegionalServers) {
    for (const m of srv.installedMaps ?? []) {
      const slug = normalizeMapSlug(m);
      if (slug) installedOnRegionalServers.add(slug);
    }
  }

  const allowedDmMaps = new Set<string>([
    ...activeMaps,
    ...CUP_STOCK_WFDM_MAP_SLUG_SET,
    ...installedOnRegionalServers,
  ]);
  if (!allowedDmMaps.has(normalizedMap)) {
    return {
      status: 400,
      body: {
        error: `Map "${input.mapSlug}" is not a stock wfdm map, registered active map, or installed on any active server in the selected regions.`,
      },
    };
  }

  const serverHasDmMap = (srv: BotCandidateServer): boolean => {
    if (isStockWfdmMap(normalizedMap)) {
      return true;
    }
    const installed = (srv.installedMaps ?? [])
      .map((m) => normalizeMapSlug(m))
      .filter(Boolean);
    if (installed.length > 0) {
      return installed.includes(normalizedMap);
    }
    // Pre-sync fallback: if a server hasn't synced installedMaps yet, only allow
    // it when the map is in the active DB maps table.
    return activeMaps.has(normalizedMap);
  };

  const loadReservedIds =
    deps.loadActiveDmReservedServerIdsFn ??
    (deps.loadActiveReservedServerIdsFn
      ? () => deps.loadActiveReservedServerIdsFn!(0)
      : deps.db
        ? (excludeCompetitionId: number) =>
            defaultLoadActiveReservedServerIds(deps.db!, {
              excludeCeremonialDmCompetitionId: excludeCompetitionId,
            })
        : async () => []);

  const claimFn =
    deps.claimCeremonialDmServerFn ??
    (deps.db
      ? (p: { competitionId: number; serverId: number }) =>
          defaultClaimCeremonialDmServer(deps.db!, p)
      : null);

  const ownerKey = `cup_dm:${input.competitionId}`;
  const selection = await withRegionsProvisionLock(input.regions, async () => {
    const dbReserved = await loadReservedIds(input.competitionId);
    const leasedIds = getActiveLeasedServerIds(ownerKey);
    const reservedSet = new Set<number>([
      ...input.reservedServerIds,
      ...dbReserved,
      ...leasedIds,
    ]);

    const unreservedCandidates = allRegionalServers.filter(
      (srv) => !reservedSet.has(srv.id),
    );
    const candidates = unreservedCandidates.filter(serverHasDmMap);

    if (candidates.length === 0) {
      const warning =
        unreservedCandidates.length > 0
          ? `No available servers in regions "${input.regions.join(", ")}" have map "${normalizedMap}" installed.`
          : `No unreserved active servers available in regions "${input.regions.join(", ")}".`;
      return {
        kind: "none" as const,
        warning,
      };
    }

    const probeFn = deps.queryServerStatusFn ?? queryServerStatus;
    const probes = await Promise.all(
      candidates.map(async (server) => ({
        server,
        probe: await probeFn(
          server.host,
          server.udpPort,
          BOT_UDP_PROBE_TIMEOUT_MS,
        ),
      })),
    );

    interface RankedCandidate {
      server: BotCandidateServer;
      totalPlayers: number;
      activePlayers: number;
      latencyMs: number;
    }

    const emptyServers: RankedCandidate[] = [];
    const spectatorOnlyServers: RankedCandidate[] = [];

    for (const { server, probe } of probes) {
      if (!probe.isOnline) {
        continue;
      }
      const totalPlayers = probe.status.players.length;
      const activePlayers = probe.status.players.filter(
        (p) => !isSpectatorPlayer(p),
      ).length;

      if (totalPlayers === 0) {
        emptyServers.push({
          server,
          totalPlayers,
          activePlayers,
          latencyMs: probe.latencyMs,
        });
      } else if (activePlayers === 0) {
        spectatorOnlyServers.push({
          server,
          totalPlayers,
          activePlayers,
          latencyMs: probe.latencyMs,
        });
      }
    }

    emptyServers.sort(
      (a, b) => a.latencyMs - b.latencyMs || a.server.id - b.server.id,
    );
    spectatorOnlyServers.sort(
      (a, b) =>
        a.totalPlayers - b.totalPlayers ||
        a.latencyMs - b.latencyMs ||
        a.server.id - b.server.id,
    );

    const ordered = [...emptyServers, ...spectatorOnlyServers];
    for (const candidate of ordered) {
      if (!tryAcquireServerLease(candidate.server.id, ownerKey)) {
        continue;
      }
      if (claimFn) {
        const claimOutcome = await claimFn({
          competitionId: input.competitionId,
          serverId: candidate.server.id,
        });
        if (claimOutcome === "server_taken") {
          releaseServerLease(candidate.server.id, ownerKey);
          continue;
        }
        if (
          claimOutcome === "not_active" ||
          claimOutcome === "already_assigned"
        ) {
          releaseServerLease(candidate.server.id, ownerKey);
          return {
            kind: "aborted" as const,
            warning:
              "Ceremonial DM is no longer active or already has a server assigned.",
          };
        }
      }
      return {
        kind: "chosen" as const,
        server: candidate.server,
      };
    }

    return {
      kind: "none" as const,
      warning: `All unreserved servers in regions "${input.regions.join(", ")}" are busy or offline.`,
    };
  });

  if (selection.kind !== "chosen") {
    return {
      status: 200,
      body: {
        ok: false,
        server: null,
        mapSwitched: false,
        mapSlug: null,
        warning: selection.warning,
      },
    };
  }

  const chosenServer = selection.server;
  const serverInfo = toProvisionedServerInfo(chosenServer);
  const rconFn = deps.executeServerRconFn ?? executeServerRcon;

  try {
    const rconOpts = {
      rconEncKey: deps.rconEncKey,
      allowPublicRcon: deps.allowPublicRcon ?? false,
      timeoutMs: BOT_RCON_TIMEOUT_MS,
    };

    const dmSteps = [
      {
        step: "timelimit",
        input: {
          command: "competition_dm_timelimit" as const,
          timeLimitMin: input.timeLimitMin,
        },
        opts: rconOpts,
      },
      {
        step: "return",
        input: {
          command: "competition_dm_return" as const,
          gametype: "duel_ranked" as const,
        },
        opts: rconOpts,
      },
      {
        step: "gametype",
        input: {
          command: "competition_dm_gametype" as const,
          gametype: "dm_ranked" as const,
        },
        opts: rconOpts,
      },
      {
        step: "map",
        input: {
          command: "map" as const,
          mapSlug: normalizedMap,
        },
        opts: {
          ...rconOpts,
          registeredMapSlugs: allowedDmMaps,
        },
      },
    ];

    for (const step of dmSteps) {
      const stepRes = await rconFn(chosenServer, step.input, step.opts);
      if (!stepRes.ok) {
        logger.warn("bot_internal_dm_rcon_step_failed", {
          competitionId: input.competitionId,
          serverId: chosenServer.id,
          serverSlug: chosenServer.slug,
          step: step.step,
          mapSlug: normalizedMap,
          error: stepRes.error,
        });
        return {
          status: 200,
          body: {
            ok: false,
            server: serverInfo,
            mapSwitched: false,
            mapSlug: normalizedMap,
            warning: GENERIC_DM_RCON_START_WARNING,
          },
        };
      }
    }

    const sayMessage = buildCeremonialDmAnnouncement(
      input.competitionTitle,
      normalizedMap,
      input.timeLimitMin,
    );
    const sayRes = await rconFn(
      chosenServer,
      { command: "say", message: sayMessage },
      rconOpts,
    );

    if (!sayRes.ok) {
      logger.warn("bot_internal_dm_rcon_say_failed", {
        competitionId: input.competitionId,
        serverId: chosenServer.id,
        serverSlug: chosenServer.slug,
        error: sayRes.error,
      });
    }

    return {
      status: 200,
      body: {
        ok: true,
        server: serverInfo,
        mapSwitched: true,
        mapSlug: normalizedMap,
        ...(sayRes.ok ? {} : { warning: GENERIC_DM_RCON_SAY_WARNING }),
      },
    };
  } finally {
    if (deps.db) {
      releaseServerLease(chosenServer.id, ownerKey);
    }
  }
}

const MAX_COMMUNITY_SERVERS_TO_PROBE = 32;
const COMMUNITY_PROBE_CACHE_TTL_MS = 3_000;

const communityProbeCache = new Map<
  UnrankedPickupGametype,
  { expiresAtMs: number; result: BotCommunityProbeEndpointResult }
>();
const communityProbeInFlight = new Map<
  UnrankedPickupGametype,
  Promise<BotCommunityProbeEndpointResult>
>();

/** Test-only helper to clear community server probe cache and in-flight coalescing map. */
export function resetCommunityProbeCacheForTests(): void {
  communityProbeCache.clear();
  communityProbeInFlight.clear();
}

function stripControlChars(value: string, replaceWithSpace: boolean): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      if (replaceWithSpace) {
        out += " ";
      }
      continue;
    }
    out += value[i]!;
  }
  return out;
}

function sanitizeUdpMapName(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  const clean = stripControlChars(stripWarforkColors(raw), true)
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 48);
  return clean.length > 0 ? clean : null;
}

function sanitizeUdpHostname(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  const clean = stripControlChars(stripWarforkColors(raw), true)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 96);
  return clean.length > 0 ? clean : null;
}

function clampPlayerCount(n: number | null | undefined): number | null {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) {
    return null;
  }
  return Math.min(256, Math.trunc(n));
}

async function defaultLoadCommunityServers(
  db: Database,
  gametype: UnrankedPickupGametype,
): Promise<PickupCommunityServer[]> {
  return db
    .select()
    .from(pickupCommunityServers)
    .where(
      and(
        eq(pickupCommunityServers.gametype, gametype),
        eq(pickupCommunityServers.isActive, true),
      ),
    )
    .orderBy(
      asc(pickupCommunityServers.sortOrder),
      asc(pickupCommunityServers.id),
    );
}

async function executeCommunityServersProbe(
  payload: BotInternalCommunityProbe,
  deps: BotInternalDeps,
): Promise<BotCommunityProbeEndpointResult> {
  const logger = deps.logger ?? defaultLogger;
  const queryFn = deps.queryServerStatusFn ?? queryServerStatus;

  const loadServers =
    deps.loadCommunityServersFn ??
    (deps.db
      ? (gametype: UnrankedPickupGametype) =>
          defaultLoadCommunityServers(deps.db!, gametype)
      : null);

  if (!loadServers) {
    throw new Error(
      "Database connection or loadCommunityServersFn is required for probeCommunityServers.",
    );
  }

  const rows = (await loadServers(payload.gametype)).slice(
    0,
    MAX_COMMUNITY_SERVERS_TO_PROBE,
  );

  const probed = await Promise.all(
    rows.map(async (row): Promise<ProbedCommunityServerInfo> => {
      const host = row.host.trim();
      const base: ProbedCommunityServerInfo = {
        id: row.id,
        gametype: payload.gametype,
        host,
        udpPort: row.udpPort,
        connectAddress: `${host}:${row.udpPort}`,
        locationLabel: row.locationLabel,
        password: row.password ?? null,
        isOnline: false,
        hostname: null,
        mapName: null,
        clients: null,
        maxPlayers: null,
        activePlayers: null,
        latencyMs: null,
      };

      if (
        !net.isIPv4(host) ||
        !isPublicIpv4Address(host) ||
        isPrivateRconHost(host)
      ) {
        logger.warn("bot_internal_community_probe_invalid_host", {
          serverId: row.id,
          gametype: payload.gametype,
          host,
        });
        return base;
      }

      let result: UdpServerQueryResult;
      try {
        result = await queryFn(host, row.udpPort, BOT_UDP_PROBE_TIMEOUT_MS);
      } catch (err: unknown) {
        logger.warn("bot_internal_community_probe_error", {
          serverId: row.id,
          gametype: payload.gametype,
          error: serializeError(err),
        });
        return base;
      }

      if (!result.isOnline) {
        return base;
      }

      const activePlayers = clampPlayerCount(
        result.status.players.filter((p) => !isSpectatorPlayer(p)).length,
      );

      return {
        ...base,
        isOnline: true,
        hostname: sanitizeUdpHostname(
          result.status.hostnameClean ?? result.status.hostnameRaw,
        ),
        mapName: sanitizeUdpMapName(result.status.mapName),
        clients: clampPlayerCount(result.status.clients),
        maxPlayers: clampPlayerCount(result.status.maxPlayers),
        activePlayers,
        latencyMs:
          typeof result.latencyMs === "number" &&
          Number.isFinite(result.latencyMs) &&
          result.latencyMs >= 0
            ? Math.trunc(result.latencyMs)
            : null,
      };
    }),
  );

  return {
    status: 200,
    body: {
      ok: true,
      servers: probed,
    },
  };
}

/**
 * Probes active DB-managed community servers for an unranked pickup gametype
 * in parallel using read-only UDP `getstatus`. Never accepts arbitrary host or
 * port targets from HTTP callers; re-validates every DB row against strict
 * public IPv4 / non-private SSRF checks before sending any UDP packet.
 */
export async function probeCommunityServers(
  payload: BotInternalCommunityProbe,
  deps: BotInternalDeps,
): Promise<BotCommunityProbeEndpointResult> {
  const useCache =
    deps.enableCommunityProbeCache === true ||
    (!deps.loadCommunityServersFn && !deps.queryServerStatusFn);

  if (!useCache) {
    return executeCommunityServersProbe(payload, deps);
  }

  const nowMs = Date.now();
  const cached = communityProbeCache.get(payload.gametype);
  if (cached && cached.expiresAtMs > nowMs) {
    return cached.result;
  }

  const inFlight = communityProbeInFlight.get(payload.gametype);
  if (inFlight) {
    return inFlight;
  }

  const promise = executeCommunityServersProbe(payload, deps)
    .then((res) => {
      if (res.status === 200) {
        communityProbeCache.set(payload.gametype, {
          expiresAtMs: Date.now() + COMMUNITY_PROBE_CACHE_TTL_MS,
          result: res,
        });
      }
      return res;
    })
    .finally(() => {
      if (communityProbeInFlight.get(payload.gametype) === promise) {
        communityProbeInFlight.delete(payload.gametype);
      }
    });

  communityProbeInFlight.set(payload.gametype, promise);
  return promise;
}
