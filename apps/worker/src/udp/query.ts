import { randomBytes } from "node:crypto";
import dgram from "node:dgram";
import dns from "node:dns/promises";
import net from "node:net";
import { and, eq, isNull } from "drizzle-orm";
import {
  resolveCleanPlayerName,
  stripWarforkColors,
} from "@warfork-ranked/shared";
import {
  liveServerSnapshots,
  servers,
  type Database,
  type LiveServerPlayer,
} from "@warfork-ranked/db";
import { defaultLogger, serializeError, type Logger } from "../logger.js";

export const DEFAULT_UDP_PORT = 44400;
export const DEFAULT_UDP_TIMEOUT_MS = 2500;
export const MAX_UDP_PACKET_BYTES = 65_536;
export const MAX_UDP_PLAYERS = 64;
export const MAX_UDP_STRING_LENGTH = 256;
export const MAX_UDP_PLAYER_NAME_LENGTH = 128;

const OOB_PREFIX = Buffer.from([0xff, 0xff, 0xff, 0xff]);
const PLAYER_LINE_REGEX = /^(-?\d+)\s+(-?\d+)\s+"(.*)"(?:\s+(-?\d+))?$/;

export interface ParsedStatusPlayer {
  score: number;
  ping: number;
  rawName: string;
  cleanName: string;
  team: number | null;
}

export interface ParsedServerStatus {
  info: Record<string, string>;
  hostnameRaw: string | null;
  hostnameClean: string | null;
  mapName: string | null;
  gametype: string | null;
  maxPlayers: number;
  clients: number;
  players: ParsedStatusPlayer[];
}

export type UdpServerQueryResult =
  | {
      isOnline: true;
      status: ParsedServerStatus;
      latencyMs: number;
    }
  | {
      isOnline: false;
      error: string;
    };

export type RconCommandResult =
  | {
      ok: true;
      response: string;
      latencyMs: number;
    }
  | {
      ok: false;
      error: string;
    };

export interface PollUdpOptions {
  timeoutMs?: number;
  dryRun?: boolean;
  logger?: Logger;
  now?: () => Date;
  queryFn?: (
    host: string,
    port: number,
    timeoutMs: number,
  ) => Promise<UdpServerQueryResult>;
}

export interface PollUdpServerOutcome {
  serverId: number;
  slug: string;
  host: string;
  udpPort: number;
  polledAt: Date;
  result: UdpServerQueryResult;
}

function hasOobPrefix(buffer: Buffer): boolean {
  return (
    buffer.length >= 4 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xff &&
    buffer[2] === 0xff &&
    buffer[3] === 0xff
  );
}

function getInfoValue(
  info: Readonly<Record<string, string>>,
  key: string,
): string | null {
  if (Object.hasOwn(info, key)) {
    const direct = info[key];
    if (typeof direct === "string" && direct.length > 0) {
      return direct;
    }
  }

  const lowerKey = key.toLowerCase();
  for (const [k, v] of Object.entries(info)) {
    if (k.toLowerCase() === lowerKey && typeof v === "string" && v.length > 0) {
      return v;
    }
  }
  return null;
}

async function resolveUdpTarget(
  host: string,
): Promise<{ ip: string; socketType: "udp4" | "udp6" }> {
  const trimmed = host.trim();
  const bare =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed;
  const ipVersion = net.isIP(bare);
  if (ipVersion === 4) {
    return { ip: bare, socketType: "udp4" };
  }
  if (ipVersion === 6) {
    return { ip: bare, socketType: "udp6" };
  }
  const resolved = await dns.lookup(bare);
  return {
    ip: resolved.address,
    socketType: resolved.family === 6 ? "udp6" : "udp4",
  };
}

function isSameIpAddress(a: string, b: string): boolean {
  if (a === b) {
    return true;
  }
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

const MAX_PG_INT4 = 2_147_483_647;
const MIN_PG_INT4 = -2_147_483_648;

function clampInt32(value: number, min = MIN_PG_INT4, max = MAX_PG_INT4): number {
  if (!Number.isFinite(value)) return min > 0 ? min : 0;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function parseNonNegativeInt(
  raw: string | null,
  fallback: number,
  max = 256,
): number {
  if (raw === null) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 0) {
    return fallback;
  }
  return Math.min(max, parsed);
}

/**
 * Pure parser for Warfork / Qfusion connectionless UDP `statusResponse` packets:
 * `\xff\xff\xff\xffstatusResponse\n\key\val...\nscore ping "name" [team]\n...`
 */
export function parseStatusResponse(buffer: Buffer): ParsedServerStatus {
  if (buffer.length > MAX_UDP_PACKET_BYTES) {
    throw new Error(
      `Invalid statusResponse packet: size ${buffer.length} exceeds ${MAX_UDP_PACKET_BYTES} bytes`,
    );
  }
  if (!hasOobPrefix(buffer)) {
    throw new Error(
      "Invalid statusResponse packet: missing 0xFFFFFFFF out-of-band header",
    );
  }

  const payload = buffer.subarray(4).toString("utf8").replace(/\0+$/g, "");
  const lines = payload.split(/\r?\n/);

  const headerLine = lines[0]?.trim();
  if (headerLine !== "statusResponse") {
    throw new Error(
      `Invalid statusResponse packet: unexpected header "${headerLine ?? ""}"`,
    );
  }

  const infoLine = lines[1];
  if (infoLine === undefined || !infoLine.startsWith("\\")) {
    throw new Error(
      "Invalid statusResponse packet: missing or malformed server info line",
    );
  }

  const infoTokens = infoLine.slice(1).split("\\");
  if (infoTokens.length < 2 || infoTokens.length % 2 !== 0) {
    throw new Error(
      "Invalid statusResponse packet: truncated server info key/value pairs",
    );
  }

  const info: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  for (let i = 0; i < infoTokens.length; i += 2) {
    const key = infoTokens[i];
    const value = infoTokens[i + 1];
    if (key === undefined || value === undefined || key.length === 0) {
      throw new Error(
        "Invalid statusResponse packet: empty key in server info string",
      );
    }
    info[key] = value;
  }

  const players: ParsedStatusPlayer[] = [];
  for (let i = 2; i < lines.length; i++) {
    const rawLine = lines[i]?.trim();
    if (!rawLine) {
      continue;
    }
    if (players.length >= MAX_UDP_PLAYERS) {
      break;
    }

    const match = PLAYER_LINE_REGEX.exec(rawLine);
    if (!match) {
      throw new Error(
        `Invalid statusResponse packet: malformed player line "${rawLine}"`,
      );
    }

    const [, scoreStr, pingStr, rawName, teamStr] = match;
    if (
      scoreStr === undefined ||
      pingStr === undefined ||
      rawName === undefined
    ) {
      throw new Error(
        `Invalid statusResponse packet: incomplete player line "${rawLine}"`,
      );
    }

    const boundedRawName = rawName.slice(0, MAX_UDP_PLAYER_NAME_LENGTH);
    const score = clampInt32(Number.parseInt(scoreStr, 10));
    const ping = clampInt32(Number.parseInt(pingStr, 10), 0, 9999);
    const team =
      teamStr !== undefined ? clampInt32(Number.parseInt(teamStr, 10), 0, 16) : null;

    players.push({
      score,
      ping,
      rawName: boundedRawName,
      cleanName: resolveCleanPlayerName(boundedRawName),
      team,
    });
  }

  const rawHostname = getInfoValue(info, "sv_hostname");
  const hostnameRaw =
    rawHostname !== null ? rawHostname.slice(0, MAX_UDP_STRING_LENGTH) : null;
  const rawMapName = getInfoValue(info, "mapname");
  const mapName =
    rawMapName !== null ? rawMapName.slice(0, MAX_UDP_STRING_LENGTH) : null;
  const rawGametype =
    getInfoValue(info, "g_gametype") ?? getInfoValue(info, "gametype");
  const gametype =
    rawGametype !== null ? rawGametype.slice(0, MAX_UDP_STRING_LENGTH) : null;
  const maxPlayers = parseNonNegativeInt(
    getInfoValue(info, "sv_maxclients"),
    0,
  );
  const clients = parseNonNegativeInt(
    getInfoValue(info, "clients"),
    players.length,
  );

  return {
    info,
    hostnameRaw,
    hostnameClean:
      hostnameRaw !== null ? stripWarforkColors(hostnameRaw) : null,
    mapName,
    gametype,
    maxPlayers,
    clients,
    players,
  };
}

/**
 * Queries a Warfork / Qfusion server using the connectionless `getstatus` UDP packet.
 * Always resolves cleanly with `{ isOnline: false, error }` on timeout, network, or parse error.
 */
export async function queryServerStatus(
  host: string,
  port: number = DEFAULT_UDP_PORT,
  timeoutMs: number = DEFAULT_UDP_TIMEOUT_MS,
): Promise<UdpServerQueryResult> {
  let targetIp: string;
  let socketType: "udp4" | "udp6";
  try {
    const resolved = await resolveUdpTarget(host);
    targetIp = resolved.ip;
    socketType = resolved.socketType;
  } catch (err: unknown) {
    return {
      isOnline: false,
      error: `UDP DNS lookup failed (${host}:${port}): ${serializeError(err).message}`,
    };
  }

  const challenge = randomBytes(8).toString("hex");
  const packet = Buffer.concat([
    OOB_PREFIX,
    Buffer.from(`getstatus ${challenge}\n`, "ascii"),
  ]);

  return new Promise<UdpServerQueryResult>((resolve) => {
    const socket = dgram.createSocket(socketType);
    const startedAt = Date.now();
    let settled = false;
    let lastError: string | null = null;

    const finish = (result: UdpServerQueryResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // Socket may already be closed
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        isOnline: false,
        error:
          lastError ??
          `UDP getstatus timed out after ${timeoutMs}ms (${host}:${port})`,
      });
    }, timeoutMs);

    socket.on("error", (err) => {
      finish({
        isOnline: false,
        error: `UDP socket error (${host}:${port}): ${err.message}`,
      });
    });

    socket.on("message", (msg, rinfo) => {
      if (!isSameIpAddress(rinfo.address, targetIp) || rinfo.port !== port) {
        return;
      }
      try {
        const status = parseStatusResponse(msg);
        const echoedChallenge = getInfoValue(status.info, "challenge");
        if (echoedChallenge !== challenge) {
          lastError = `UDP statusResponse challenge mismatch (${host}:${port})`;
          return;
        }
        finish({
          isOnline: true,
          status,
          latencyMs: Math.max(0, Date.now() - startedAt),
        });
      } catch (err: unknown) {
        lastError = `Failed to parse statusResponse (${host}:${port}): ${serializeError(err).message}`;
      }
    });

    socket.send(packet, port, targetIp, (err) => {
      if (err) {
        finish({
          isOnline: false,
          error: `UDP send error (${host}:${port}): ${err.message}`,
        });
      }
    });
  });
}

function parseRconResponse(buffer: Buffer): string {
  if (hasOobPrefix(buffer)) {
    const text = buffer.subarray(4).toString("utf8").replace(/\0+$/g, "");
    if (text.startsWith("print\n")) {
      return text.slice("print\n".length);
    }
    if (text.startsWith("print\r\n")) {
      return text.slice("print\r\n".length);
    }
    return text;
  }
  return buffer.toString("utf8").replace(/\0+$/g, "");
}

/**
 * Inspects a Warfork / Qfusion RCON `print` response for known error replies
 * (bad password, unconfigured rcon_password, bad rcon_address, missing map,
 * or unknown command). Returns a clean error message if an error was detected,
 * or `null` when the reply looks successful.
 */
export function detectRconErrorResponse(response: string): string | null {
  const clean = stripWarforkColors(response).trim();
  if (!clean) {
    return null;
  }
  if (/bad\s+rcon_password/i.test(clean) || /bad\s+rcon\b/i.test(clean)) {
    return "RCON authentication failed (bad rcon_password)";
  }
  if (
    /must\s+set\s+'?rcon_password'?/i.test(clean) ||
    /no\s+rcon_?password/i.test(clean)
  ) {
    return "RCON password is not configured on game server";
  }
  if (/bad\s+rcon_address/i.test(clean)) {
    return "RCON request rejected (bad rcon_address)";
  }
  if (
    /couldn't\s+find\s+map/i.test(clean) ||
    /can't\s+find\s+map/i.test(clean) ||
    /no\s+such\s+map/i.test(clean) ||
    /\bmap\b.*\bnot\s+found\b/i.test(clean)
  ) {
    return "Map not found on game server";
  }
  if (/^unknown\s+command\b/im.test(clean)) {
    return "Unknown RCON command";
  }
  return null;
}

/**
 * Sends a lightweight Qfusion UDP RCON command (`\xff\xff\xff\xffrcon <password> <command>\n`)
 * and returns the response text cleanly without throwing on timeout/network failure.
 * Validates the UDP reply source address/port and rejects known RCON error replies.
 */
export async function sendRconCommand(
  host: string,
  port: number,
  password: string,
  command: string,
  timeoutMs: number = DEFAULT_UDP_TIMEOUT_MS,
): Promise<RconCommandResult> {
  if (!password.trim()) {
    return {
      ok: false,
      error: "RCON password is empty",
    };
  }
  if (/[\0\r\n"]/.test(password)) {
    return {
      ok: false,
      error: "RCON password contains unsafe control or quote characters",
    };
  }
  if (!command.trim()) {
    return {
      ok: false,
      error: "RCON command is empty",
    };
  }
  if (/[\0\r\n]/.test(command)) {
    return {
      ok: false,
      error: "RCON command contains unsafe newline or NUL characters",
    };
  }

  let targetIp: string;
  let socketType: "udp4" | "udp6";
  try {
    const resolved = await resolveUdpTarget(host);
    targetIp = resolved.ip;
    socketType = resolved.socketType;
  } catch (err: unknown) {
    return {
      ok: false,
      error: `UDP RCON DNS lookup failed (${host}:${port}): ${serializeError(err).message}`,
    };
  }

  const formattedPassword = /\s/.test(password) ? `"${password}"` : password;
  const packet = Buffer.concat([
    OOB_PREFIX,
    Buffer.from(`rcon ${formattedPassword} ${command}\n`, "utf8"),
  ]);

  return new Promise<RconCommandResult>((resolve) => {
    const socket = dgram.createSocket(socketType);
    const startedAt = Date.now();
    let settled = false;

    const finish = (result: RconCommandResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // Socket may already be closed
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        error: `UDP RCON timed out after ${timeoutMs}ms (${host}:${port})`,
      });
    }, timeoutMs);

    socket.on("error", (err) => {
      finish({
        ok: false,
        error: `UDP RCON socket error (${host}:${port}): ${err.message}`,
      });
    });

    socket.on("message", (msg, rinfo) => {
      if (!isSameIpAddress(rinfo.address, targetIp) || rinfo.port !== port) {
        return;
      }
      if (msg.length > MAX_UDP_PACKET_BYTES || !hasOobPrefix(msg)) {
        return;
      }
      const response = parseRconResponse(msg);
      const rconError = detectRconErrorResponse(response);
      if (rconError) {
        finish({
          ok: false,
          error: rconError,
        });
        return;
      }
      finish({
        ok: true,
        response,
        latencyMs: Math.max(0, Date.now() - startedAt),
      });
    });

    socket.send(packet, port, targetIp, (err) => {
      if (err) {
        finish({
          ok: false,
          error: `UDP RCON send error (${host}:${port}): ${err.message}`,
        });
      }
    });
  });
}

function toLiveServerPlayers(
  players: readonly ParsedStatusPlayer[],
): LiveServerPlayer[] {
  return players.map((player) => ({
    score: player.score,
    ping: player.ping,
    nameRaw: player.rawName,
    nameClean: player.cleanName,
    team: player.team,
  }));
}

/**
 * Polls all active rows in `servers` via UDP `getstatus` and upserts
 * `live_server_snapshots` (setting `is_online = false` on timeout without throwing).
 */
export async function pollActiveServersUdp(
  db: Database,
  options: PollUdpOptions = {},
): Promise<PollUdpServerOutcome[]> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_UDP_TIMEOUT_MS;
  const dryRun = options.dryRun ?? false;
  const logger = options.logger ?? defaultLogger;
  const now = options.now ?? (() => new Date());
  const queryFn = options.queryFn ?? queryServerStatus;

  const activeServers = await db
    .select({
      id: servers.id,
      slug: servers.slug,
      host: servers.host,
      udpPort: servers.udpPort,
    })
    .from(servers)
    .where(and(eq(servers.isActive, true), isNull(servers.archivedAt)));

  const outcomes: PollUdpServerOutcome[] = [];
  const POLL_CONCURRENCY = 8;

  const pollOne = async (
    server: (typeof activeServers)[number],
  ): Promise<PollUdpServerOutcome | null> => {
    try {
      const result = await queryFn(server.host, server.udpPort, timeoutMs);
      const polledAt = now();

      if (result.isOnline) {
        const playersJson = toLiveServerPlayers(result.status.players);
        if (!dryRun) {
          await db
            .insert(liveServerSnapshots)
            .values({
              serverId: server.id,
              isOnline: true,
              hostnameRaw: result.status.hostnameRaw,
              gametype: result.status.gametype,
              mapName: result.status.mapName,
              playerCount: result.status.players.length,
              maxPlayers: result.status.maxPlayers,
              playersJson,
              polledAt,
            })
            .onConflictDoUpdate({
              target: liveServerSnapshots.serverId,
              set: {
                isOnline: true,
                hostnameRaw: result.status.hostnameRaw,
                gametype: result.status.gametype,
                mapName: result.status.mapName,
                playerCount: result.status.players.length,
                maxPlayers: result.status.maxPlayers,
                playersJson,
                polledAt,
              },
            });
        }

        logger.info("udp_server_polled", {
          serverSlug: server.slug,
          host: server.host,
          udpPort: server.udpPort,
          isOnline: true,
          mapName: result.status.mapName,
          gametype: result.status.gametype,
          playerCount: result.status.players.length,
          maxPlayers: result.status.maxPlayers,
          latencyMs: result.latencyMs,
          dryRun,
        });
      } else {
        if (!dryRun) {
          await db
            .insert(liveServerSnapshots)
            .values({
              serverId: server.id,
              isOnline: false,
              hostnameRaw: null,
              gametype: null,
              mapName: null,
              playerCount: 0,
              maxPlayers: 0,
              playersJson: [],
              polledAt,
            })
            .onConflictDoUpdate({
              target: liveServerSnapshots.serverId,
              set: {
                isOnline: false,
                hostnameRaw: null,
                gametype: null,
                mapName: null,
                playerCount: 0,
                maxPlayers: 0,
                playersJson: [],
                polledAt,
              },
            });
        }

        logger.warn("udp_server_offline", {
          serverSlug: server.slug,
          host: server.host,
          udpPort: server.udpPort,
          error: result.error,
          dryRun,
        });
      }

      return {
        serverId: server.id,
        slug: server.slug,
        host: server.host,
        udpPort: server.udpPort,
        polledAt,
        result,
      };
    } catch (err: unknown) {
      logger.error("udp_server_poll_error", {
        serverId: server.id,
        serverSlug: server.slug,
        host: server.host,
        udpPort: server.udpPort,
        error: serializeError(err),
      });
      return null;
    }
  };

  for (let i = 0; i < activeServers.length; i += POLL_CONCURRENCY) {
    const chunk = activeServers.slice(i, i + POLL_CONCURRENCY);
    const settled = await Promise.allSettled(chunk.map((srv) => pollOne(srv)));
    for (const item of settled) {
      if (item.status === "fulfilled" && item.value !== null) {
        outcomes.push(item.value);
      }
    }
  }

  return outcomes;
}
