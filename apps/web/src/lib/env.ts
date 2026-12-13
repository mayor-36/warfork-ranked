import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

export interface WebEnv {
  publicSiteUrl: string;
  r2PublicBaseUrl: string | null;
  trustCloudflareProxy: boolean;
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

export function getWebEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
): WebEnv {
  ensureWebEnvLoaded();

  const publicSiteUrl =
    sanitizeHttpUrl(source.PUBLIC_SITE_URL, "https://warforkranked.com") ??
    "https://warforkranked.com";
  const r2PublicBaseUrl = sanitizeHttpUrl(source.R2_PUBLIC_BASE_URL, null);
  const rawTrustCf = (source.TRUST_CLOUDFLARE_PROXY ?? "").trim().toLowerCase();
  const trustCloudflareProxy =
    rawTrustCf === "true" || rawTrustCf === "1" || rawTrustCf === "yes";

  return {
    publicSiteUrl,
    r2PublicBaseUrl,
    trustCloudflareProxy,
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
