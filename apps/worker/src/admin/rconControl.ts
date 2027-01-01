import { readFile } from "node:fs/promises";
import net from "node:net";
import SftpClient from "ssh2-sftp-client";
import {
  COMPETITION_POOL_SLUG_REGEX,
  rconCommandSchema,
  type AdminPermission,
  type RconCommandInput,
} from "@warfork-ranked/shared";
import type { Server } from "@warfork-ranked/db";
import { serializeError } from "../logger.js";
import { createHostKeyVerifier } from "../sftp/poller.js";
import {
  DEFAULT_UDP_TIMEOUT_MS,
  sendRconCommand,
  type RconCommandResult,
} from "../udp/query.js";
import { decryptRconPassword, parseRconEncKey } from "./rconCrypto.js";

const MAP_SLUG_REGEX = /^[a-z0-9_-]{1,64}$/;
const SAFE_SERVER_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,63}$/;

function hasControlOrInjectionChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      code < 32 ||
      code === 127 ||
      code === 59 || // ';'
      code === 36 || // '$'
      code === 34 // '"'
    ) {
      return true;
    }
  }
  return false;
}

export interface BuiltRconCommand {
  wireCommand: string;
  permission: Extract<
    AdminPermission,
    "servers:rcon_basic" | "servers:rcon_restart"
  >;
}

/**
 * Validates and builds an allowlisted Qfusion RCON wire command.
 * Rejects CR/LF, `;`, `$`, `"`, and control characters before packet assembly.
 */
export function buildAllowlistedRconCommand(
  rawInput: unknown,
  options: { registeredMapSlugs?: ReadonlySet<string> } = {},
): BuiltRconCommand {
  const parsed = rconCommandSchema.parse(rawInput);
  let wireCommand: string;
  let permission: BuiltRconCommand["permission"] = "servers:rcon_basic";

  switch (parsed.command) {
    case "status":
      wireCommand = "status";
      break;
    case "map": {
      if (!MAP_SLUG_REGEX.test(parsed.mapSlug)) {
        throw new Error(`Invalid map slug "${parsed.mapSlug}".`);
      }
      if (
        options.registeredMapSlugs &&
        options.registeredMapSlugs.size > 0 &&
        !options.registeredMapSlugs.has(parsed.mapSlug)
      ) {
        throw new Error(
          `Map "${parsed.mapSlug}" is not in the active registered map pool.`,
        );
      }
      wireCommand = `map ${parsed.mapSlug}`;
      break;
    }
    case "match_restart":
      wireCommand = "match restart";
      break;
    case "kick":
      wireCommand = `kick ${parsed.clientId}`;
      break;
    case "say": {
      if (
        hasControlOrInjectionChars(parsed.message) ||
        parsed.message.includes("\\") ||
        parsed.message.includes("`")
      ) {
        throw new Error("RCON say message rejected by injection guard.");
      }
      wireCommand = `set wf_ranked_say "${parsed.message}"`;
      break;
    }
    case "competition_mappool": {
      if (!COMPETITION_POOL_SLUG_REGEX.test(parsed.poolSlug)) {
        throw new Error(`Invalid competition pool slug "${parsed.poolSlug}".`);
      }
      wireCommand = `set wf_ranked_mappool_req ${parsed.poolSlug}`;
      break;
    }
    case "competition_assign_refresh": {
      wireCommand = `set wf_ranked_assign_req ${parsed.cupMatchId}`;
      break;
    }
    case "competition_dm_timelimit": {
      wireCommand = `set wf_ranked_dm_timelimit ${parsed.timeLimitMin}`;
      break;
    }
    case "competition_dm_return": {
      wireCommand = `set wf_ranked_dm_return ${parsed.gametype}`;
      break;
    }
    case "competition_dm_gametype": {
      wireCommand = `gametype ${parsed.gametype}`;
      break;
    }
    case "competition_dm_start": {
      if (!MAP_SLUG_REGEX.test(parsed.mapSlug)) {
        throw new Error(`Invalid map slug "${parsed.mapSlug}".`);
      }
      if (
        options.registeredMapSlugs &&
        options.registeredMapSlugs.size > 0 &&
        !options.registeredMapSlugs.has(parsed.mapSlug)
      ) {
        throw new Error(
          `Map "${parsed.mapSlug}" is not in the active registered map pool.`,
        );
      }
      wireCommand = "competition_dm_start";
      break;
    }
    case "fs_restart":
      wireCommand = "fs_restart";
      break;
    case "quit":
      wireCommand = "quit";
      permission = "servers:rcon_restart";
      break;
    case "ssh_restart":
      wireCommand = "ssh_restart";
      permission = "servers:rcon_restart";
      break;
  }

  if (parsed.command !== "say" && hasControlOrInjectionChars(wireCommand)) {
    throw new Error("RCON command rejected by injection guard.");
  }

  return { wireCommand, permission };
}

/**
 * Returns true when `host` is a private/WireGuard/loopback IP address
 * safe for plaintext Qfusion UDP RCON packets.
 */
export function isPrivateRconHost(host: string): boolean {
  const trimmed = host.trim().toLowerCase();
  if (!trimmed) {
    return false;
  }

  if (net.isIPv4(trimmed)) {
    const octets = trimmed.split(".").map((s) => Number.parseInt(s, 10));
    if (octets.length !== 4 || octets.some((n) => Number.isNaN(n))) {
      return false;
    }
    const [a, b] = octets as [number, number, number, number];
    // 10.0.0.0/8 (RFC1918 / common WireGuard)
    if (a === 10) return true;
    // 172.16.0.0/12 (RFC1918 / Docker internal)
    if (a === 172 && b >= 16 && b <= 31) return true;
    // 192.168.0.0/16 (RFC1918)
    if (a === 192 && b === 168) return true;
    // 100.64.0.0/10 (CGNAT / Tailscale / overlay WG)
    if (a === 100 && b >= 64 && b <= 127) return true;
    // 127.0.0.0/8 (loopback)
    if (a === 127) return true;
    return false;
  }

  const unbracketed =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed;

  if (net.isIPv6(unbracketed)) {
    if (unbracketed === "::1") return true;
    // fc00::/7 ULA (fc00..fdff) and fe80::/10 link-local (fe80..febf) (S6-05)
    if (
      /^f[cd][0-9a-f]{2}:/.test(unbracketed) ||
      /^fe[89ab][0-9a-f]:/.test(unbracketed)
    ) {
      return true;
    }
    return false;
  }

  return trimmed === "localhost" || trimmed.endsWith(".wg") || trimmed.endsWith(".internal");
}

function scrubPassword(text: string, password: string): string {
  if (!password) {
    return text;
  }
  return text.split(password).join("[REDACTED]");
}

export interface ExecuteServerRconOptions {
  rconEncKey?: string;
  allowPublicRcon?: boolean;
  registeredMapSlugs?: ReadonlySet<string>;
  timeoutMs?: number;
  sendRconFn?: typeof sendRconCommand;
}

export type ServerControlResult =
  | {
      ok: true;
      targetHost: string;
      udpPort: number;
      wireCommand: string;
      response: string;
      latencyMs: number;
    }
  | {
      ok: false;
      targetHost: string;
      udpPort: number;
      wireCommand: string;
      error: string;
    };

/**
 * Builds the 4 sequential allowlisted RCON commands for starting a Ceremonial
 * DM match without chaining with `;` inside a single packet.
 */
export function buildCompetitionDmStartSequence(
  input: Extract<RconCommandInput, { command: "competition_dm_start" }>,
  options: { registeredMapSlugs?: ReadonlySet<string> } = {},
): BuiltRconCommand[] {
  // Validate composite input (including registeredMapSlugs) first
  buildAllowlistedRconCommand(input, options);
  return [
    buildAllowlistedRconCommand({
      command: "competition_dm_timelimit",
      timeLimitMin: input.timeLimitMin,
    }),
    buildAllowlistedRconCommand({
      command: "competition_dm_return",
      gametype: "duel_ranked",
    }),
    buildAllowlistedRconCommand({
      command: "competition_dm_gametype",
      gametype: "dm_ranked",
    }),
    buildAllowlistedRconCommand(
      {
        command: "map",
        mapSlug: input.mapSlug,
      },
      options,
    ),
  ];
}

/**
 * Shared server-control helper (designed for Phase 2 Admin & Phase 4 Discord pickup bot).
 * Decrypts per-server RCON credentials, enforces WireGuard/private-network transport unless
 * `allowPublicRcon` is explicitly true, and executes an allowlisted RCON command.
 */
export async function executeServerRcon(
  server: Pick<
    Server,
    "slug" | "host" | "udpPort" | "rconHost" | "rconPasswordEnc"
  >,
  input: RconCommandInput,
  options: ExecuteServerRconOptions = {},
): Promise<ServerControlResult> {
  const { wireCommand } = buildAllowlistedRconCommand(input, {
    registeredMapSlugs: options.registeredMapSlugs,
  });

  if (wireCommand === "ssh_restart") {
    return {
      ok: false,
      targetHost: server.rconHost ?? server.host,
      udpPort: server.udpPort,
      wireCommand,
      error: "ssh_restart must be executed via executeSshForcedRestart().",
    };
  }

  const targetHost = (server.rconHost?.trim() || server.host).trim();
  const allowPublic = options.allowPublicRcon ?? false;
  if (!allowPublic && !isPrivateRconHost(targetHost)) {
    return {
      ok: false,
      targetHost,
      udpPort: server.udpPort,
      wireCommand,
      error: `Refusing plaintext UDP RCON to non-private host "${targetHost}". Configure servers.rcon_host to a WireGuard tunnel IP (e.g. 10.x.x.x).`,
    };
  }

  if (!server.rconPasswordEnc) {
    return {
      ok: false,
      targetHost,
      udpPort: server.udpPort,
      wireCommand,
      error: `Server "${server.slug}" does not have an encrypted RCON password configured.`,
    };
  }

  let plaintextPassword: string;
  try {
    const key = parseRconEncKey(options.rconEncKey);
    plaintextPassword = decryptRconPassword(server.rconPasswordEnc, key);
  } catch (err: unknown) {
    return {
      ok: false,
      targetHost,
      udpPort: server.udpPort,
      wireCommand,
      error: `Failed to decrypt RCON credential: ${serializeError(err).message}`,
    };
  }

  const sendFn = options.sendRconFn ?? sendRconCommand;
  const timeoutMs = options.timeoutMs ?? DEFAULT_UDP_TIMEOUT_MS;

  if (input.command === "competition_dm_start") {
    const sequence = buildCompetitionDmStartSequence(input, {
      registeredMapSlugs: options.registeredMapSlugs,
    });
    const responses: string[] = [];
    let totalLatencyMs = 0;

    for (const step of sequence) {
      const stepRes: RconCommandResult = await sendFn(
        targetHost,
        server.udpPort,
        plaintextPassword,
        step.wireCommand,
        timeoutMs,
      );
      if (!stepRes.ok) {
        return {
          ok: false,
          targetHost,
          udpPort: server.udpPort,
          wireCommand: step.wireCommand,
          error: scrubPassword(stepRes.error, plaintextPassword),
        };
      }
      responses.push(scrubPassword(stepRes.response, plaintextPassword));
      totalLatencyMs += stepRes.latencyMs;
    }

    return {
      ok: true,
      targetHost,
      udpPort: server.udpPort,
      wireCommand: sequence.map((s) => s.wireCommand).join(" -> "),
      response: responses.join("\n"),
      latencyMs: totalLatencyMs,
    };
  }

  const result: RconCommandResult = await sendFn(
    targetHost,
    server.udpPort,
    plaintextPassword,
    wireCommand,
    timeoutMs,
  );

  if (!result.ok) {
    return {
      ok: false,
      targetHost,
      udpPort: server.udpPort,
      wireCommand,
      error: scrubPassword(result.error, plaintextPassword),
    };
  }

  return {
    ok: true,
    targetHost,
    udpPort: server.udpPort,
    wireCommand,
    response: scrubPassword(result.response, plaintextPassword),
    latencyMs: result.latencyMs,
  };
}

export interface ExecuteSshRestartOptions {
  restartSshKeyPath?: string;
  restartSshUsername?: string;
  restartSshCommand?: string;
  sftpUsernameFallback?: string;
  timeoutMs?: number;
}

/**
 * Resolves the SSH exec string for forced-command restarts, validating `slug`
 * strictly before interpolating `{slug}`.
 */
export function buildSshRestartCommand(
  serverSlug: string,
  commandTemplate?: string,
): string {
  const cleanSlug = serverSlug.trim().toLowerCase();
  if (!SAFE_SERVER_SLUG_REGEX.test(cleanSlug)) {
    throw new Error(`Invalid server slug "${serverSlug}" for SSH restart.`);
  }
  const template = (commandTemplate ?? "{slug}").trim() || "{slug}";
  return template.includes("{slug}")
    ? template.replaceAll("{slug}", cleanSlug)
    : template;
}

/**
 * Executes a forced-command SSH restart key restricted on the game node via
 * `authorized_keys` (`command="/usr/local/sbin/warfork-ranked-restart",...`).
 * OpenSSH passes the exec string (validated `server.slug`) in `$SSH_ORIGINAL_COMMAND`.
 */
export async function executeSshForcedRestart(
  server: Pick<
    Server,
    "slug" | "host" | "rconHost" | "sftpPort" | "sftpUsername" | "sftpHostKeyFingerprint"
  >,
  options: ExecuteSshRestartOptions,
): Promise<{ ok: boolean; output?: string; error?: string }> {
  const keyPath = options.restartSshKeyPath?.trim();
  if (!keyPath) {
    return {
      ok: false,
      error:
        "ADMIN_RESTART_SSH_KEY_PATH is not configured; SSH server restart is unavailable.",
    };
  }
  if (!server.sftpHostKeyFingerprint) {
    return {
      ok: false,
      error: `Server "${server.slug}" has no pinned SSH host key fingerprint; refusing SSH restart.`,
    };
  }

  let command: string;
  try {
    command = buildSshRestartCommand(server.slug, options.restartSshCommand);
  } catch (err: unknown) {
    return {
      ok: false,
      error: serializeError(err).message,
    };
  }

  const host = (server.rconHost?.trim() || server.host).trim();
  const port = server.sftpPort ?? 22;
  const username =
    options.restartSshUsername?.trim() ||
    server.sftpUsername?.trim() ||
    options.sftpUsernameFallback ||
    "warfork";
  const timeoutMs = options.timeoutMs ?? 15_000;

  let privateKey: Buffer;
  try {
    privateKey = await readFile(keyPath);
  } catch (err: unknown) {
    return {
      ok: false,
      error: `Unable to read ADMIN_RESTART_SSH_KEY_PATH: ${serializeError(err).message}`,
    };
  }

  let hostVerifier: (hashedKey: string) => boolean;
  try {
    hostVerifier = createHostKeyVerifier(server.sftpHostKeyFingerprint);
  } catch (err: unknown) {
    return {
      ok: false,
      error: `Invalid pinned SFTP host key fingerprint: ${serializeError(err).message}`,
    };
  }
  const sftpWrapper = new SftpClient("warfork-restart-ssh");
  const sshClient = sftpWrapper.client;
  const MAX_SSH_OUTPUT_BYTES = 16 * 1024;

  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          sshClient.destroy();
        } catch {
          // ignore destroy errors
        }
        resolve({ ok: false, error: `SSH restart timed out after ${timeoutMs}ms` });
      }
    }, timeoutMs);
    timer.unref?.();

    const finish = (outcome: { ok: boolean; output?: string; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sshClient.end();
      } catch {
        // ignore close errors
      }
      resolve(outcome);
    };

    sshClient
      .on("ready", () => {
        sshClient.exec(command, (err, stream) => {
          if (err) {
            finish({ ok: false, error: err.message });
            return;
          }
          let stdout = "";
          let stderr = "";
          stream.on("data", (chunk: Buffer) => {
            if (stdout.length < MAX_SSH_OUTPUT_BYTES) {
              stdout += chunk.toString("utf8").slice(0, MAX_SSH_OUTPUT_BYTES - stdout.length);
            }
          });
          stream.stderr.on("data", (chunk: Buffer) => {
            if (stderr.length < MAX_SSH_OUTPUT_BYTES) {
              stderr += chunk.toString("utf8").slice(0, MAX_SSH_OUTPUT_BYTES - stderr.length);
            }
          });
          stream.on("close", (code: number | null, signal?: string | null) => {
            if (code === 0 && !signal) {
              finish({
                ok: true,
                output: (stdout || stderr || "Restart command completed").trim(),
              });
            } else {
              const reason = signal
                ? `SSH command terminated by signal ${signal}`
                : `SSH command exited with code ${code ?? "unknown"}`;
              finish({
                ok: false,
                error: `${reason}: ${(stderr || stdout).trim()}`,
              });
            }
          });
        });
      })
      .on("error", (err) => {
        finish({ ok: false, error: err.message });
      })
      .on("close", () => {
        finish({ ok: false, error: "SSH connection closed before command completed." });
      })
      .connect({
        host,
        port,
        username,
        privateKey,
        readyTimeout: timeoutMs,
        hostHash: "sha256",
        hostVerifier,
      });
  });
}
