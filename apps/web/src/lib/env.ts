import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { parseOwnerSteamIds, STEAM_ID_64_REGEX } from "@warfork-ranked/shared";

export interface WebEnv {
  publicSiteUrl: string;
  r2PublicBaseUrl: string | null;
  trustCloudflareProxy: boolean;
  adminOwnerSteamIds: Set<string>;
  adminUploadDir: string;
  adminDevBypass: boolean;
  adminDevSteamId: string | null;
  isProduction: boolean;
  hubPublicIp: string | null;
  hubSftpPublicKey: string | null;
  restartSshEnabled: boolean;
  analyticsSiteId: string | null;
  analyticsScriptPath: string;
}

let envLoaded = false;

function isPlaceholderOrEmpty(value: string | undefined | null): boolean {
  if (value === undefined || value === null) {
    return true;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return true;
  }
  const lower = trimmed.toLowerCase();
  return (
    lower.startsWith("your_") ||
    lower.startsWith("your.") ||
    lower.includes("your_")
  );
}

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

/**
 * Loads the root `.env` file in local development when environment variables
 * have not already been injected by the runtime or container.
 * Safe to call repeatedly; `dotenv.config` never overwrites existing env vars.
 */
export function ensureWebEnvLoaded(): void {
  if (envLoaded) {
    return;
  }
  envLoaded = true;

  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(process.cwd(), ".env"),
    resolve(process.cwd(), "../.env"),
    resolve(process.cwd(), "../../.env"),
    resolve(currentDir, "../../../.env"),
    resolve(currentDir, "../../../../.env"),
    resolve(currentDir, "../../../../../.env"),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      dotenv.config({ path: candidate });
      return;
    }
  }
}

function sanitizeHttpUrl(
  rawUrl: string | undefined,
  fallback: string | null,
): string | null {
  if (isPlaceholderOrEmpty(rawUrl)) {
    return fallback;
  }
  try {
    const parsed = new URL(rawUrl!.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return fallback;
    }
    return stripTrailingSlashes(parsed.toString());
  } catch {
    return fallback;
  }
}

const DEFAULT_ANALYTICS_SCRIPT_PATH = "/analytics/script.js";
const ANALYTICS_SITE_ID_REGEX = /^[A-Za-z0-9_-]{1,20}$/;
const ANALYTICS_SCRIPT_PATH_REGEX = /^\/[A-Za-z0-9/_.-]+$/;

function sanitizeAnalyticsSiteId(raw: string | undefined): string | null {
  if (isPlaceholderOrEmpty(raw)) {
    return null;
  }
  const trimmed = raw!.trim();
  return ANALYTICS_SITE_ID_REGEX.test(trimmed) ? trimmed : null;
}

function sanitizeAnalyticsScriptPath(raw: string | undefined): string {
  if (isPlaceholderOrEmpty(raw)) {
    return DEFAULT_ANALYTICS_SCRIPT_PATH;
  }
  const trimmed = raw!.trim();
  if (
    !ANALYTICS_SCRIPT_PATH_REGEX.test(trimmed) ||
    trimmed.startsWith("//") ||
    trimmed.includes("..")
  ) {
    return DEFAULT_ANALYTICS_SCRIPT_PATH;
  }
  return trimmed;
}

export function getWebEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
): WebEnv {
  ensureWebEnvLoaded();

  const isProduction =
    (source.NODE_ENV ?? "").trim().toLowerCase() === "production";
  const rawDevBypass = (source.ADMIN_DEV_BYPASS ?? "").trim().toLowerCase();
  const adminDevBypass =
    rawDevBypass === "true" || rawDevBypass === "1" || rawDevBypass === "yes";

  if (isProduction && adminDevBypass) {
    throw new Error(
      "FATAL: ADMIN_DEV_BYPASS must never be enabled when NODE_ENV=production.",
    );
  }

  const publicSiteUrl =
    sanitizeHttpUrl(source.PUBLIC_SITE_URL, "https://warforkranked.com") ??
    "https://warforkranked.com";
  const r2PublicBaseUrl = sanitizeHttpUrl(source.R2_PUBLIC_BASE_URL, null);
  const rawTrustCf = (source.TRUST_CLOUDFLARE_PROXY ?? "").trim().toLowerCase();
  const trustCloudflareProxy =
    rawTrustCf === "true" || rawTrustCf === "1" || rawTrustCf === "yes";

  const adminOwnerSteamIds = parseOwnerSteamIds(source.ADMIN_OWNER_STEAM_IDS);
  const adminUploadDir = resolve(
    source.ADMIN_UPLOAD_DIR?.trim() || "./.tmp/admin-uploads",
  );
  const rawDevSteamId = source.ADMIN_DEV_STEAM_ID?.trim() || "";
  const adminDevSteamId = STEAM_ID_64_REGEX.test(rawDevSteamId)
    ? rawDevSteamId
    : null;
  const hubPublicIp = isPlaceholderOrEmpty(source.HUB_PUBLIC_IP)
    ? null
    : source.HUB_PUBLIC_IP!.trim();
  const hubSftpPublicKey = isPlaceholderOrEmpty(source.HUB_SFTP_PUBLIC_KEY)
    ? null
    : source.HUB_SFTP_PUBLIC_KEY!.trim();
  const rawRestartEnabled = (source.ADMIN_RESTART_SSH_ENABLED ?? "")
    .trim()
    .toLowerCase();
  const restartSshEnabled =
    rawRestartEnabled === "true" ||
    rawRestartEnabled === "1" ||
    rawRestartEnabled === "yes";
  const analyticsSiteId = sanitizeAnalyticsSiteId(source.ANALYTICS_SITE_ID);
  const analyticsScriptPath = sanitizeAnalyticsScriptPath(
    source.ANALYTICS_SCRIPT_PATH,
  );

  return {
    publicSiteUrl,
    r2PublicBaseUrl,
    trustCloudflareProxy,
    adminOwnerSteamIds,
    adminUploadDir,
    adminDevBypass,
    adminDevSteamId,
    isProduction,
    hubPublicIp,
    hubSftpPublicKey,
    restartSshEnabled,
    analyticsSiteId,
    analyticsScriptPath,
  };
}

export function buildR2PublicUrl(
  key: string | null | undefined,
  env: WebEnv = getWebEnv(),
): string | null {
  if (!env.r2PublicBaseUrl || !key) {
    return null;
  }
  const normalizedKey = key.replace(/^\/+/, "");
  if (
    normalizedKey.length === 0 ||
    normalizedKey.includes("\\") ||
    normalizedKey.includes("..") ||
    /[\0\r\n]/.test(normalizedKey)
  ) {
    return null;
  }
  const encodedPath = normalizedKey
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  if (encodedPath.length === 0) {
    return null;
  }
  return `${env.r2PublicBaseUrl}/${encodedPath}`;
}
