import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { Writable } from "node:stream";
import { createGunzip, gunzipSync } from "node:zlib";
import SftpClient from "ssh2-sftp-client";
import { and, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import {
  hasBotParticipant,
  isTrackedDuelTimelimit,
  matchLogSchema,
} from "@warfork-ranked/shared";
import { matches, type Database, type Server } from "@warfork-ranked/db";
import {
  DEFAULT_SFTP_BASE_PATH,
  DEFAULT_SFTP_OPERATION_TIMEOUT_MS,
  DEFAULT_SFTP_POLL_TIMEOUT_MS,
  DEFAULT_SFTP_PORT,
  isPlaceholderOrEmpty,
  type WorkerEnv,
} from "../env.js";
import { shouldUseNeutralDemoKey } from "../ingest/moderation.js";
import { ingestMatch } from "../ingest/processor.js";
import { defaultLogger, serializeError, type Logger } from "../logger.js";
import type { R2Uploader } from "../storage/r2.js";
import {
  DEFAULT_DEMO_MIN_STABLE_AGE_MS,
  isDemoCandidateStable,
  matchDemoFile,
  type DemoFileCandidate,
  type DemoStabilityObservation,
} from "./demoMatcher.js";

export const MAX_MATCHLOG_BYTES = 256 * 1024;
export const MAX_DEMO_BYTES = 50 * 1024 * 1024;
export const MAX_DEMO_DECOMPRESSED_BYTES = 256 * 1024 * 1024;
export const MAX_FILES_PER_POLL = 100;
export const MAX_FILE_PROCESSING_RETRIES = 3;
export const MAX_TRACKED_TERMINAL_DEMO_BACKFILLS = 5_000;
export const MAX_FUTURE_SKEW_MS = 10 * 60 * 1000;
export const MAX_MATCH_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const SFTP_READY_TIMEOUT_MS = 15_000;
export const SFTP_KEEPALIVE_INTERVAL_MS = 10_000;
export const SFTP_KEEPALIVE_COUNT_MAX = 3;
export const SFTP_OPERATION_TIMEOUT_MS = DEFAULT_SFTP_OPERATION_TIMEOUT_MS;
export const SFTP_GET_TIMEOUT_MS = 60_000;
export const SFTP_CLOSE_TIMEOUT_MS = 5_000;
export const DEFAULT_SFTP_SERVER_POLL_TIMEOUT_MS = DEFAULT_SFTP_POLL_TIMEOUT_MS;

export class SftpTimeoutError extends Error {
  readonly code: "SFTP_TIMEOUT" | "SFTP_ABORTED";

  constructor(
    message: string,
    code: "SFTP_TIMEOUT" | "SFTP_ABORTED" = "SFTP_TIMEOUT",
  ) {
    super(message);
    this.name = "SftpTimeoutError";
    this.code = code;
  }
}

export interface SftpConnectConfig {
  host: string;
  port: number;
  username: string;
  privateKey?: Buffer;
  password?: string;
  hostHash?: "sha256";
  hostVerifier?: (hashedKey: string) => boolean;
  readyTimeout?: number;
  keepaliveInterval?: number;
  keepaliveCountMax?: number;
}

export interface SftpAuthConfig {
  host?: string;
  port?: number;
  username?: string;
  privateKeyPath?: string;
  password?: string;
  hostKeyFingerprint?: string;
  strictHostKey?: boolean;
  allowPasswordAuth?: boolean;
  basePath?: string;
}

export interface SftpFileEntry {
  name: string;
  type: string;
  size: number;
  modifyTime: number;
}

/**
 * Minimal, injectable SFTP client contract used by `pollServerSftp`.
 * Intentionally omits any `delete`/`rmdir` operations so `.wfdz22` demos
 * can never be deleted by the worker.
 */
export interface SftpClientLike {
  connect(config: SftpConnectConfig): Promise<unknown>;
  list(remoteDirPath: string): Promise<SftpFileEntry[]>;
  exists(remotePath: string): Promise<false | string>;
  get(remoteFilePath: string, maxBytes?: number): Promise<Buffer | Uint8Array | string>;
  mkdir(remoteDirPath: string, recursive?: boolean): Promise<unknown>;
  rename(fromPath: string, toPath: string): Promise<unknown>;
  end(): Promise<unknown>;
  destroy?(): void;
}

export type SftpServerTarget = Pick<
  Server,
  "id" | "slug" | "host" | "sftpBasePath"
> & {
  sftpPort?: number | null;
  sftpUsername?: string | null;
  sftpHostKeyFingerprint?: string | null;
};

export type SftpServerOverrides =
  | string
  | {
      host?: string | null;
      sftpPort?: number | null;
      sftpUsername?: string | null;
      sftpHostKeyFingerprint?: string | null;
    };

export interface ExistingMatchRecord {
  matchUuid: string;
  matchId: number;
  hasDemo: boolean;
  demoFilename?: string | null;
}

export interface AttachMatchDemoInput {
  demoFilename: string;
  demoSizeBytes: number | null;
  demoR2Key: string | null;
}

export const DEFAULT_MISSING_DEMO_GRACE_MS = 45_000;

export interface PollServerSftpOptions {
  dryRun: boolean;
  archiveProcessed: boolean;
  r2Uploader: Pick<R2Uploader, "enabled" | "uploadDemo"> & {
    deleteObject?: (key: string) => Promise<void>;
  };
  sftpConfig?: SftpAuthConfig;
  createClient?: () => SftpClientLike;
  ingestMatchFn?: typeof ingestMatch;
  findExistingMatchUuidsFn?: (
    matchUuids: readonly string[],
    serverId?: number,
  ) => Promise<Set<string>>;
  findExistingMatchesFn?: (
    matchUuids: readonly string[],
    serverId?: number,
  ) => Promise<Map<string, ExistingMatchRecord>>;
  findClaimedDemoFilenamesFn?: (
    serverId: number,
    filenames: readonly string[],
  ) => Promise<Set<string>>;
  attachMatchDemoFn?: (
    matchId: number,
    demo: AttachMatchDemoInput,
    serverId?: number,
  ) => Promise<void>;
  onDemoAttachedFn?: (params: {
    matchId: number;
    demoR2Key: string;
    demoBuffer: Buffer | null;
  }) => Promise<void>;
  onUnsyncedSteamPlayers?: () => void;
  shouldUseNeutralDemoKeyFn?: (params: {
    participants: readonly { steamId: string | null; rawName: string }[];
    demoFilename: string;
  }) => Promise<boolean>;
  logger?: Logger;
  now?: () => number;
  minDemoStableAgeMs?: number;
  missingDemoGraceMs?: number;
  maxMatchAgeMs?: number;
  pollTimeoutMs?: number;
  operationTimeoutMs?: number;
  getTimeoutMs?: number;
  maxProcessingRetries?: number;
  failureCounts?: Map<string, number>;
  demoObservationCache?: Map<string, DemoStabilityObservation>;
  terminalDemoBackfillUuids?: Set<string>;
  signal?: AbortSignal;
}

export interface PollServerSftpSummary {
  serverSlug: string;
  host: string;
  basePath: string;
  dryRun: boolean;
  demosFound: number;
  latestDemos: string[];
  matchlogsDirExists: boolean;
  totalJsonFiles: number;
  pendingJsonFiles: string[];
  ingested: number;
  skippedDuplicates: number;
  skippedBots: number;
  invalid: number;
  deferred: number;
  archived: number;
  demosUploaded: number;
  errors: number;
}

export function sftpAuthFromEnv(env: WorkerEnv): SftpAuthConfig {
  return {
    host: env.sftpHost,
    port: env.sftpPort,
    username: env.sftpUsername,
    privateKeyPath: env.sftpPrivateKeyPath,
    password: env.sftpPassword,
    hostKeyFingerprint: env.sftpHostKeyFingerprint,
    strictHostKey: env.sftpStrictHostKey,
    allowPasswordAuth: env.sftpAllowPasswordAuth,
    basePath: env.sftpBasePath,
  };
}

function normalizeServerOverrides(
  server?: SftpServerOverrides,
): {
  host?: string;
  sftpPort?: number | null;
  sftpUsername?: string | null;
  sftpHostKeyFingerprint?: string | null;
} {
  if (typeof server === "string") {
    return { host: server };
  }
  if (!server) {
    return {};
  }
  return {
    host: server.host ?? undefined,
    sftpPort: server.sftpPort,
    sftpUsername: server.sftpUsername,
    sftpHostKeyFingerprint: server.sftpHostKeyFingerprint,
  };
}

/**
 * Resolves the target SFTP host, preferring the server's own database `host`
 * and falling back to global `SFTP_HOST` only when `serverHost` is empty/placeholder.
 */
export function resolveSftpHost(
  auth: SftpAuthConfig,
  serverHost?: string,
): string | undefined {
  if (!isPlaceholderOrEmpty(serverHost)) {
    return serverHost!.trim();
  }
  if (!isPlaceholderOrEmpty(auth.host)) {
    return auth.host!.trim();
  }
  return undefined;
}

function resolveSftpUsername(
  auth: SftpAuthConfig,
  serverUsername?: string | null,
): string | undefined {
  if (!isPlaceholderOrEmpty(serverUsername)) {
    return serverUsername!.trim();
  }
  if (!isPlaceholderOrEmpty(auth.username)) {
    return auth.username!.trim();
  }
  return undefined;
}

function resolveSftpPort(
  auth: SftpAuthConfig,
  serverPort?: number | null,
): number {
  if (
    typeof serverPort === "number" &&
    Number.isInteger(serverPort) &&
    serverPort > 0 &&
    serverPort <= 65_535
  ) {
    return serverPort;
  }
  return auth.port ?? DEFAULT_SFTP_PORT;
}

const OPENSSH_SHA256_REGEX = /^SHA256:([A-Za-z0-9+/]{43}=?)$/;

function resolveHostKeyFingerprint(
  auth: SftpAuthConfig,
  serverFingerprint?: string | null,
  resolvedHost?: string,
): string | undefined {
  if (!isPlaceholderOrEmpty(serverFingerprint)) {
    return serverFingerprint!.trim();
  }
  if (
    !isPlaceholderOrEmpty(auth.hostKeyFingerprint) &&
    !isPlaceholderOrEmpty(auth.host) &&
    resolvedHost &&
    auth.host!.trim().toLowerCase() === resolvedHost.trim().toLowerCase()
  ) {
    return auth.hostKeyFingerprint!.trim();
  }
  return undefined;
}

/**
 * Verifies an SSH server's SHA-256 host key digest against an OpenSSH
 * `SHA256:<base64>` fingerprint using constant-time comparison.
 * Accepts both hex-encoded SHA-256 digests (emitted by `ssh2` when `hostHash: "sha256"`)
 * and base64 / `SHA256:<base64>` digests.
 */
export function createHostKeyVerifier(
  expectedFingerprint: string,
): (hashedKey: string) => boolean {
  const trimmed = expectedFingerprint.trim();
  const match = OPENSSH_SHA256_REGEX.exec(trimmed);
  if (!match || !match[1]) {
    throw new Error(
      `Invalid SFTP host key fingerprint "${expectedFingerprint}": expected OpenSSH SHA256:<base64> format.`,
    );
  }
  const expectedDigest = Buffer.from(match[1], "base64");
  if (expectedDigest.length !== 32) {
    throw new Error("Invalid SFTP SHA-256 host key fingerprint length.");
  }

  return (hashedKey: string): boolean => {
    if (typeof hashedKey !== "string") {
      return false;
    }
    const candidate = hashedKey.trim();
    let actualDigest: Buffer;

    if (/^[0-9a-f]{64}$/i.test(candidate)) {
      actualDigest = Buffer.from(candidate, "hex");
    } else if (candidate.startsWith("SHA256:")) {
      const b64 = candidate.slice("SHA256:".length);
      if (!/^[A-Za-z0-9+/]{43}=?$/.test(b64)) {
        return false;
      }
      actualDigest = Buffer.from(b64, "base64");
    } else if (/^[A-Za-z0-9+/]{43}=?$/.test(candidate)) {
      actualDigest = Buffer.from(candidate, "base64");
    } else {
      return false;
    }

    if (actualDigest.length !== expectedDigest.length) {
      return false;
    }
    return timingSafeEqual(actualDigest, expectedDigest);
  };
}

/**
 * Checks whether minimum SFTP host, username, and at least one allowed auth mechanism
 * (privateKeyPath, or password when `allowPasswordAuth !== false`) are present and not template placeholders.
 */
export function hasSftpConfig(
  auth: SftpAuthConfig,
  server?: string | Pick<SftpServerTarget, "host" | "sftpUsername">,
): boolean {
  const target = normalizeServerOverrides(server);
  const host = resolveSftpHost(auth, target.host);
  const username = resolveSftpUsername(auth, target.sftpUsername);

  if (!host || !username) {
    return false;
  }

  const allowPasswordAuth = auth.allowPasswordAuth ?? true;
  const hasKeyPath = !isPlaceholderOrEmpty(auth.privateKeyPath);
  const hasPassword = allowPasswordAuth && !isPlaceholderOrEmpty(auth.password);
  return hasKeyPath || hasPassword;
}

/**
 * Resolves SSH connection credentials for SFTP.
 * Prefers each server's own `host`, `sftpUsername`, `sftpPort`, and `sftpHostKeyFingerprint`
 * over global `.env` defaults. When `strictHostKey` is true, requires a pinned SHA-256
 * host key fingerprint. When `allowPasswordAuth` is false, disables `SFTP_PASSWORD` fallback.
 */
export async function resolveSftpConnectConfig(
  auth: SftpAuthConfig,
  server?: SftpServerOverrides,
  logger: Logger = defaultLogger,
): Promise<SftpConnectConfig> {
  const target = normalizeServerOverrides(server);
  const host = resolveSftpHost(auth, target.host);

  if (!host) {
    throw new Error(
      "SFTP host is not configured (set a valid server host in database or SFTP_HOST).",
    );
  }

  const username = resolveSftpUsername(auth, target.sftpUsername);
  if (!username) {
    throw new Error(
      "SFTP username is not configured (set server sftp_username or SFTP_USERNAME).",
    );
  }
  const port = resolveSftpPort(auth, target.sftpPort);

  const strictHostKey = auth.strictHostKey ?? true;
  const hostKeyFingerprint = resolveHostKeyFingerprint(
    auth,
    target.sftpHostKeyFingerprint,
    host,
  );
  if (strictHostKey && !hostKeyFingerprint) {
    throw new Error(
      `SFTP host key fingerprint is required for "${host}" when SFTP_STRICT_HOST_KEY is enabled.`,
    );
  }

  const hostPinConfig: Pick<SftpConnectConfig, "hostHash" | "hostVerifier"> =
    hostKeyFingerprint
      ? {
          hostHash: "sha256",
          hostVerifier: createHostKeyVerifier(hostKeyFingerprint),
        }
      : {};

  const allowPasswordAuth = auth.allowPasswordAuth ?? true;
  const password =
    allowPasswordAuth && !isPlaceholderOrEmpty(auth.password)
      ? auth.password!
      : undefined;
  const keyPath = !isPlaceholderOrEmpty(auth.privateKeyPath)
    ? auth.privateKeyPath!.trim()
    : undefined;

  if (keyPath) {
    try {
      const privateKey = await readFile(keyPath);
      return {
        host,
        port,
        username,
        privateKey,
        ...hostPinConfig,
      };
    } catch (err: unknown) {
      if (password !== undefined) {
        logger.warn("sftp_private_key_fallback_to_password", {
          privateKeyPath: keyPath,
          error: serializeError(err),
        });
        return {
          host,
          port,
          username,
          password,
          ...hostPinConfig,
        };
      }
      throw new Error(
        `Failed to read SFTP private key at "${keyPath}"${allowPasswordAuth ? " and no SFTP_PASSWORD fallback is configured" : " (password auth disabled)"}: ${serializeError(err).message}`,
        { cause: err },
      );
    }
  }

  if (password !== undefined) {
    return {
      host,
      port,
      username,
      password,
      ...hostPinConfig,
    };
  }

  throw new Error(
    allowPasswordAuth
      ? "SFTP authentication is not configured: set a readable SFTP_PRIVATE_KEY_PATH or SFTP_PASSWORD."
      : "SFTP key authentication is required (SFTP_ALLOW_PASSWORD_AUTH=false): set a readable SFTP_PRIVATE_KEY_PATH.",
  );
}

export function buildSsh2ConnectOptions(
  config: SftpConnectConfig,
): SftpConnectConfig & {
  readyTimeout: number;
  keepaliveInterval: number;
  keepaliveCountMax: number;
} {
  return {
    readyTimeout: SFTP_READY_TIMEOUT_MS,
    keepaliveInterval: SFTP_KEEPALIVE_INTERVAL_MS,
    keepaliveCountMax: SFTP_KEEPALIVE_COUNT_MAX,
    ...config,
  };
}

/**
 * Default adapter backed by `ssh2-sftp-client`.
 */
export function createSsh2SftpClient(): SftpClientLike {
  const client = new SftpClient("warfork-ranked-worker", {
    error: () => {},
    end: () => {},
    close: () => {},
  });

  return {
    connect: (config) => client.connect(buildSsh2ConnectOptions(config)),
    list: async (remoteDirPath) => {
      const entries = await client.list(remoteDirPath);
      return entries.map((entry) => ({
        name: entry.name,
        type: entry.type,
        size: entry.size,
        modifyTime: entry.modifyTime,
      }));
    },
    exists: (remotePath) => client.exists(remotePath),
    get: (remoteFilePath, maxBytes) => {
      if (maxBytes === undefined) {
        return client.get(remoteFilePath);
      }
      return new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let limitErr: Error | null = null;
        let settled = false;
        const finishResolve = (buf: Buffer): void => {
          if (settled) return;
          settled = true;
          resolve(buf);
        };
        const finishReject = (err: unknown): void => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        const sink = new Writable({
          write(chunk, _encoding, callback) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.byteLength;
            if (total > maxBytes) {
              limitErr = new Error(
                `Remote file "${remoteFilePath}" exceeds max size of ${maxBytes} bytes`,
              );
              callback(limitErr);
              return;
            }
            chunks.push(buf);
            callback();
          },
        });
        client
          .get(remoteFilePath, sink)
          .then(() => {
            if (limitErr) {
              finishReject(limitErr);
            } else {
              finishResolve(Buffer.concat(chunks, total));
            }
          })
          .catch((err) => {
            finishReject(limitErr ?? err);
          });
      });
    },
    mkdir: (remoteDirPath, recursive = true) =>
      client.mkdir(remoteDirPath, recursive),
    rename: (fromPath, toPath) => client.rename(fromPath, toPath),
    end: async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const endPromise = client.end();
      endPromise.catch(() => {});
      try {
        await Promise.race([
          endPromise,
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              try {
                client.client.destroy();
              } catch {
                // ignore destroy errors
              }
              resolve();
            }, SFTP_CLOSE_TIMEOUT_MS);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    },
    destroy: () => {
      try {
        client.client.destroy();
      } catch {
        // ignore destroy errors
      }
    },
  };
}

function isSafeRemoteFilename(name: string): boolean {
  if (!name || name.length > 255) {
    return false;
  }
  if (name.startsWith(".") || name.includes("..")) {
    return false;
  }
  if (/[/\\]/.test(name)) {
    return false;
  }
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code < 32 || code === 127) {
      return false;
    }
  }
  return true;
}

function normalizeRemoteBasePath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed === "/") {
    return "/";
  }
  return trimmed.replace(/\/+$/, "");
}

function toBuffer(data: Buffer | Uint8Array | string): Buffer {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (typeof data === "string") {
    return Buffer.from(data, "utf8");
  }
  return Buffer.from(data);
}

function toUtf8String(data: Buffer | Uint8Array | string): string {
  if (typeof data === "string") {
    return data;
  }
  return Buffer.from(data).toString("utf8");
}

/**
 * Verifies that a downloaded `.wfdz22` demo buffer is not empty and, when
 * gzip-framed (`0x1f 0x8b`, as written by Warfork's `gzopen`/`gzwrite`),
 * contains a complete, closed gzip stream (valid `Z_FINISH` deflate trailer +
 * 8-byte CRC32/ISIZE footer within `MAX_DEMO_DECOMPRESSED_BYTES`).
 * Prevents uploading truncated `.wfdz22` files while `match.stopAutorecord()`
 * has not yet closed the file at the end of postmatch intermission.
 */
export function isDemoBufferComplete(demoBuffer: Buffer): boolean {
  if (demoBuffer.byteLength === 0) {
    return false;
  }
  if (demoBuffer[0] === 0x1f) {
    if (demoBuffer.byteLength < 18 || demoBuffer[1] !== 0x8b) {
      return false;
    }
    try {
      gunzipSync(demoBuffer, {
        maxOutputLength: MAX_DEMO_DECOMPRESSED_BYTES,
      });
      return true;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Async streaming version of `isDemoBufferComplete` that avoids blocking the
 * Node.js event loop while validating large gzip-compressed `.wfdz22` demos.
 */
export async function isDemoBufferCompleteAsync(
  demoBuffer: Buffer,
): Promise<boolean> {
  if (demoBuffer.byteLength === 0) {
    return false;
  }
  if (demoBuffer[0] !== 0x1f) {
    return true;
  }
  if (demoBuffer.byteLength < 18 || demoBuffer[1] !== 0x8b) {
    return false;
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let outputBytes = 0;
    const gunzip = createGunzip();
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    gunzip.on("data", (chunk: Buffer) => {
      outputBytes += chunk.byteLength;
      if (outputBytes > MAX_DEMO_DECOMPRESSED_BYTES) {
        gunzip.destroy();
        finish(false);
      }
    });
    gunzip.on("error", () => finish(false));
    gunzip.on("end", () => finish(true));
    gunzip.end(demoBuffer);
  });
}

function extractMatchUuidFromFilename(filename: string): string {
  return filename.replace(/\.json$/i, "");
}

const EXISTING_MATCH_QUERY_CHUNK_SIZE = 500;

async function queryExistingMatches(
  db: Database,
  serverId: number,
  matchUuids: readonly string[],
  r2Enabled: boolean,
): Promise<Map<string, ExistingMatchRecord>> {
  if (matchUuids.length === 0) {
    return new Map();
  }
  const result = new Map<string, ExistingMatchRecord>();
  for (let i = 0; i < matchUuids.length; i += EXISTING_MATCH_QUERY_CHUNK_SIZE) {
    const chunk = matchUuids.slice(i, i + EXISTING_MATCH_QUERY_CHUNK_SIZE);
    const rows = await db
      .select({
        id: matches.id,
        matchUuid: matches.matchUuid,
        demoFilename: matches.demoFilename,
        demoR2Key: matches.demoR2Key,
        unrankedReason: matches.unrankedReason,
      })
      .from(matches)
      .where(
        and(eq(matches.serverId, serverId), inArray(matches.matchUuid, chunk)),
      );

    for (const row of rows) {
      result.set(row.matchUuid, {
        matchUuid: row.matchUuid,
        matchId: row.id,
        demoFilename: row.demoFilename,
        // Stored bot_present matches intentionally skip R2 demo uploads so they
        // should be treated as complete and not re-polled when archiveProcessed=false.
        // When R2 is enabled, a match that only has demo_filename (e.g. from the HTTP path)
        // still requires R2 upload & backfill of demo_r2_key.
        hasDemo:
          row.demoR2Key !== null ||
          row.unrankedReason === "bot_present" ||
          (!r2Enabled && row.demoFilename !== null),
      });
    }
  }
  return result;
}

async function queryClaimedDemoFilenames(
  db: Database,
  serverId: number,
  filenames: readonly string[],
): Promise<Set<string>> {
  if (filenames.length === 0) {
    return new Set();
  }
  const claimed = new Set<string>();
  for (let i = 0; i < filenames.length; i += EXISTING_MATCH_QUERY_CHUNK_SIZE) {
    const chunk = filenames.slice(i, i + EXISTING_MATCH_QUERY_CHUNK_SIZE);
    const rows = await db
      .select({ demoFilename: matches.demoFilename })
      .from(matches)
      .where(
        and(
          eq(matches.serverId, serverId),
          isNotNull(matches.demoFilename),
          inArray(matches.demoFilename, chunk),
        ),
      );
    for (const row of rows) {
      if (row.demoFilename !== null) {
        claimed.add(row.demoFilename);
      }
    }
  }
  return claimed;
}

async function attachMatchDemo(
  db: Database,
  serverId: number,
  matchId: number,
  demo: AttachMatchDemoInput,
): Promise<void> {
  const needsUpdateCond =
    demo.demoR2Key !== null
      ? or(isNull(matches.demoFilename), isNull(matches.demoR2Key))
      : isNull(matches.demoFilename);
  await db
    .update(matches)
    .set({
      demoFilename: demo.demoFilename,
      demoSizeBytes: demo.demoSizeBytes,
      demoR2Key: demo.demoR2Key,
    })
    .where(
      and(
        eq(matches.id, matchId),
        eq(matches.serverId, serverId),
        needsUpdateCond,
      ),
    );
}

/**
 * Polls a single game server over SFTP for `.wfdz22` demos and `matchlogs/*.json`
 * files, pairing stable demos, uploading to R2 when configured, ingesting into
 * PostgreSQL, and optionally archiving processed JSON files to `matchlogs/processed/`.
 *
 * In `dryRun: true` mode, strictly performs read-only listing and disconnects without
 * uploading to R2, writing to PostgreSQL, or modifying any remote files.
 */
export async function pollServerSftp(
  db: Database | null,
  server: SftpServerTarget,
  options: PollServerSftpOptions,
): Promise<PollServerSftpSummary> {
  const logger = options.logger ?? defaultLogger;
  const now = options.now ?? (() => Date.now());
  const minDemoStableAgeMs =
    options.minDemoStableAgeMs ?? DEFAULT_DEMO_MIN_STABLE_AGE_MS;
  const missingDemoGraceMs =
    options.missingDemoGraceMs ?? DEFAULT_MISSING_DEMO_GRACE_MS;
  const maxMatchAgeMs = options.maxMatchAgeMs ?? MAX_MATCH_AGE_MS;
  const demoObservationCache =
    options.demoObservationCache ?? new Map<string, DemoStabilityObservation>();
  const terminalDemoBackfillUuids =
    options.terminalDemoBackfillUuids ?? new Set<string>();
  const markTerminalDemoBackfill = (
    stemUuid: string,
    matchUuid: string,
  ): void => {
    terminalDemoBackfillUuids.add(stemUuid);
    if (matchUuid !== stemUuid) {
      terminalDemoBackfillUuids.add(matchUuid);
    }
    while (terminalDemoBackfillUuids.size > MAX_TRACKED_TERMINAL_DEMO_BACKFILLS) {
      const oldest = terminalDemoBackfillUuids.values().next().value;
      if (oldest === undefined) {
        break;
      }
      terminalDemoBackfillUuids.delete(oldest);
    }
  };
  const pollTimeoutMs =
    options.pollTimeoutMs ?? DEFAULT_SFTP_SERVER_POLL_TIMEOUT_MS;
  const operationTimeoutMs =
    options.operationTimeoutMs ?? SFTP_OPERATION_TIMEOUT_MS;
  const getTimeoutMs =
    options.getTimeoutMs ??
    (options.operationTimeoutMs !== undefined
      ? options.operationTimeoutMs
      : SFTP_GET_TIMEOUT_MS);
  const ingestFn = options.ingestMatchFn ?? ingestMatch;
  const sftpConfig = options.sftpConfig ?? {};

  if (options.signal?.aborted) {
    throw new SftpTimeoutError(
      `SFTP poll for "${server.slug}" aborted`,
      "SFTP_ABORTED",
    );
  }

  const basePath = normalizeRemoteBasePath(
    server.sftpBasePath?.trim() ||
      sftpConfig.basePath?.trim() ||
      DEFAULT_SFTP_BASE_PATH,
  );
  const demosDir = posix.join(basePath, "demos/server");
  const matchlogsDir = posix.join(basePath, "matchlogs");
  const processedDir = posix.join(matchlogsDir, "processed");
  const rejectedDir = posix.join(matchlogsDir, "rejected");

  const connectConfig = await resolveSftpConnectConfig(
    sftpConfig,
    server,
    logger,
  );

  const client = (options.createClient ?? createSsh2SftpClient)();
  let connected = false;
  let forceClosed = false;
  let abortedReason: Error | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();

  const forceCloseClient = (): void => {
    if (forceClosed) {
      return;
    }
    forceClosed = true;
    try {
      client.destroy?.();
    } catch (destroyErr: unknown) {
      logger.warn("sftp_destroy_error", {
        serverSlug: server.slug,
        error: serializeError(destroyErr),
      });
    }
    try {
      const endResult = client.end();
      Promise.resolve(endResult).catch((closeErr: unknown) => {
        logger.warn("sftp_disconnect_error", {
          serverSlug: server.slug,
          error: serializeError(closeErr),
        });
      });
    } catch (closeErr: unknown) {
      logger.warn("sftp_disconnect_error", {
        serverSlug: server.slug,
        error: serializeError(closeErr),
      });
    }
  };

  const triggerAbort = (reason: Error): void => {
    if (abortedReason !== null) {
      return;
    }
    abortedReason = reason;
    forceCloseClient();
    controller.abort(reason);
  };

  const checkNotAborted = (): void => {
    if (abortedReason !== null) {
      throw abortedReason;
    }
  };

  const onExternalAbort = (): void => {
    triggerAbort(
      new SftpTimeoutError(
        `SFTP poll for "${server.slug}" aborted during shutdown`,
        "SFTP_ABORTED",
      ),
    );
  };
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });

  const withOpTimeout = async <T>(
    opName: string,
    timeoutMs: number,
    fn: () => Promise<T>,
  ): Promise<T> => {
    checkNotAborted();
    let opTimer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const opAbortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        reject(
          abortedReason ??
            new SftpTimeoutError(
              `SFTP ${opName} for "${server.slug}" aborted`,
              "SFTP_ABORTED",
            ),
        );
      };
      if (controller.signal.aborted) {
        onAbort();
        return;
      }
      controller.signal.addEventListener("abort", onAbort, { once: true });
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        opTimer = setTimeout(() => {
          logger.error("sftp_operation_timeout", {
            serverSlug: server.slug,
            host: connectConfig.host,
            operation: opName,
            timeoutMs,
          });
          triggerAbort(
            new SftpTimeoutError(
              `SFTP ${opName} for "${server.slug}" timed out after ${timeoutMs}ms`,
              "SFTP_TIMEOUT",
            ),
          );
        }, timeoutMs);
        opTimer.unref?.();
      }
    });
    opAbortPromise.catch(() => {});

    const opPromise = fn();
    opPromise.catch(() => {});

    try {
      return await Promise.race([opPromise, opAbortPromise]);
    } finally {
      if (opTimer !== undefined) {
        clearTimeout(opTimer);
      }
      if (onAbort !== undefined) {
        controller.signal.removeEventListener("abort", onAbort);
      }
    }
  };

  const findExistingMatches = async (
    uuids: readonly string[],
  ): Promise<Map<string, ExistingMatchRecord>> => {
    if (uuids.length === 0) {
      return new Map();
    }
    if (options.findExistingMatchesFn) {
      return options.findExistingMatchesFn(uuids, server.id);
    }
    if (options.findExistingMatchUuidsFn) {
      const legacySet = await options.findExistingMatchUuidsFn(uuids, server.id);
      const mapped = new Map<string, ExistingMatchRecord>();
      for (const uuid of legacySet) {
        mapped.set(uuid, { matchUuid: uuid, matchId: 0, hasDemo: true });
      }
      return mapped;
    }
    if (!db) {
      return new Map();
    }
    return queryExistingMatches(db, server.id, uuids, options.r2Uploader.enabled);
  };

  const findClaimedDemos = async (
    filenames: readonly string[],
  ): Promise<Set<string>> => {
    if (filenames.length === 0) {
      return new Set();
    }
    if (options.findClaimedDemoFilenamesFn) {
      return options.findClaimedDemoFilenamesFn(server.id, filenames);
    }
    if (!db) {
      return new Set();
    }
    return queryClaimedDemoFilenames(db, server.id, filenames);
  };

  const attachDemoFn =
    options.attachMatchDemoFn ??
    (async (matchId: number, demo: AttachMatchDemoInput) => {
      if (!db) {
        throw new Error("Database connection is required for demo backfill.");
      }
      await attachMatchDemo(db, server.id, matchId, demo);
    });
  const maxProcessingRetries = Math.max(
    1,
    options.maxProcessingRetries ?? MAX_FILE_PROCESSING_RETRIES,
  );
  const failureCounts = options.failureCounts ?? new Map<string, number>();

  const deadlinePromise = new Promise<never>((_resolve, reject) => {
    const onDeadlineAbort = (): void => {
      reject(
        abortedReason ??
          new SftpTimeoutError(
            `SFTP poll for "${server.slug}" aborted`,
            "SFTP_ABORTED",
          ),
      );
    };
    if (controller.signal.aborted) {
      onDeadlineAbort();
      return;
    }
    controller.signal.addEventListener("abort", onDeadlineAbort, { once: true });
    if (Number.isFinite(pollTimeoutMs) && pollTimeoutMs > 0) {
      pollTimer = setTimeout(() => {
        logger.error("sftp_server_poll_timeout", {
          serverSlug: server.slug,
          host: connectConfig.host,
          timeoutMs: pollTimeoutMs,
        });
        triggerAbort(
          new SftpTimeoutError(
            `SFTP poll for "${server.slug}" timed out after ${pollTimeoutMs}ms`,
            "SFTP_TIMEOUT",
          ),
        );
      }, pollTimeoutMs);
      pollTimer.unref?.();
    }
  });
  deadlinePromise.catch(() => {});

  const runPoll = async (): Promise<PollServerSftpSummary> => {
    await withOpTimeout("connect", operationTimeoutMs, () =>
      client.connect(connectConfig),
    );
    connected = true;

    // 1. Check matchlogs/ first so the subsequent demos/server/ listing is at least as fresh as any written JSON
    const matchlogsExists = await withOpTimeout(
      "exists",
      operationTimeoutMs,
      () => client.exists(matchlogsDir),
    );
    const jsonMtimeByName = new Map<string, number>();
    const jsonSizeByName = new Map<string, number>();
    let jsonFiles: string[] = [];

    if (matchlogsExists === "d") {
      const matchlogEntries = await withOpTimeout(
        "list",
        operationTimeoutMs,
        () => client.list(matchlogsDir),
      );
      const jsonEntries = matchlogEntries.filter(
        (entry) =>
          entry.type === "-" &&
          entry.name.toLowerCase().endsWith(".json") &&
          isSafeRemoteFilename(entry.name),
      );
      for (const entry of jsonEntries) {
        if (typeof entry.modifyTime === "number" && Number.isFinite(entry.modifyTime)) {
          jsonMtimeByName.set(entry.name, entry.modifyTime);
        }
        if (typeof entry.size === "number" && Number.isFinite(entry.size)) {
          jsonSizeByName.set(entry.name, entry.size);
        }
      }
      jsonFiles = jsonEntries
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b));
    }

    // 2. List demos/server/*.wfdz22
    const demoCandidates: DemoFileCandidate[] = [];
    const demosDirExists = await withOpTimeout(
      "exists",
      operationTimeoutMs,
      () => client.exists(demosDir),
    );

    if (demosDirExists === "d") {
      const demoEntries = await withOpTimeout("list", operationTimeoutMs, () =>
        client.list(demosDir),
      );
      for (const entry of demoEntries) {
        if (
          entry.type === "-" &&
          entry.name.toLowerCase().endsWith(".wfdz22") &&
          isSafeRemoteFilename(entry.name)
        ) {
          demoCandidates.push({
            filename: entry.name,
            sizeBytes: entry.size,
            mtimeMs: entry.modifyTime,
          });
        }
      }
    } else {
      logger.info("sftp_demos_dir_missing", {
        serverSlug: server.slug,
        demosDir,
      });
    }

    const demoCandidateNames = new Set(demoCandidates.map((d) => d.filename));
    for (const cachedName of demoObservationCache.keys()) {
      if (!demoCandidateNames.has(cachedName)) {
        demoObservationCache.delete(cachedName);
      }
    }

    const latestDemos = [...demoCandidates]
      .sort((a, b) => {
        const mtimeDiff = (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0);
        if (mtimeDiff !== 0) {
          return mtimeDiff;
        }
        return b.filename.localeCompare(a.filename);
      })
      .slice(0, 5)
      .map((demo) => demo.filename);

    logger.info("sftp_demos_listed", {
      serverSlug: server.slug,
      demosDir,
      count: demoCandidates.length,
      latestDemos,
    });

    if (matchlogsExists !== "d") {
      logger.info("matchlogs_dir_missing", {
        serverSlug: server.slug,
        matchlogsDir,
        demosFound: demoCandidates.length,
      });

      return {
        serverSlug: server.slug,
        host: connectConfig.host,
        basePath,
        dryRun: options.dryRun,
        demosFound: demoCandidates.length,
        latestDemos,
        matchlogsDirExists: false,
        totalJsonFiles: 0,
        pendingJsonFiles: [],
        ingested: 0,
        skippedDuplicates: 0,
        skippedBots: 0,
        invalid: 0,
        deferred: 0,
        archived: 0,
        demosUploaded: 0,
        errors: 0,
      };
    }

    // 3. Identify pending matchlogs/*.json BEFORE applying MAX_FILES_PER_POLL
    // so already-handled files never starve new matches (especially when archiveProcessed=false).
    const candidateUuids = jsonFiles.map(extractMatchUuidFromFilename);
    const existingMatches = await findExistingMatches(candidateUuids);
    const alreadyCompleteFiles: string[] = [];
    const pendingJsonFiles: string[] = [];
    for (const filename of jsonFiles) {
      const stemUuid = extractMatchUuidFromFilename(filename);
      const existing = existingMatches.get(stemUuid);
      if (
        existing &&
        (existing.hasDemo || terminalDemoBackfillUuids.has(stemUuid))
      ) {
        alreadyCompleteFiles.push(filename);
      } else {
        pendingJsonFiles.push(filename);
      }
    }

    // 4. Dry-run mode: strictly read-only summary and immediate disconnect
    if (options.dryRun) {
      logger.info("sftp_dry_run_summary", {
        serverSlug: server.slug,
        host: connectConfig.host,
        basePath,
        demosFound: demoCandidates.length,
        latestDemos,
        matchlogsDirExists: true,
        totalJsonFiles: jsonFiles.length,
        pendingJsonFiles,
      });

      return {
        serverSlug: server.slug,
        host: connectConfig.host,
        basePath,
        dryRun: true,
        demosFound: demoCandidates.length,
        latestDemos,
        matchlogsDirExists: true,
        totalJsonFiles: jsonFiles.length,
        pendingJsonFiles,
        ingested: 0,
        skippedDuplicates: jsonFiles.length - pendingJsonFiles.length,
        skippedBots: 0,
        invalid: 0,
        deferred: 0,
        archived: 0,
        demosUploaded: 0,
        errors: 0,
      };
    }

    if (!db && !options.ingestMatchFn) {
      throw new Error("Database connection is required for live SFTP ingestion.");
    }

    // 5. Live ingestion loop
    let ingested = 0;
    let skippedDuplicates = 0;
    let skippedBots = 0;
    let invalid = 0;
    let deferred = 0;
    let archived = 0;
    let demosUploaded = 0;
    let errors = 0;
    let processedDirEnsured = false;
    let rejectedDirEnsured = false;

    const archiveJsonFile = async (filename: string): Promise<void> => {
      checkNotAborted();
      if (!processedDirEnsured) {
        const processedExists = await withOpTimeout(
          "exists",
          operationTimeoutMs,
          () => client.exists(processedDir),
        );
        if (processedExists !== "d") {
          await withOpTimeout("mkdir", operationTimeoutMs, () =>
            client.mkdir(processedDir, true),
          );
        }
        processedDirEnsured = true;
      }

      const fromPath = posix.join(matchlogsDir, filename);
      const toPath = posix.join(processedDir, filename);
      await withOpTimeout("rename", operationTimeoutMs, () =>
        client.rename(fromPath, toPath),
      );
      archived += 1;

      logger.info("sftp_match_archived", {
        serverSlug: server.slug,
        filename,
        destination: toPath,
      });
    };

    const quarantineRejectedFile = async (
      filename: string,
      reason: string,
    ): Promise<void> => {
      checkNotAborted();
      if (!rejectedDirEnsured) {
        const rejectedExists = await withOpTimeout(
          "exists",
          operationTimeoutMs,
          () => client.exists(rejectedDir),
        );
        if (rejectedExists !== "d") {
          await withOpTimeout("mkdir", operationTimeoutMs, () =>
            client.mkdir(rejectedDir, true),
          );
        }
        rejectedDirEnsured = true;
      }

      const fromPath = posix.join(matchlogsDir, filename);
      const toPath = posix.join(rejectedDir, filename);
      await withOpTimeout("rename", operationTimeoutMs, () =>
        client.rename(fromPath, toPath),
      );

      logger.warn("sftp_match_quarantined", {
        serverSlug: server.slug,
        filename,
        reason,
        destination: toPath,
      });
    };

    const claimedDemoFilenames = await findClaimedDemos(
      demoCandidates.map((d) => d.filename),
    );

    const uploadMatchedDemo = async (
      filename: string,
      parsedMatch: {
        matchUuid: string;
        gametype: string;
        startedAt: string;
        teams: readonly {
          players: readonly { steamId: string | null; rawName: string }[];
        }[];
      },
      matchedDemo: DemoFileCandidate,
    ): Promise<{
      r2Key: string | null;
      demoBuffer: Buffer | null;
      demoSizeBytes: number | null;
      oversized: boolean;
      incompleteGzip: boolean;
    }> => {
      const participants = parsedMatch.teams.flatMap((t) =>
        t.players.map((p) => ({ steamId: p.steamId, rawName: p.rawName })),
      );
      const useNeutralKey = options.shouldUseNeutralDemoKeyFn
        ? await options.shouldUseNeutralDemoKeyFn({
            participants,
            demoFilename: matchedDemo.filename,
          })
        : db
          ? await shouldUseNeutralDemoKey(db, {
              participants,
              demoFilename: matchedDemo.filename,
            })
          : false;

      if (options.r2Uploader.enabled) {
        if (
          matchedDemo.sizeBytes != null &&
          matchedDemo.sizeBytes > MAX_DEMO_BYTES
        ) {
          logger.error("sftp_demo_oversized_skipping_upload", {
            serverSlug: server.slug,
            filename,
            demoFilename: matchedDemo.filename,
            sizeBytes: matchedDemo.sizeBytes,
            maxBytes: MAX_DEMO_BYTES,
          });
          return {
            r2Key: null,
            demoBuffer: null,
            demoSizeBytes: null,
            oversized: true,
            incompleteGzip: false,
          };
        }

        const remoteDemoPath = posix.join(demosDir, matchedDemo.filename);
        let rawDemo: Buffer | Uint8Array | string;
        try {
          rawDemo = await withOpTimeout("get", getTimeoutMs, () =>
            client.get(remoteDemoPath, MAX_DEMO_BYTES),
          );
        } catch (getErr: unknown) {
          if (
            getErr instanceof Error &&
            getErr.message.includes("exceeds max size")
          ) {
            logger.error("sftp_demo_oversized_skipping_upload", {
              serverSlug: server.slug,
              filename,
              demoFilename: matchedDemo.filename,
              maxBytes: MAX_DEMO_BYTES,
            });
            return {
              r2Key: null,
              demoBuffer: null,
              demoSizeBytes: null,
              oversized: true,
              incompleteGzip: false,
            };
          }
          throw getErr;
        }
        const demoBuffer = toBuffer(rawDemo);

        if (demoBuffer.byteLength > MAX_DEMO_BYTES) {
          logger.error("sftp_demo_oversized_skipping_upload", {
            serverSlug: server.slug,
            filename,
            demoFilename: matchedDemo.filename,
            sizeBytes: demoBuffer.byteLength,
            maxBytes: MAX_DEMO_BYTES,
          });
          return {
            r2Key: null,
            demoBuffer: null,
            demoSizeBytes: null,
            oversized: true,
            incompleteGzip: false,
          };
        }

        if (!(await isDemoBufferCompleteAsync(demoBuffer))) {
          return {
            r2Key: null,
            demoBuffer: null,
            demoSizeBytes: null,
            oversized: false,
            incompleteGzip: true,
          };
        }

        const uploadedKey = await options.r2Uploader.uploadDemo({
          gametype: parsedMatch.gametype,
          startedAt: parsedMatch.startedAt,
          demoFilename: matchedDemo.filename,
          serverSlug: server.slug,
          ...(useNeutralKey ? { matchUuid: parsedMatch.matchUuid } : {}),
          body: demoBuffer,
        });

        if (uploadedKey !== null) {
          demosUploaded += 1;
        }
        return {
          r2Key: uploadedKey,
          demoBuffer,
          demoSizeBytes: demoBuffer.byteLength,
          oversized: false,
          incompleteGzip: false,
        };
      }

      // Invoke no-op uploader without downloading demo bytes over SFTP
      const r2Key = await options.r2Uploader.uploadDemo({
        gametype: parsedMatch.gametype,
        startedAt: parsedMatch.startedAt,
        demoFilename: matchedDemo.filename,
        serverSlug: server.slug,
        ...(useNeutralKey ? { matchUuid: parsedMatch.matchUuid } : {}),
        body: Buffer.alloc(0),
      });
      return {
        r2Key,
        demoBuffer: null,
        demoSizeBytes: matchedDemo.sizeBytes ?? null,
        oversized: false,
        incompleteGzip: false,
      };
    };

    // Handle already-complete duplicates first (bounded archiving when archiveProcessed=true)
    const completeArchiveCap = options.archiveProcessed
      ? Math.min(alreadyCompleteFiles.length, MAX_FILES_PER_POLL)
      : 0;
    for (let idx = 0; idx < alreadyCompleteFiles.length; idx++) {
      const filename = alreadyCompleteFiles[idx]!;
      const stemUuid = extractMatchUuidFromFilename(filename);
      skippedDuplicates += 1;
      failureCounts.delete(filename);
      logger.info("sftp_match_skipped_duplicate", {
        serverSlug: server.slug,
        filename,
        matchUuid: stemUuid,
        source: "prefilter",
      });
      if (idx < completeArchiveCap) {
        try {
          await archiveJsonFile(filename);
        } catch (err: unknown) {
          if (abortedReason !== null || err instanceof SftpTimeoutError) {
            throw abortedReason ?? err;
          }
          errors += 1;
          logger.error("sftp_match_processing_error", {
            serverSlug: server.slug,
            filename,
            error: serializeError(err),
          });
        }
      }
    }

    // Cap pending files by selecting newest-first (so stuck/deferred old files never starve new matches),
    // then process the selected batch oldest-first for chronological rating order.
    let filesToProcess = pendingJsonFiles;
    if (pendingJsonFiles.length > MAX_FILES_PER_POLL) {
      logger.warn("sftp_poll_batch_capped", {
        serverSlug: server.slug,
        totalFound: pendingJsonFiles.length,
        cap: MAX_FILES_PER_POLL,
      });
      filesToProcess = [...pendingJsonFiles]
        .sort((a, b) => {
          const mtimeDiff =
            (jsonMtimeByName.get(b) ?? 0) - (jsonMtimeByName.get(a) ?? 0);
          if (mtimeDiff !== 0) {
            return mtimeDiff;
          }
          return b.localeCompare(a);
        })
        .slice(0, MAX_FILES_PER_POLL)
        .sort((a, b) => a.localeCompare(b));
    }

    for (const filename of filesToProcess) {
      checkNotAborted();
      let uploadedDemoR2KeyForCleanup: string | null = null;
      try {
        const stemUuid = extractMatchUuidFromFilename(filename);
        let existingRecord = existingMatches.get(stemUuid);

        const declaredSize = jsonSizeByName.get(filename);
        if (declaredSize !== undefined && declaredSize > MAX_MATCHLOG_BYTES) {
          invalid += 1;
          logger.error("sftp_invalid_match_log", {
            serverSlug: server.slug,
            filename,
            stage: "size_limit",
            sizeBytes: declaredSize,
            maxBytes: MAX_MATCHLOG_BYTES,
          });
          await quarantineRejectedFile(filename, "oversized_json_entry");
          failureCounts.delete(filename);
          continue;
        }

        const remoteJsonPath = posix.join(matchlogsDir, filename);
        let rawBytes: Buffer | Uint8Array | string;
        try {
          rawBytes = await withOpTimeout("get", getTimeoutMs, () =>
            client.get(remoteJsonPath, MAX_MATCHLOG_BYTES),
          );
        } catch (getErr: unknown) {
          if (
            getErr instanceof Error &&
            getErr.message.includes("exceeds max size")
          ) {
            invalid += 1;
            logger.error("sftp_invalid_match_log", {
              serverSlug: server.slug,
              filename,
              stage: "size_limit",
              maxBytes: MAX_MATCHLOG_BYTES,
            });
            await quarantineRejectedFile(filename, "oversized_json_payload");
            failureCounts.delete(filename);
            continue;
          }
          throw getErr;
        }
        const rawBuffer = toBuffer(rawBytes);
        if (rawBuffer.byteLength > MAX_MATCHLOG_BYTES) {
          invalid += 1;
          logger.error("sftp_invalid_match_log", {
            serverSlug: server.slug,
            filename,
            stage: "size_limit",
            sizeBytes: rawBuffer.byteLength,
            maxBytes: MAX_MATCHLOG_BYTES,
          });
          await quarantineRejectedFile(filename, "oversized_json_payload");
          failureCounts.delete(filename);
          continue;
        }
        const rawText = toUtf8String(rawBuffer);

        let rawPayload: unknown;
        try {
          rawPayload = JSON.parse(rawText);
        } catch (parseErr: unknown) {
          invalid += 1;
          logger.error("sftp_invalid_match_log", {
            serverSlug: server.slug,
            filename,
            stage: "json_parse",
            error: serializeError(parseErr),
          });
          await quarantineRejectedFile(filename, "json_parse");
          failureCounts.delete(filename);
          continue;
        }

        const validation = matchLogSchema.safeParse(rawPayload);
        if (!validation.success) {
          invalid += 1;
          logger.error("sftp_invalid_match_log", {
            serverSlug: server.slug,
            filename,
            stage: "schema_validation",
            issues: validation.error.issues.map((issue) => ({
              path: issue.path.join("."),
              message: issue.message,
            })),
          });
          await quarantineRejectedFile(filename, "schema_validation");
          failureCounts.delete(filename);
          continue;
        }

        const parsedMatch = validation.data;

        if (parsedMatch.serverSlug !== server.slug) {
          invalid += 1;
          logger.error("sftp_server_slug_mismatch", {
            serverSlug: server.slug,
            payloadServerSlug: parsedMatch.serverSlug,
            filename,
            matchUuid: parsedMatch.matchUuid,
          });
          await quarantineRejectedFile(filename, "server_slug_mismatch");
          failureCounts.delete(filename);
          continue;
        }

        const parsedEndedMs = Date.parse(parsedMatch.endedAt);
        if (
          Number.isFinite(parsedEndedMs) &&
          parsedEndedMs > now() + MAX_FUTURE_SKEW_MS
        ) {
          invalid += 1;
          logger.error("sftp_match_future_timestamp", {
            serverSlug: server.slug,
            filename,
            matchUuid: parsedMatch.matchUuid,
            endedAt: parsedMatch.endedAt,
          });
          await quarantineRejectedFile(filename, "future_timestamp");
          failureCounts.delete(filename);
          continue;
        }

        if (
          Number.isFinite(parsedEndedMs) &&
          Number.isFinite(maxMatchAgeMs) &&
          maxMatchAgeMs > 0 &&
          parsedEndedMs < now() - maxMatchAgeMs
        ) {
          invalid += 1;
          logger.error("sftp_match_too_old", {
            serverSlug: server.slug,
            filename,
            matchUuid: parsedMatch.matchUuid,
            endedAt: parsedMatch.endedAt,
            maxMatchAgeMs,
          });
          await quarantineRejectedFile(filename, "too_old");
          failureCounts.delete(filename);
          continue;
        }

        // If JSON matchUuid differs from filename stem, check DB before downloading/uploading demo
        if (!existingRecord && parsedMatch.matchUuid !== stemUuid) {
          const foundByPayload = await findExistingMatches([
            parsedMatch.matchUuid,
          ]);
          existingRecord = foundByPayload.get(parsedMatch.matchUuid);
          if (existingRecord) {
            existingMatches.set(parsedMatch.matchUuid, existingRecord);
          }
          if (
            existingRecord &&
            (existingRecord.hasDemo ||
              terminalDemoBackfillUuids.has(parsedMatch.matchUuid))
          ) {
            skippedDuplicates += 1;
            failureCounts.delete(filename);
            logger.info("sftp_match_skipped_duplicate", {
              serverSlug: server.slug,
              filename,
              matchUuid: parsedMatch.matchUuid,
              source: "payload_check",
            });

            if (options.archiveProcessed) {
              await archiveJsonFile(filename);
            }
            continue;
          }
        }

        const isBotMatch = hasBotParticipant(parsedMatch);
        const isNonStandardTimelimitDuel = !isTrackedDuelTimelimit(parsedMatch);
        const skipDemoUpload = isBotMatch || isNonStandardTimelimitDuel;
        const ownedDemoFilename = existingRecord?.demoFilename ?? null;
        const availableDemoCandidates = demoCandidates.filter(
          (candidate) =>
            !claimedDemoFilenames.has(candidate.filename) ||
            (ownedDemoFilename !== null &&
              candidate.filename === ownedDemoFilename),
        );
        const matchedDemo = skipDemoUpload
          ? null
          : matchDemoFile(parsedMatch, availableDemoCandidates);

        if (!skipDemoUpload) {
          if (matchedDemo === null) {
            const jsonMtimeMs = jsonMtimeByName.get(filename);
            const parsedEndedAtMs = Date.parse(parsedMatch.endedAt);
            const referenceMs =
              typeof jsonMtimeMs === "number" &&
              Number.isFinite(jsonMtimeMs) &&
              jsonMtimeMs > 0
                ? jsonMtimeMs
                : parsedEndedAtMs;
            const ageMs = now() - referenceMs;
            if (
              missingDemoGraceMs > 0 &&
              Number.isFinite(referenceMs) &&
              ageMs < missingDemoGraceMs &&
              ageMs > -300_000
            ) {
              deferred += 1;
              logger.info("sftp_demo_missing_deferring", {
                serverSlug: server.slug,
                filename,
                matchUuid: parsedMatch.matchUuid,
                referenceMs,
                ageMs,
                missingDemoGraceMs,
              });
              continue;
            }
          } else if (
            matchedDemo.mtimeMs != null ||
            matchedDemo.sizeBytes != null
          ) {
            if (
              !isDemoCandidateStable(
                matchedDemo,
                now(),
                demoObservationCache,
                minDemoStableAgeMs,
              )
            ) {
              deferred += 1;
              logger.info("sftp_demo_unstable_deferring", {
                serverSlug: server.slug,
                filename,
                matchUuid: parsedMatch.matchUuid,
                demoFilename: matchedDemo.filename,
                mtimeMs: matchedDemo.mtimeMs,
                sizeBytes: matchedDemo.sizeBytes,
                minDemoStableAgeMs,
              });
              continue;
            }
          }
        }

        let demoR2Key: string | null = null;
        let uploadedDemoBuffer: Buffer | null = null;
        let resolvedDemoFilename: string | null = matchedDemo?.filename ?? null;
        let resolvedDemoSizeBytes: number | null =
          matchedDemo?.sizeBytes ?? null;
        let demoOversized = false;
        let r2UploadFailed = false;

        if (matchedDemo !== null) {
          checkNotAborted();
          try {
            const uploaded = await uploadMatchedDemo(
              filename,
              parsedMatch,
              matchedDemo,
            );
            if (uploaded.incompleteGzip) {
              const demoRefMs =
                matchedDemo.mtimeMs ?? Date.parse(parsedMatch.endedAt);
              const demoAgeMs = Number.isFinite(demoRefMs)
                ? now() - demoRefMs
                : 0;
              const gzipKey = `gzip:${filename}`;
              const gzipRetries = (failureCounts.get(gzipKey) ?? 0) + 1;
              failureCounts.set(gzipKey, gzipRetries);
              const graceExceeded =
                missingDemoGraceMs > 0 && demoAgeMs >= missingDemoGraceMs * 4;
              if (gzipRetries >= maxProcessingRetries && graceExceeded) {
                failureCounts.delete(gzipKey);
                demoOversized = true;
                resolvedDemoFilename = null;
                resolvedDemoSizeBytes = null;
                logger.warn("sftp_demo_corrupt_gzip_giving_up", {
                  serverSlug: server.slug,
                  filename,
                  matchUuid: parsedMatch.matchUuid,
                  demoFilename: matchedDemo.filename,
                  retries: gzipRetries,
                });
              } else {
                deferred += 1;
                logger.info("sftp_demo_incomplete_gzip_deferring", {
                  serverSlug: server.slug,
                  filename,
                  matchUuid: parsedMatch.matchUuid,
                  demoFilename: matchedDemo.filename,
                  retries: gzipRetries,
                });
                continue;
              }
            }
            failureCounts.delete(`gzip:${filename}`);
            demoR2Key = uploaded.r2Key;
            uploadedDemoR2KeyForCleanup = uploaded.r2Key;
            uploadedDemoBuffer = uploaded.demoBuffer;
            resolvedDemoSizeBytes = uploaded.demoSizeBytes;
            demoOversized = demoOversized || uploaded.oversized;
            if (demoOversized) {
              resolvedDemoFilename = null;
              resolvedDemoSizeBytes = null;
            }
          } catch (uploadErr: unknown) {
            if (
              abortedReason !== null ||
              uploadErr instanceof SftpTimeoutError
            ) {
              throw abortedReason ?? uploadErr;
            }
            // Decouple R2 outages from rating ingestion: ingest match without demo and retry demo backfill on a later poll.
            r2UploadFailed = true;
            errors += 1;
            resolvedDemoFilename = null;
            resolvedDemoSizeBytes = null;
            demoR2Key = null;
            logger.error("sftp_demo_r2_upload_failed", {
              serverSlug: server.slug,
              filename,
              matchUuid: parsedMatch.matchUuid,
              demoFilename: matchedDemo.filename,
              existingMatch: Boolean(existingRecord),
              error: serializeError(uploadErr),
            });
          }
        }

        const triggerDemoAttachedHook = async (matchId: number): Promise<void> => {
          if (!options.onDemoAttachedFn || demoR2Key === null) {
            return;
          }
          try {
            await options.onDemoAttachedFn({
              matchId,
              demoR2Key,
              demoBuffer: uploadedDemoBuffer,
            });
          } catch (hookErr: unknown) {
            logger.error("sftp_clip_ingest_hook_error", {
              serverSlug: server.slug,
              matchId,
              demoR2Key,
              error: serializeError(hookErr),
            });
          }
        };

        if (existingRecord && !existingRecord.hasDemo) {
          checkNotAborted();
          if (r2UploadFailed) {
            // Defer backfill until R2 recovers without archiving or counting toward quarantine retries
            deferred += 1;
            continue;
          }
          skippedDuplicates += 1;
          if (matchedDemo !== null && !demoOversized && resolvedDemoFilename !== null) {
            await attachDemoFn(
              existingRecord.matchId,
              {
                demoFilename: resolvedDemoFilename,
                demoSizeBytes: resolvedDemoSizeBytes,
                demoR2Key,
              },
              server.id,
            );
            uploadedDemoR2KeyForCleanup = null;
            claimedDemoFilenames.add(resolvedDemoFilename);
            existingRecord.hasDemo =
              demoR2Key !== null || !options.r2Uploader.enabled;
            existingRecord.demoFilename = resolvedDemoFilename;
            logger.info("sftp_match_demo_backfilled", {
              serverSlug: server.slug,
              filename,
              matchUuid: parsedMatch.matchUuid,
              matchId: existingRecord.matchId,
              demoFilename: resolvedDemoFilename,
              demoR2Key,
            });
            if (parsedMatch.clips.length > 0) {
              await triggerDemoAttachedHook(existingRecord.matchId);
            }
          } else if (!demoOversized) {
            logger.info("sftp_match_demo_backfill_expired", {
              serverSlug: server.slug,
              filename,
              matchUuid: parsedMatch.matchUuid,
              matchId: existingRecord.matchId,
            });
          }

          if (demoOversized || matchedDemo === null) {
            markTerminalDemoBackfill(stemUuid, parsedMatch.matchUuid);
          }

          failureCounts.delete(filename);
          if (options.archiveProcessed) {
            await archiveJsonFile(filename);
          }
          continue;
        }

        checkNotAborted();
        const ingestResult = await ingestFn(db as Database, parsedMatch, {
          demoFilename: resolvedDemoFilename,
          demoSizeBytes: resolvedDemoSizeBytes,
          demoR2Key,
          logger,
        });
        if (ingestResult.status === "ingested") {
          uploadedDemoR2KeyForCleanup = null;
        }

        if (
          ingestResult.status === "skipped_bot" ||
          ingestResult.status === "skipped_non_standard_timelimit"
        ) {
          if (
            uploadedDemoR2KeyForCleanup !== null &&
            options.r2Uploader.deleteObject
          ) {
            await options.r2Uploader
              .deleteObject(uploadedDemoR2KeyForCleanup)
              .catch(() => {});
            uploadedDemoR2KeyForCleanup = null;
          }
          if (ingestResult.status === "skipped_bot") {
            skippedBots += 1;
          }
          logger.info(
            ingestResult.status === "skipped_bot"
              ? "sftp_match_skipped_bot"
              : "sftp_match_skipped_non_standard_timelimit",
            {
              serverSlug: server.slug,
              filename,
              matchUuid: ingestResult.matchUuid,
              source: "ingest",
            },
          );
        } else {
          if (resolvedDemoFilename !== null && !demoOversized && !r2UploadFailed) {
            claimedDemoFilenames.add(resolvedDemoFilename);
          }
          const completedDemo =
            !r2UploadFailed &&
            !demoOversized &&
            ((ingestResult.status === "ingested" &&
              (demoR2Key !== null ||
                ingestResult.unrankedReason === "bot_present" ||
                (!options.r2Uploader.enabled &&
                  ingestResult.demoFilename !== null))) ||
              ingestResult.status === "skipped_duplicate");
          existingMatches.set(parsedMatch.matchUuid, {
            matchUuid: parsedMatch.matchUuid,
            matchId: ingestResult.matchId,
            demoFilename:
              ingestResult.status === "ingested"
                ? ingestResult.demoFilename
                : resolvedDemoFilename,
            hasDemo: completedDemo,
          });

          if (ingestResult.status === "ingested") {
            ingested += 1;
            if (
              ingestResult.hasUnsyncedSteamCountry &&
              options.onUnsyncedSteamPlayers
            ) {
              try {
                options.onUnsyncedSteamPlayers();
              } catch (triggerErr: unknown) {
                logger.error("sftp_steam_country_trigger_error", {
                  serverSlug: server.slug,
                  matchId: ingestResult.matchId,
                  error: serializeError(triggerErr),
                });
              }
            }
            logger.info("sftp_match_ingested", {
              serverSlug: server.slug,
              filename,
              matchUuid: ingestResult.matchUuid,
              matchId: ingestResult.matchId,
              isRanked: ingestResult.isRanked,
              unrankedReason: ingestResult.unrankedReason,
              demoFilename: ingestResult.demoFilename,
              demoR2Key,
              ...(r2UploadFailed ? { r2UploadDeferred: true } : {}),
              ...(ingestResult.outOfOrderReplayed
                ? { outOfOrderReplayed: true }
                : {}),
            });
            if (parsedMatch.clips.length > 0) {
              await triggerDemoAttachedHook(ingestResult.matchId);
            }
          } else {
            skippedDuplicates += 1;
            if (
              matchedDemo !== null &&
              !demoOversized &&
              !r2UploadFailed &&
              resolvedDemoFilename !== null
            ) {
              await attachDemoFn(
                ingestResult.matchId,
                {
                  demoFilename: resolvedDemoFilename,
                  demoSizeBytes: resolvedDemoSizeBytes,
                  demoR2Key,
                },
                server.id,
              );
              uploadedDemoR2KeyForCleanup = null;
              logger.info("sftp_match_demo_backfilled_on_duplicate", {
                serverSlug: server.slug,
                filename,
                matchUuid: ingestResult.matchUuid,
                matchId: ingestResult.matchId,
                demoFilename: resolvedDemoFilename,
                demoR2Key,
              });
              if (parsedMatch.clips.length > 0) {
                await triggerDemoAttachedHook(ingestResult.matchId);
              }
            } else {
              logger.info("sftp_match_skipped_duplicate", {
                serverSlug: server.slug,
                filename,
                matchUuid: ingestResult.matchUuid,
                matchId: ingestResult.matchId,
                source: "ingest",
              });
            }
          }
        }

        failureCounts.delete(filename);
        if (
          !r2UploadFailed &&
          ingestResult.status !== "skipped_bot" &&
          ingestResult.status !== "skipped_non_standard_timelimit" &&
          (demoOversized || (matchedDemo === null && !skipDemoUpload))
        ) {
          markTerminalDemoBackfill(stemUuid, parsedMatch.matchUuid);
        }
        if (options.archiveProcessed && !r2UploadFailed) {
          await archiveJsonFile(filename);
        }
      } catch (err: unknown) {
        if (
          uploadedDemoR2KeyForCleanup !== null &&
          options.r2Uploader.deleteObject
        ) {
          await options.r2Uploader
            .deleteObject(uploadedDemoR2KeyForCleanup)
            .catch(() => {});
        }
        if (abortedReason !== null || err instanceof SftpTimeoutError) {
          throw abortedReason ?? err;
        }
        errors += 1;
        const attempts = (failureCounts.get(filename) ?? 0) + 1;
        failureCounts.set(filename, attempts);
        logger.error("sftp_match_processing_error", {
          serverSlug: server.slug,
          filename,
          attempts,
          maxRetries: maxProcessingRetries,
          error: serializeError(err),
        });
        if (attempts >= maxProcessingRetries) {
          try {
            await quarantineRejectedFile(filename, "max_retries_exceeded");
            failureCounts.delete(filename);
            logger.warn("sftp_match_quarantined_after_retries", {
              serverSlug: server.slug,
              filename,
              attempts,
            });
          } catch (quarantineErr: unknown) {
            if (
              abortedReason !== null ||
              quarantineErr instanceof SftpTimeoutError
            ) {
              throw abortedReason ?? quarantineErr;
            }
            logger.error("sftp_match_quarantine_failed", {
              serverSlug: server.slug,
              filename,
              attempts,
              error: serializeError(quarantineErr),
            });
          }
        }
      }
    }

    return {
      serverSlug: server.slug,
      host: connectConfig.host,
      basePath,
      dryRun: false,
      demosFound: demoCandidates.length,
      latestDemos,
      matchlogsDirExists: true,
      totalJsonFiles: jsonFiles.length,
      pendingJsonFiles,
      ingested,
      skippedDuplicates,
      skippedBots,
      invalid,
      deferred,
      archived,
      demosUploaded,
      errors,
    };
  };

  try {
    const pollPromise = runPoll();
    pollPromise.catch(() => {});
    return await Promise.race([pollPromise, deadlinePromise]);
  } finally {
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
    }
    options.signal?.removeEventListener("abort", onExternalAbort);
    if (connected && !forceClosed) {
      forceClosed = true;
      try {
        await client.end();
      } catch (closeErr: unknown) {
        logger.warn("sftp_disconnect_error", {
          serverSlug: server.slug,
          error: serializeError(closeErr),
        });
      }
    }
  }
}
