import net from "node:net";
import { and, asc, eq, isNotNull, isNull, ne, sql } from "drizzle-orm";
import {
  normalizeMapSlug,
  sanitizeRconAnnouncementName,
  type BotInternalProvision,
  type BotInternalReroll,
} from "@warfork-ranked/shared";
import {
  maps,
  pickupMatches,
  servers,
  type Database,
  type Server,
} from "@warfork-ranked/db";
import { executeServerRcon, isPrivateRconHost } from "../admin/rconControl.js";
import { defaultLogger, type Logger } from "../logger.js";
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
const MAX_RCON_SAY_LENGTH = 180;
const SERVER_LEASE_TTL_MS = 30_000;

const GENERIC_RCON_MAP_WARNING =
  "Server assigned, but automatic map switch failed. Switch the map manually in-game or retry.";
const GENERIC_RCON_SAY_WARNING =
  "Map switched, but the in-game pickup announcement could not be sent.";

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
>;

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
  warning?: string;
}

export type BotEndpointResult =
  | { status: 200; body: BotProvisionResponse }
  | { status: 400 | 403 | 404 | 409; body: { error: string } };

export type ClaimPickupServerOutcome =
  | "claimed"
  | "already_assigned"
  | "not_active"
  | "server_taken";

export interface BotInternalDeps {
  db?: Database;
  rconEncKey?: string;
  allowPublicRcon?: boolean;
  logger?: Logger;
  queryServerStatusFn?: (
    host: string,
    port: number,
    timeoutMs: number,
  ) => Promise<UdpServerQueryResult>;
  executeServerRconFn?: typeof executeServerRcon;
  loadActiveDuelMapSlugsFn?: () => Promise<Set<string>>;
  loadRegionalServersFn?: (region: string) => Promise<BotCandidateServer[]>;
  loadServerByIdFn?: (serverId: number) => Promise<BotCandidateServer | null>;
  loadActiveReservedServerIdsFn?: (
    excludePickupId: number,
  ) => Promise<number[]>;
  claimPickupServerFn?: (params: {
    pickupId: number;
    region: string;
    serverId: number;
  }) => Promise<ClaimPickupServerOutcome>;
  verifyPickupServerOwnershipFn?: (params: {
    pickupId: number;
    serverId: number;
    serverRegion: string;
    mapSlug: string;
  }) => Promise<boolean>;
}

// ============================================================================
// In-process per-region mutex + per-server lease table (prevents two concurrent
// /provision calls from selecting and RCON'ing the same idle server)
// ============================================================================

interface ServerLease {
  pickupId: number;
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
  excludePickupId: number,
  nowMs: number = Date.now(),
): number[] {
  pruneExpiredLeases(nowMs);
  const out: number[] = [];
  for (const [serverId, lease] of serverLeases.entries()) {
    if (lease.pickupId !== excludePickupId) {
      out.push(serverId);
    }
  }
  return out;
}

function tryAcquireServerLease(
  serverId: number,
  pickupId: number,
  nowMs: number = Date.now(),
): boolean {
  pruneExpiredLeases(nowMs);
  const existing = serverLeases.get(serverId);
  if (existing && existing.pickupId !== pickupId) {
    return false;
  }
  serverLeases.set(serverId, {
    pickupId,
    expiresAtMs: nowMs + SERVER_LEASE_TTL_MS,
  });
  return true;
}

function releaseServerLease(serverId: number, pickupId: number): void {
  const existing = serverLeases.get(serverId);
  if (existing && existing.pickupId === pickupId) {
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

async function defaultLoadActiveReservedServerIds(
  db: Database,
  excludePickupId: number,
): Promise<number[]> {
  const rows = await db
    .select({ serverId: pickupMatches.serverId })
    .from(pickupMatches)
    .where(
      and(
        eq(pickupMatches.status, "active"),
        isNotNull(pickupMatches.serverId),
        ne(pickupMatches.id, excludePickupId),
      ),
    );
  return rows
    .map((r) => r.serverId)
    .filter((id): id is number => typeof id === "number");
}

async function defaultClaimPickupServer(
  db: Database,
  params: { pickupId: number; region: string; serverId: number },
): Promise<ClaimPickupServerOutcome> {
  try {
    const updated = await db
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

    const current = await db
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

  const selection = await withRegionProvisionLock(input.region, async () => {
    const dbReserved = await loadReservedIds(input.pickupId);
    const leasedIds = getActiveLeasedServerIds(input.pickupId);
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
      if (!tryAcquireServerLease(candidate.server.id, input.pickupId)) {
        continue;
      }
      if (claimFn) {
        const claimOutcome = await claimFn({
          pickupId: input.pickupId,
          region: input.region,
          serverId: candidate.server.id,
        });
        if (claimOutcome === "server_taken") {
          releaseServerLease(candidate.server.id, input.pickupId);
          continue;
        }
        if (claimOutcome === "not_active" || claimOutcome === "already_assigned") {
          releaseServerLease(candidate.server.id, input.pickupId);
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
      releaseServerLease(chosenServer.id, input.pickupId);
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
