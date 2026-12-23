import net from "node:net";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import {
  normalizeMapSlug,
  sanitizeRconAnnouncementName,
  type BotInternalProvision,
  type BotInternalReroll,
} from "@warfork-ranked/shared";
import { maps, servers, type Database, type Server } from "@warfork-ranked/db";
import { executeServerRcon, isPrivateRconHost } from "../admin/rconControl.js";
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
const BOT_RCON_TIMEOUT_MS = 2_500;
const MAX_RCON_SAY_LENGTH = 180;

export type BotCandidateServer = Pick<
  Server,
  "id" | "slug" | "name" | "host" | "udpPort" | "region" | "rconHost" | "rconPasswordEnc"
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
  | { status: 400 | 404; body: { error: string } };

export interface BotInternalDeps {
  db?: Database;
  rconEncKey?: string;
  allowPublicRcon?: boolean;
  queryServerStatusFn?: (
    host: string,
    port: number,
    timeoutMs: number,
  ) => Promise<UdpServerQueryResult>;
  executeServerRconFn?: typeof executeServerRcon;
  loadActiveDuelMapSlugsFn?: () => Promise<Set<string>>;
  loadRegionalServersFn?: (region: string) => Promise<BotCandidateServer[]>;
  loadServerByIdFn?: (serverId: number) => Promise<BotCandidateServer | null>;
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
 * Returns `503` if `BOT_INTERNAL_API_TOKEN` is unset.
 */
export function verifyBotInternalToken(
  authorizationHeader: string | string[] | undefined,
  expectedToken: string | undefined,
): { ok: true } | { ok: false; status: 401 | 503; error: string } {
  const configured = expectedToken?.trim();
  if (!configured) {
    return {
      ok: false,
      status: 503,
      error: "Bot internal API is not configured.",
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

async function defaultLoadActiveDuelMapSlugs(db: Database): Promise<Set<string>> {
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

/**
 * Selects an idle regional server via fresh parallel UDP `getstatus` probes and
 * runs RCON `map <slug>` + `say` announcement.
 */
export async function provisionPickupServer(
  input: BotInternalProvision,
  deps: BotInternalDeps,
): Promise<BotEndpointResult> {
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

  const reservedSet = new Set(input.reservedServerIds);
  const regionalServers = await loadServers(input.region);
  const candidates = regionalServers.filter((srv) => !reservedSet.has(srv.id));

  if (candidates.length === 0) {
    return {
      status: 200,
      body: {
        ok: false,
        server: null,
        mapSwitched: false,
        warning: `No unreserved active servers available in region "${input.region}".`,
      },
    };
  }

  const probeFn = deps.queryServerStatusFn ?? queryServerStatus;
  const probes = await Promise.all(
    candidates.map(async (server) => ({
      server,
      probe: await probeFn(server.host, server.udpPort, BOT_UDP_PROBE_TIMEOUT_MS),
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

  const chosen = emptyServers[0] ?? spectatorOnlyServers[0];
  if (!chosen) {
    return {
      status: 200,
      body: {
        ok: false,
        server: null,
        mapSwitched: false,
        warning: `All unreserved servers in region "${input.region}" are busy or offline.`,
      },
    };
  }

  const serverInfo = toProvisionedServerInfo(chosen.server);
  const rconFn = deps.executeServerRconFn ?? executeServerRcon;

  const mapRes = await rconFn(
    chosen.server,
    { command: "map", mapSlug: input.mapSlug },
    {
      rconEncKey: deps.rconEncKey,
      allowPublicRcon: deps.allowPublicRcon ?? false,
      registeredMapSlugs: activeDuelMaps,
      timeoutMs: BOT_RCON_TIMEOUT_MS,
    },
  );

  if (!mapRes.ok) {
    return {
      status: 200,
      body: {
        ok: true,
        server: serverInfo,
        mapSwitched: false,
        warning: mapRes.error,
      },
    };
  }

  const sayMessage = buildProvisionAnnouncement(
    input.pickupId,
    input.playerNames,
    input.mapSlug,
  );
  const sayRes = await rconFn(
    chosen.server,
    { command: "say", message: sayMessage },
    {
      rconEncKey: deps.rconEncKey,
      allowPublicRcon: deps.allowPublicRcon ?? false,
      timeoutMs: BOT_RCON_TIMEOUT_MS,
    },
  );

  return {
    status: 200,
    body: {
      ok: true,
      server: serverInfo,
      mapSwitched: true,
      ...(sayRes.ok ? {} : { warning: `Map switched, but RCON say failed: ${sayRes.error}` }),
    },
  };
}

/**
 * Switches the map on an already-assigned pickup server via RCON `map <slug>` + `say`.
 */
export async function rerollPickupServer(
  input: BotInternalReroll,
  deps: BotInternalDeps,
): Promise<BotEndpointResult> {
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
    return {
      status: 200,
      body: {
        ok: false,
        server: serverInfo,
        mapSwitched: false,
        warning: mapRes.error,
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

  return {
    status: 200,
    body: {
      ok: true,
      server: serverInfo,
      mapSwitched: true,
      ...(sayRes.ok ? {} : { warning: `Map switched, but RCON say failed: ${sayRes.error}` }),
    },
  };
}
