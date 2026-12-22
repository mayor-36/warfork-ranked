import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

export const DEFAULT_WARFORK_CLIENT_DIR = "/opt/warfork-client";
export const DEFAULT_CLIP_ASSETS_DIR =
  "/var/lib/warfork-ranked/clip-assets/basewf";
export const DEFAULT_CLIP_SCRATCH_DIR = "/var/lib/warfork-ranked/clip-scratch";
export const DEFAULT_CLIP_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_CLIP_HEARTBEAT_INTERVAL_MS = 15_000;
export const DEFAULT_CLIP_XVFB_DISPLAY = ":99";

export interface ClipRendererEnv {
  databaseUrl?: string;
  r2AccountId?: string;
  r2AccessKeyId?: string;
  r2SecretAccessKey?: string;
  r2BucketName?: string;
  r2PublicBaseUrl?: string;
  warforkClientDir: string;
  clipAssetsDir: string;
  clipScratchDir: string;
  clipPollIntervalMs: number;
  clipHeartbeatIntervalMs: number;
  xvfbDisplay: string;
  ffmpegPath: string;
  ffprobePath: string;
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
): number {
  const raw = readOptionalString(source, key);
  if (raw === undefined) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function parseClipRendererEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
): ClipRendererEnv {
  return {
    databaseUrl: readOptionalString(source, "DATABASE_URL"),
    r2AccountId: readOptionalString(source, "R2_ACCOUNT_ID"),
    r2AccessKeyId: readOptionalString(source, "R2_ACCESS_KEY_ID"),
    r2SecretAccessKey: readOptionalString(source, "R2_SECRET_ACCESS_KEY"),
    r2BucketName: readOptionalString(source, "R2_BUCKET_NAME"),
    r2PublicBaseUrl: readOptionalString(source, "R2_PUBLIC_BASE_URL"),
    warforkClientDir:
      readOptionalString(source, "WARFORK_CLIENT_DIR") ??
      DEFAULT_WARFORK_CLIENT_DIR,
    clipAssetsDir:
      readOptionalString(source, "CLIP_ASSETS_DIR") ?? DEFAULT_CLIP_ASSETS_DIR,
    clipScratchDir:
      readOptionalString(source, "CLIP_SCRATCH_DIR") ?? DEFAULT_CLIP_SCRATCH_DIR,
    clipPollIntervalMs: readPositiveInt(
      source,
      "CLIP_POLL_INTERVAL_MS",
      DEFAULT_CLIP_POLL_INTERVAL_MS,
    ),
    clipHeartbeatIntervalMs: readPositiveInt(
      source,
      "CLIP_HEARTBEAT_INTERVAL_MS",
      DEFAULT_CLIP_HEARTBEAT_INTERVAL_MS,
    ),
    xvfbDisplay:
      readOptionalString(source, "CLIP_XVFB_DISPLAY") ??
      DEFAULT_CLIP_XVFB_DISPLAY,
    ffmpegPath: readOptionalString(source, "FFMPEG_PATH") ?? "ffmpeg",
    ffprobePath: readOptionalString(source, "FFPROBE_PATH") ?? "ffprobe",
  };
}
