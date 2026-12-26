import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { parseOwnerSteamIds } from "@warfork-ranked/shared";

export const DEFAULT_SFTP_PORT = 22;
export const DEFAULT_SFTP_BASE_PATH = "/home/warfork/.local/share/warfork-2.1/basewf";
export const DEFAULT_SFTP_POLL_INTERVAL_MS = 45_000;
export const DEFAULT_SFTP_POLL_TIMEOUT_MS = 120_000;
export const DEFAULT_SFTP_OPERATION_TIMEOUT_MS = 30_000;
export const DEFAULT_UDP_POLL_INTERVAL_MS = 20_000;
export const DEFAULT_ADMIN_JOB_POLL_INTERVAL_MS = 2_000;
export const DEFAULT_INTERNAL_API_HOST = "0.0.0.0";
export const DEFAULT_INTERNAL_API_PORT = 4322;
export const DEFAULT_ADMIN_UPLOAD_DIR = "./.tmp/admin-uploads";
export const DEFAULT_ADMIN_RESTART_SSH_COMMAND = "{slug}";
export const DEFAULT_CLIP_INGEST_INTERVAL_MS = 30_000;
export const DEFAULT_CLIP_RETENTION_INTERVAL_MS = 900_000;
export const DEFAULT_R2_BUCKET_SOFT_LIMIT_BYTES = 9_000_000_000;
export const DEFAULT_R2_BUCKET_TARGET_BYTES = 8_500_000_000;
export const DEFAULT_CLIP_STALE_JOB_TIMEOUT_MS = 300_000;
export const DEFAULT_STEAM_COUNTRY_SYNC_INTERVAL_MS = 21_600_000;
export const DEFAULT_STEAM_COUNTRY_SYNC_TTL_HOURS = 168;
export const DEFAULT_STEAM_COUNTRY_SYNC_MAX_BATCHES = 5;

export interface WorkerEnv {
  databaseUrl?: string;

  // SFTP
  sftpHost?: string;
  sftpPort: number;
  sftpUsername?: string;
  sftpPrivateKeyPath?: string;
  sftpPassword?: string;
  sftpHostKeyFingerprint?: string;
  sftpStrictHostKey: boolean;
  sftpAllowPasswordAuth: boolean;
  sftpBasePath: string;
  sftpPollIntervalMs: number;
  sftpPollTimeoutMs: number;
  sftpOperationTimeoutMs: number;
  sftpArchiveProcessed: boolean;

  // UDP / RCON
  udpPollIntervalMs: number;
  gameServerRconPassword?: string;

  // Internal HTTP API for game-node sidecars & Docker-private bot endpoints
  internalApiEnabled: boolean;
  internalApiHost: string;
  internalApiPort: number;
  botInternalApiToken?: string;

  // Optional Cloudflare R2
  r2AccountId?: string;
  r2AccessKeyId?: string;
  r2SecretAccessKey?: string;
  r2BucketName?: string;
  r2PublicBaseUrl?: string;

  // Phase 2 Admin & Fleet Operations
  adminOwnerSteamIds: Set<string>;
  adminRconEncKey?: string;
  adminUploadDir: string;
  adminJobPollIntervalMs: number;
  allowPublicRcon: boolean;
  adminRestartSshKeyPath?: string;
  adminRestartSshUsername?: string;
  adminRestartSshCommand: string;
  gametypeDistDir: string;
  serverConfigsDir: string;
  localMapThumbnailsDir: string;

  // Phase 5 Clips Ingestion & R2 Budget Retention
  clipIngestIntervalMs: number;
  clipRetentionIntervalMs: number;
  r2BucketSoftLimitBytes: number;
  r2BucketTargetBytes: number;
  clipStaleJobTimeoutMs: number;

  // Optional Steam Web API (Worker-Only — Default Player Country Flags)
  steamWebApiKey?: string;
  steamCountrySyncIntervalMs: number;
  steamCountrySyncTtlHours: number;
  steamCountrySyncMaxBatches: number;
}

export function loadWorkspaceEnv(): void {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(process.cwd(), ".env"),
    resolve(process.cwd(), "../../.env"),
    resolve(currentDir, "../../../.env"),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      dotenv.config({ path: candidate });
      return;
    }
  }
}

export function isMainModule(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  const entryPath = resolve(entry);
  const currentPath = resolve(fileURLToPath(metaUrl));
  if (process.platform === "win32") {
    return entryPath.toLowerCase() === currentPath.toLowerCase();
  }
  return entryPath === currentPath;
}

function readOptionalString(
  source: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const raw = source[key];
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readPositiveInt(
  source: Readonly<Record<string, string | undefined>>,
  key: string,
  fallback: number,
  maxValue?: number,
): number {
  const raw = readOptionalString(source, key);
  if (raw === undefined) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed <= 0 ||
    (maxValue !== undefined && parsed > maxValue)
  ) {
    return fallback;
  }
  return parsed;
}

function readBoolean(
  source: Readonly<Record<string, string | undefined>>,
  key: string,
  fallback: boolean,
): boolean {
  const raw = readOptionalString(source, key);
  if (raw === undefined) {
    return fallback;
  }
  const normalized = raw.toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  return fallback;
}

/**
 * Returns true if a config value is empty/missing or still a template placeholder
 * such as `your_r2_access_key` or `your.gameserver.ip`.
 */
export function isPlaceholderOrEmpty(value: string | undefined | null): boolean {
  if (value === undefined || value === null) {
    return true;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return true;
  }
  const lower = trimmed.toLowerCase();
  return lower.startsWith("your_") || lower.startsWith("your.");
}

/**
 * Parses worker environment variables without throwing when optional or
 * placeholder values (R2, SFTP) are not yet configured.
 */
export function parseWorkerEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
): WorkerEnv {
  const isProd = (source.NODE_ENV ?? "").trim().toLowerCase() === "production";
  const rawSteamWebApiKey = readOptionalString(source, "STEAM_WEB_API_KEY");
  const steamWebApiKey = isPlaceholderOrEmpty(rawSteamWebApiKey)
    ? undefined
    : rawSteamWebApiKey;
  return {
    databaseUrl: readOptionalString(source, "DATABASE_URL"),

    sftpHost: readOptionalString(source, "SFTP_HOST"),
    sftpPort: readPositiveInt(source, "SFTP_PORT", DEFAULT_SFTP_PORT, 65_535),
    sftpUsername: readOptionalString(source, "SFTP_USERNAME"),
    sftpPrivateKeyPath: readOptionalString(source, "SFTP_PRIVATE_KEY_PATH"),
    sftpPassword: readOptionalString(source, "SFTP_PASSWORD"),
    sftpHostKeyFingerprint: readOptionalString(
      source,
      "SFTP_HOST_KEY_FINGERPRINT",
    ),
    sftpStrictHostKey: readBoolean(source, "SFTP_STRICT_HOST_KEY", true),
    sftpAllowPasswordAuth: readBoolean(
      source,
      "SFTP_ALLOW_PASSWORD_AUTH",
      !isProd,
    ),
    sftpBasePath:
      readOptionalString(source, "SFTP_BASE_PATH") ?? DEFAULT_SFTP_BASE_PATH,
    sftpPollIntervalMs: readPositiveInt(
      source,
      "SFTP_POLL_INTERVAL_MS",
      DEFAULT_SFTP_POLL_INTERVAL_MS,
    ),
    sftpPollTimeoutMs: readPositiveInt(
      source,
      "SFTP_POLL_TIMEOUT_MS",
      DEFAULT_SFTP_POLL_TIMEOUT_MS,
    ),
    sftpOperationTimeoutMs: readPositiveInt(
      source,
      "SFTP_OPERATION_TIMEOUT_MS",
      DEFAULT_SFTP_OPERATION_TIMEOUT_MS,
    ),
    sftpArchiveProcessed: readBoolean(source, "SFTP_ARCHIVE_PROCESSED", true),

    udpPollIntervalMs: readPositiveInt(
      source,
      "UDP_POLL_INTERVAL_MS",
      DEFAULT_UDP_POLL_INTERVAL_MS,
    ),
    gameServerRconPassword: readOptionalString(
      source,
      "GAME_SERVER_RCON_PASSWORD",
    ),

    internalApiEnabled: readBoolean(source, "INTERNAL_API_ENABLED", true),
    internalApiHost:
      readOptionalString(source, "INTERNAL_API_HOST") ??
      DEFAULT_INTERNAL_API_HOST,
    internalApiPort: readPositiveInt(
      source,
      "INTERNAL_API_PORT",
      DEFAULT_INTERNAL_API_PORT,
      65_535,
    ),
    botInternalApiToken: readOptionalString(source, "BOT_INTERNAL_API_TOKEN"),

    r2AccountId: readOptionalString(source, "R2_ACCOUNT_ID"),
    r2AccessKeyId: readOptionalString(source, "R2_ACCESS_KEY_ID"),
    r2SecretAccessKey: readOptionalString(source, "R2_SECRET_ACCESS_KEY"),
    r2BucketName: readOptionalString(source, "R2_BUCKET_NAME"),
    r2PublicBaseUrl: readOptionalString(source, "R2_PUBLIC_BASE_URL"),

    adminOwnerSteamIds: parseOwnerSteamIds(
      readOptionalString(source, "ADMIN_OWNER_STEAM_IDS"),
    ),
    adminRconEncKey: readOptionalString(source, "ADMIN_RCON_ENC_KEY"),
    adminUploadDir: resolve(
      readOptionalString(source, "ADMIN_UPLOAD_DIR") ?? DEFAULT_ADMIN_UPLOAD_DIR,
    ),
    adminJobPollIntervalMs: readPositiveInt(
      source,
      "ADMIN_JOB_POLL_INTERVAL_MS",
      DEFAULT_ADMIN_JOB_POLL_INTERVAL_MS,
      60_000,
    ),
    allowPublicRcon: readBoolean(source, "ALLOW_PUBLIC_RCON", false),
    adminRestartSshKeyPath: readOptionalString(
      source,
      "ADMIN_RESTART_SSH_KEY_PATH",
    ),
    adminRestartSshUsername: readOptionalString(
      source,
      "ADMIN_RESTART_SSH_USERNAME",
    ),
    adminRestartSshCommand:
      readOptionalString(source, "ADMIN_RESTART_SSH_COMMAND") ??
      DEFAULT_ADMIN_RESTART_SSH_COMMAND,
    gametypeDistDir: resolve(
      readOptionalString(source, "GAMETYPE_DIST_DIR") ??
        resolve(dirname(fileURLToPath(import.meta.url)), "../../../dist/gametype"),
    ),
    serverConfigsDir: resolve(
      readOptionalString(source, "SERVER_CONFIGS_DIR") ??
        resolve(dirname(fileURLToPath(import.meta.url)), "../../../configs/server"),
    ),
    localMapThumbnailsDir: resolve(
      readOptionalString(source, "LOCAL_MAP_THUMBNAILS_DIR") ??
        (existsSync("/app/assets/maps")
          ? "/app/assets/maps"
          : resolve(
              dirname(fileURLToPath(import.meta.url)),
              "../../../apps/web/public/maps",
            )),
    ),

    clipIngestIntervalMs: readPositiveInt(
      source,
      "CLIP_INGEST_INTERVAL_MS",
      DEFAULT_CLIP_INGEST_INTERVAL_MS,
    ),
    clipRetentionIntervalMs: readPositiveInt(
      source,
      "CLIP_RETENTION_INTERVAL_MS",
      DEFAULT_CLIP_RETENTION_INTERVAL_MS,
    ),
    r2BucketSoftLimitBytes: readPositiveInt(
      source,
      "R2_BUCKET_SOFT_LIMIT_BYTES",
      DEFAULT_R2_BUCKET_SOFT_LIMIT_BYTES,
    ),
    r2BucketTargetBytes: readPositiveInt(
      source,
      "R2_BUCKET_TARGET_BYTES",
      DEFAULT_R2_BUCKET_TARGET_BYTES,
    ),
    clipStaleJobTimeoutMs: readPositiveInt(
      source,
      "CLIP_STALE_JOB_TIMEOUT_MS",
      DEFAULT_CLIP_STALE_JOB_TIMEOUT_MS,
    ),

    steamWebApiKey,
    steamCountrySyncIntervalMs: readPositiveInt(
      source,
      "STEAM_COUNTRY_SYNC_INTERVAL_MS",
      DEFAULT_STEAM_COUNTRY_SYNC_INTERVAL_MS,
    ),
    steamCountrySyncTtlHours: readPositiveInt(
      source,
      "STEAM_COUNTRY_SYNC_TTL_HOURS",
      DEFAULT_STEAM_COUNTRY_SYNC_TTL_HOURS,
    ),
    steamCountrySyncMaxBatches: readPositiveInt(
      source,
      "STEAM_COUNTRY_SYNC_MAX_BATCHES",
      DEFAULT_STEAM_COUNTRY_SYNC_MAX_BATCHES,
    ),
  };
}
