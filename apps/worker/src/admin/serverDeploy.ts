import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, posix, resolve } from "node:path";
import SftpClient from "ssh2-sftp-client";
import { and, eq, inArray } from "drizzle-orm";
import { maps, type Database, type Server } from "@warfork-ranked/db";
import { DEFAULT_SFTP_BASE_PATH } from "../env.js";
import { defaultLogger, serializeError, type Logger } from "../logger.js";
import {
  buildSsh2ConnectOptions,
  createHostKeyVerifier,
  resolveSftpConnectConfig,
  SFTP_CLOSE_TIMEOUT_MS,
  type SftpAuthConfig,
  type SftpConnectConfig,
} from "../sftp/poller.js";
import type { R2FullUploader } from "../storage/r2.js";
import { queryServerStatus, type UdpServerQueryResult } from "../udp/query.js";
import { executeServerRcon, type ServerControlResult } from "./rconControl.js";

const ALLOWED_GAMETYPE_VARIANTS = new Set(["duel_ranked"]);
const SAFE_CFG_FILENAME_REGEX = /^[A-Za-z0-9._-]+\.cfg$/;

export interface SftpDeployClientLike {
  connect(config: SftpConnectConfig): Promise<unknown>;
  mkdir(remoteDirPath: string, recursive?: boolean): Promise<unknown>;
  put(input: Buffer, remotePath: string): Promise<unknown>;
  stat(remotePath: string): Promise<{ size: number }>;
  rename(fromPath: string, toPath: string): Promise<unknown>;
  delete(remotePath: string, notFoundOK?: boolean): Promise<unknown>;
  end(): Promise<unknown>;
}

export function createDeploySftpClient(): SftpDeployClientLike {
  const client = new SftpClient("warfork-ranked-deploy", {
    error: () => {},
    end: () => {},
    close: () => {},
  });
  return {
    connect: (config) => client.connect(buildSsh2ConnectOptions(config)),
    mkdir: (remoteDirPath, recursive = true) =>
      client.mkdir(remoteDirPath, recursive),
    put: (input, remotePath) => client.put(input, remotePath),
    stat: async (remotePath) => {
      const stats = await client.stat(remotePath);
      return { size: stats.size };
    },
    rename: (fromPath, toPath) => client.rename(fromPath, toPath),
    delete: (remotePath, notFoundOK = true) =>
      client.delete(remotePath, notFoundOK),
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
  };
}

/**
 * Normalizes a SHA-256 host key digest from `ssh2` (`hostHash: "sha256"`)
 * into canonical OpenSSH `SHA256:<base64>` format (without trailing `=`).
 */
export function formatSha256Fingerprint(hashedKey: string): string | null {
  const candidate = hashedKey.trim();
  if (/^[0-9a-f]{64}$/i.test(candidate)) {
    const b64 = Buffer.from(candidate, "hex")
      .toString("base64")
      .replace(/=+$/, "");
    return `SHA256:${b64}`;
  }
  if (candidate.startsWith("SHA256:")) {
    const b64 = candidate.slice("SHA256:".length).replace(/=+$/, "");
    if (/^[A-Za-z0-9+/]{43}$/.test(b64)) {
      return `SHA256:${b64}`;
    }
    return null;
  }
  if (/^[A-Za-z0-9+/]{43}=?$/.test(candidate)) {
    return `SHA256:${candidate.replace(/=+$/, "")}`;
  }
  return null;
}

export interface ServerConnectionTestResult {
  serverSlug: string;
  udp: UdpServerQueryResult;
  sftp: {
    ok: boolean;
    pinned: boolean;
    matched: boolean;
    presentedFingerprint: string | null;
    expectedFingerprint: string | null;
    message: string;
  };
}

export interface TestServerConnectionOptions {
  queryUdpFn?: typeof queryServerStatus;
  createDeployClient?: () => SftpDeployClientLike;
  logger?: Logger;
}

/**
 * Probes a server's UDP `getstatus` and SFTP SSH handshake.
 * If `sftpHostKeyFingerprint` is not yet pinned on the server row, captures and
 * surfaces the presented `SHA256:...` fingerprint without performing any SFTP file ops.
 */
export async function testServerConnection(
  server: Pick<
    Server,
    | "slug"
    | "host"
    | "udpPort"
    | "sftpPort"
    | "sftpUsername"
    | "sftpHostKeyFingerprint"
  >,
  sftpAuth: SftpAuthConfig,
  options: TestServerConnectionOptions = {},
): Promise<ServerConnectionTestResult> {
  const logger = options.logger ?? defaultLogger;
  const queryUdpFn = options.queryUdpFn ?? queryServerStatus;
  const udp = await queryUdpFn(server.host, server.udpPort);

  const expectedFingerprint = server.sftpHostKeyFingerprint?.trim() || null;
  let presentedFingerprint: string | null = null;
  let matched = false;

  const client = (options.createDeployClient ?? createDeploySftpClient)();
  try {
    const expectedVerifier = expectedFingerprint
      ? createHostKeyVerifier(expectedFingerprint)
      : null;

    if (!expectedFingerprint) {
      // Unpinned probe (S6-01): NEVER send real credentials (privateKey/password) to an
      // untrusted host. Capture the presented SHA-256 fingerprint during KEX and immediately
      // return false from hostVerifier so ssh2 aborts before ssh-userauth begins.
      const host = server.host;
      const port = server.sftpPort ?? sftpAuth.port ?? 22;
      const username = server.sftpUsername ?? sftpAuth.username ?? "probe";
      try {
        await client.connect({
          host,
          port,
          username,
          readyTimeout: 10_000,
          hostHash: "sha256",
          hostVerifier: (hashedKey: string) => {
            presentedFingerprint = formatSha256Fingerprint(hashedKey);
            return false;
          },
        });
      } catch (probeErr: unknown) {
        if (!presentedFingerprint) {
          throw probeErr;
        }
      }

      return {
        serverSlug: server.slug,
        udp,
        sftp: {
          ok: true,
          pinned: false,
          matched: false,
          presentedFingerprint,
          expectedFingerprint: null,
          message: presentedFingerprint
            ? "Host key captured before authentication (not yet pinned). Verify and pin this fingerprint before enabling polling or deployment."
            : "Connected, but server did not provide a valid SHA-256 host key digest.",
        },
      };
    }

    const baseConnect = await resolveSftpConnectConfig(
      { ...sftpAuth, strictHostKey: true },
      server,
      logger,
    );

    await client.connect({
      ...baseConnect,
      hostHash: "sha256",
      hostVerifier: (hashedKey: string) => {
        presentedFingerprint = formatSha256Fingerprint(hashedKey);
        matched = expectedVerifier!(hashedKey);
        return matched;
      },
    });

    return {
      serverSlug: server.slug,
      udp,
      sftp: {
        ok: true,
        pinned: true,
        matched: true,
        presentedFingerprint,
        expectedFingerprint,
        message: "SFTP handshake succeeded and matched pinned host key.",
      },
    };
  } catch (err: unknown) {
    return {
      serverSlug: server.slug,
      udp,
      sftp: {
        ok: false,
        pinned: Boolean(expectedFingerprint),
        matched,
        presentedFingerprint,
        expectedFingerprint,
        message: serializeError(err).message,
      },
    };
  } finally {
    await client.end().catch(() => {});
  }
}

export interface DeployAssetItem {
  category: "gametype" | "config" | "map";
  remotePath: string;
  sizeBytes: number;
  sha256: string;
}

export interface DeployServerAssetsParams {
  gametypeVariant?: string | null;
  configFiles?: string[];
  mapSlugs?: string[];
  runFsRestart?: boolean;
}

export interface DeployServerAssetsResult {
  serverSlug: string;
  basePath: string;
  uploaded: DeployAssetItem[];
  fsRestartResult: ServerControlResult | null;
  fsRestartQueued: boolean;
}

export interface DeployServerAssetsDeps {
  sftpAuth: SftpAuthConfig;
  r2Uploader: R2FullUploader;
  gametypeDistDir: string;
  serverConfigsDir: string;
  rconEncKey?: string;
  allowPublicRcon?: boolean;
  createDeployClient?: () => SftpDeployClientLike;
  sendRconFn?: Parameters<typeof executeServerRcon>[2] extends infer O
    ? O extends { sendRconFn?: infer F }
      ? F
      : never
    : never;
  logger?: Logger;
}

async function collectFilesRecursively(
  rootDir: string,
  currentDir: string = rootDir,
): Promise<Array<{ absPath: string; relPosix: string }>> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  const results: Array<{ absPath: string; relPosix: string }> = [];
  for (const entry of entries) {
    const absPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectFilesRecursively(rootDir, absPath)));
    } else if (entry.isFile()) {
      const rel = absPath
        .slice(rootDir.length)
        .replace(/\\/g, "/")
        .replace(/^\/+/, "");
      results.push({ absPath, relPosix: rel });
    }
  }
  return results;
}

function normalizeRemoteBasePath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed === "/") {
    return "/";
  }
  return trimmed.replace(/\/+$/, "");
}

async function uploadBufferVerified(
  client: SftpDeployClientLike,
  remotePath: string,
  buffer: Buffer,
): Promise<void> {
  const remoteDir = posix.dirname(remotePath);
  await client.mkdir(remoteDir, true);

  const tmpPath = `${remotePath}.tmp.${randomUUID().slice(0, 8)}`;
  await client.put(buffer, tmpPath);

  const tmpStats = await client.stat(tmpPath);
  if (tmpStats.size !== buffer.byteLength) {
    await client.delete(tmpPath, true).catch(() => {});
    throw new Error(
      `Remote size mismatch after staging "${tmpPath}": expected ${buffer.byteLength}, got ${tmpStats.size}.`,
    );
  }

  try {
    await client.rename(tmpPath, remotePath);
  } catch {
    // OpenSSH internal-sftp rejects rename-over-existing; fall back to direct put + stat check
    await client.put(buffer, remotePath);
    await client.delete(tmpPath, true).catch(() => {});
  }

  const finalStats = await client.stat(remotePath);
  if (finalStats.size !== buffer.byteLength) {
    throw new Error(
      `Remote size verification failed for "${remotePath}": expected ${buffer.byteLength}, got ${finalStats.size}.`,
    );
  }
}

/**
 * Pushes packaged gametype files (`dist/gametype/<variant>/progs/...`),
 * allowlisted `.cfg` files, and selected R2 `.pk3` maps over `internal-sftp`
 * with strict SSH host-key pinning and remote file size verification.
 */
export async function deployServerAssets(
  db: Database,
  server: Server,
  params: DeployServerAssetsParams,
  deps: DeployServerAssetsDeps,
): Promise<DeployServerAssetsResult> {
  const logger = deps.logger ?? defaultLogger;

  if (!server.sftpHostKeyFingerprint?.trim()) {
    throw new Error(
      `Server "${server.slug}" has no pinned SSH host key fingerprint. Run Connection Test & pin the fingerprint before deploying.`,
    );
  }

  const basePath = normalizeRemoteBasePath(
    server.sftpBasePath?.trim() ||
      deps.sftpAuth.basePath?.trim() ||
      DEFAULT_SFTP_BASE_PATH,
  );

  const payloads: Array<{
    category: DeployAssetItem["category"];
    remotePath: string;
    buffer: Buffer;
  }> = [];

  // 1. Packaged gametype loose files
  if (params.gametypeVariant) {
    const variant = params.gametypeVariant.trim();
    if (!ALLOWED_GAMETYPE_VARIANTS.has(variant)) {
      throw new Error(`Unsupported gametype variant "${variant}".`);
    }
    const variantDir = resolve(deps.gametypeDistDir, variant);
    const progsDir = resolve(variantDir, "progs");
    if (!existsSync(progsDir)) {
      throw new Error(
        `Packaged gametype directory not found: ${progsDir}. Run pnpm gametype:package.`,
      );
    }
    const files = await collectFilesRecursively(variantDir, progsDir);
    for (const file of files) {
      const buffer = await readFile(file.absPath);
      payloads.push({
        category: "gametype",
        remotePath: posix.join(basePath, file.relPosix),
        buffer,
      });
    }

    if (variant === "duel_ranked") {
      const topEntries = await readdir(variantDir, { withFileTypes: true });
      const pk3Files = topEntries
        .filter(
          (entry) =>
            entry.isFile() &&
            /^[A-Za-z0-9._-]+\.pk3$/i.test(entry.name) &&
            !entry.name.includes(".."),
        )
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b));
      for (const pk3Name of pk3Files) {
        const buffer = await readFile(join(variantDir, pk3Name));
        payloads.push({
          category: "gametype",
          remotePath: posix.join(basePath, pk3Name),
          buffer,
        });
      }
    }
  }

  // 2. Server config files
  if (params.configFiles && params.configFiles.length > 0) {
    for (const rawName of params.configFiles) {
      const filename = rawName.trim();
      if (!SAFE_CFG_FILENAME_REGEX.test(filename) || filename.includes("..")) {
        throw new Error(`Invalid config filename "${rawName}".`);
      }
      const cfgPath = resolve(deps.serverConfigsDir, filename);
      if (!existsSync(cfgPath)) {
        throw new Error(`Server config file not found: ${filename}`);
      }
      const buffer = await readFile(cfgPath);
      payloads.push({
        category: "config",
        remotePath: posix.join(basePath, filename),
        buffer,
      });
    }
  }

  // 3. Selected .pk3 maps fetched from R2
  if (params.mapSlugs && params.mapSlugs.length > 0) {
    const cleanSlugs = [
      ...new Set(params.mapSlugs.map((s) => s.trim().toLowerCase()).filter(Boolean)),
    ];
    const mapRows = await db
      .select()
      .from(maps)
      .where(and(inArray(maps.slug, cleanSlugs), eq(maps.isActive, true)));

    const bySlug = new Map(mapRows.map((m) => [m.slug, m]));
    for (const slug of cleanSlugs) {
      const mapRow = bySlug.get(slug);
      if (!mapRow) {
        throw new Error(`Active map "${slug}" not found in database.`);
      }
      if (!mapRow.pk3R2Key || !mapRow.pk3Filename) {
        throw new Error(
          `Map "${slug}" does not have a .pk3 package uploaded to R2.`,
        );
      }
      if (
        !/^[A-Za-z0-9._-]+\.pk3$/i.test(mapRow.pk3Filename) ||
        mapRow.pk3Filename.includes("..")
      ) {
        throw new Error(
          `Map "${slug}" has unsafe pk3Filename "${mapRow.pk3Filename}".`,
        );
      }
      const buffer = await deps.r2Uploader.downloadObject(mapRow.pk3R2Key);
      const actualSha256 = createHash("sha256").update(buffer).digest("hex");
      if (mapRow.pk3Sha256 && actualSha256 !== mapRow.pk3Sha256) {
        throw new Error(
          `SHA-256 mismatch for map "${slug}" R2 package: expected ${mapRow.pk3Sha256}, got ${actualSha256}.`,
        );
      }
      payloads.push({
        category: "map",
        remotePath: posix.join(basePath, mapRow.pk3Filename),
        buffer,
      });
    }
  }

  if (payloads.length === 0) {
    throw new Error("No deployable assets selected.");
  }

  const connectConfig = await resolveSftpConnectConfig(
    { ...deps.sftpAuth, strictHostKey: true },
    server,
    logger,
  );

  const client = (deps.createDeployClient ?? createDeploySftpClient)();
  const uploaded: DeployAssetItem[] = [];
  let fsRestartQueued = false;

  try {
    await client.connect(connectConfig);
    for (const item of payloads) {
      await uploadBufferVerified(client, item.remotePath, item.buffer);
      uploaded.push({
        category: item.category,
        remotePath: item.remotePath,
        sizeBytes: item.buffer.byteLength,
        sha256: createHash("sha256").update(item.buffer).digest("hex"),
      });
    }
    if (params.runFsRestart && !server.rconPasswordEnc) {
      const reqPath = posix.join(basePath, "ranked", "fs_restart.req");
      const reqBuf = Buffer.from(`FS_RESTART ${Date.now()}\n`, "utf8");
      await client.mkdir(posix.dirname(reqPath), true);
      await client.put(reqBuf, reqPath);
      fsRestartQueued = true;
    }
  } finally {
    await client.end().catch(() => {});
  }

  let fsRestartResult: ServerControlResult | null = null;
  if (params.runFsRestart && server.rconPasswordEnc) {
    fsRestartResult = await executeServerRcon(
      server,
      { command: "fs_restart" },
      {
        rconEncKey: deps.rconEncKey,
        allowPublicRcon: deps.allowPublicRcon,
        sendRconFn: deps.sendRconFn,
      },
    );
  }

  return {
    serverSlug: server.slug,
    basePath,
    uploaded,
    fsRestartResult,
    fsRestartQueued,
  };
}
