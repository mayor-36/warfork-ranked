import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { parseOwnerSteamIds } from "@warfork-ranked/shared";

export const DEFAULT_WEB_INTERNAL_BASE_URL = "http://127.0.0.1:4321";
export const DEFAULT_WORKER_INTERNAL_BASE_URL = "http://127.0.0.1:4322";
export const DEFAULT_PUBLIC_SITE_URL = "https://warforkranked.com";
export const DEFAULT_SWEEPER_INTERVAL_MS = 15_000;
export const DEFAULT_STICKY_DEBOUNCE_MS = 2_000;

export interface BotEnv {
  discordBotToken?: string;
  discordClientId?: string;
  discordGuildId?: string;
  databaseUrl?: string;
  webInternalBaseUrl: string;
  workerInternalBaseUrl: string;
  botInternalApiToken?: string;
  publicSiteUrl: string;
  r2PublicBaseUrl?: string;
  adminOwnerSteamIds: Set<string>;
  sweeperIntervalMs: number;
  stickyDebounceMs: number;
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

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function isPlaceholderUrl(value: string | undefined): boolean {
  if (!value) {
    return true;
  }
  const lower = value.toLowerCase();
  return (
    lower.includes("example.com") ||
    lower.startsWith("your_") ||
    lower.startsWith("your.")
  );
}

export function parseBotEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
): BotEnv {
  const rawPublicSite = readOptionalString(source, "PUBLIC_SITE_URL");
  const publicSiteUrl = stripTrailingSlash(
    rawPublicSite && !isPlaceholderUrl(rawPublicSite)
      ? rawPublicSite
      : DEFAULT_PUBLIC_SITE_URL,
  );

  const rawR2Base = readOptionalString(source, "R2_PUBLIC_BASE_URL");
  const r2PublicBaseUrl =
    rawR2Base && !isPlaceholderUrl(rawR2Base)
      ? stripTrailingSlash(rawR2Base)
      : undefined;

  return {
    discordBotToken: readOptionalString(source, "DISCORD_BOT_TOKEN"),
    discordClientId: readOptionalString(source, "DISCORD_CLIENT_ID"),
    discordGuildId: readOptionalString(source, "DISCORD_GUILD_ID"),
    databaseUrl: readOptionalString(source, "DATABASE_URL"),
    webInternalBaseUrl: stripTrailingSlash(
      readOptionalString(source, "WEB_INTERNAL_BASE_URL") ??
        DEFAULT_WEB_INTERNAL_BASE_URL,
    ),
    workerInternalBaseUrl: stripTrailingSlash(
      readOptionalString(source, "WORKER_INTERNAL_BASE_URL") ??
        DEFAULT_WORKER_INTERNAL_BASE_URL,
    ),
    botInternalApiToken: readOptionalString(source, "BOT_INTERNAL_API_TOKEN"),
    publicSiteUrl,
    r2PublicBaseUrl,
    adminOwnerSteamIds: parseOwnerSteamIds(
      readOptionalString(source, "ADMIN_OWNER_STEAM_IDS"),
    ),
    sweeperIntervalMs: readPositiveInt(
      source,
      "SWEEPER_INTERVAL_MS",
      DEFAULT_SWEEPER_INTERVAL_MS,
      300_000,
    ),
    stickyDebounceMs: readPositiveInt(
      source,
      "STICKY_DEBOUNCE_MS",
      DEFAULT_STICKY_DEBOUNCE_MS,
      30_000,
    ),
  };
}
