import { createHash } from "node:crypto";
import { z } from "zod";
import { steamId64Schema } from "../schemas/matchLog.js";

export const MAX_CLIENT_SETTINGS_BATCH = 25;
export const MAX_CLIENT_SETTINGS_CVARS = 64;

export const clientSettingsSnapshotSchema = z
  .object({
    steamId: steamId64Schema,
    playerNameRaw: z.string().min(1).max(128),
    playerNameClean: z.string().min(1).max(128),
    cvars: z
      .record(z.string().min(1).max(64), z.string().max(128))
      .refine(
        (obj) => Object.keys(obj).length <= MAX_CLIENT_SETTINGS_CVARS,
        `cvars must contain at most ${MAX_CLIENT_SETTINGS_CVARS} entries`,
      ),
    collectedAt: z.union([
      z.string().datetime({ offset: true }),
      z.number().int().positive(),
    ]),
  })
  .strict();

export type ClientSettingsSnapshot = z.output<
  typeof clientSettingsSnapshotSchema
>;
export type ClientSettingsSnapshotInput = z.input<
  typeof clientSettingsSnapshotSchema
>;

export const internalClientSettingsBatchSchema = z
  .object({
    snapshots: z
      .array(clientSettingsSnapshotSchema)
      .min(1)
      .max(MAX_CLIENT_SETTINGS_BATCH),
  })
  .strict();

export type InternalClientSettingsBatch = z.output<
  typeof internalClientSettingsBatchSchema
>;

const CANONICAL_CVAR_NAMES: Readonly<Record<string, string>> = {
  sensitivity: "sensitivity",
  m_accel: "m_accel",
  m_accelstyle: "m_accelStyle",
  m_acceloffset: "m_accelOffset",
  m_yaw: "m_yaw",
  m_pitch: "m_pitch",
  m_filter: "m_filter",
  fov: "fov",
  zoomfov: "zoomfov",
  cg_gun: "cg_gun",
  r_mode: "r_mode",
  vid_width: "vid_width",
  vid_height: "vid_height",
  r_picmip: "r_picmip",
  r_gamma: "r_gamma",
  r_fullbright: "r_fullbright",
  cg_crosshair: "cg_crosshair",
  cg_crosshair_size: "cg_crosshair_size",
  cg_crosshair_color: "cg_crosshair_color",
  cg_clienthud: "cg_clientHUD",
  cg_showfps: "cg_showFPS",
  cg_showspeed: "cg_showSpeed",
  s_volume: "s_volume",
  s_musicvolume: "s_musicvolume",
  cg_hitsound: "cg_hitsound",
  discord_id: "discord_id",
};

const NUMERIC_CVARS: ReadonlySet<string> = new Set([
  "sensitivity",
  "m_accel",
  "m_accelStyle",
  "m_accelOffset",
  "m_yaw",
  "m_pitch",
  "m_filter",
  "fov",
  "zoomfov",
  "cg_gun",
  "r_mode",
  "vid_width",
  "vid_height",
  "r_picmip",
  "r_gamma",
  "r_fullbright",
  "cg_crosshair",
  "cg_crosshair_size",
  "cg_showFPS",
  "cg_showSpeed",
  "s_volume",
  "s_musicvolume",
  "cg_hitsound",
]);

const CVAR_WEIGHTS: Readonly<Record<string, number>> = {
  sensitivity: 3.0,
  m_accel: 2.5,
  m_accelStyle: 1.5,
  m_accelOffset: 2.0,
  m_yaw: 1.5,
  m_pitch: 1.5,
  m_filter: 1.0,
  fov: 1.5,
  zoomfov: 1.5,
  cg_gun: 1.0,
  r_mode: 1.0,
  vid_width: 0.75,
  vid_height: 0.75,
  r_picmip: 1.5,
  r_gamma: 1.5,
  r_fullbright: 1.0,
  cg_crosshair: 2.0,
  cg_crosshair_size: 1.5,
  cg_crosshair_color: 2.0,
  cg_clientHUD: 2.5,
  cg_showFPS: 1.0,
  cg_showSpeed: 1.0,
  s_volume: 1.5,
  s_musicvolume: 1.0,
  cg_hitsound: 1.0,
};

const STOCK_DEFAULT_VALUES: Readonly<Record<string, ReadonlySet<string>>> = {
  sensitivity: new Set(["3"]),
  m_accel: new Set(["0"]),
  m_accelStyle: new Set(["0"]),
  m_accelOffset: new Set(["0"]),
  m_yaw: new Set(["0.022"]),
  m_pitch: new Set(["0.022"]),
  m_filter: new Set(["0"]),
  fov: new Set(["100"]),
  zoomfov: new Set(["30"]),
  cg_gun: new Set(["1"]),
  r_mode: new Set(["-1", "4"]),
  r_picmip: new Set(["0"]),
  r_gamma: new Set(["1"]),
  r_fullbright: new Set(["0"]),
  cg_crosshair: new Set(["1"]),
  cg_crosshair_size: new Set(["24"]),
  cg_crosshair_color: new Set(["255 255 255", "white"]),
  cg_clientHUD: new Set(["default"]),
  cg_showFPS: new Set(["0"]),
  cg_showSpeed: new Set(["0"]),
  s_volume: new Set(["0.8", "1"]),
  s_musicvolume: new Set(["0.5", "0"]),
  cg_hitsound: new Set(["1"]),
};

const IGNORED_DISCORD_VALUES: ReadonlySet<string> = new Set([
  "",
  "0",
  "-1",
  "none",
  "null",
  "false",
  "not found",
  "<unset>",
]);

const NUMERIC_STRING_REGEX = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const STOCK_DEFAULT_MATCH_MULTIPLIER = 0.25;
const FLOAT_MATCH_TOLERANCE = 1e-4;

function stripControlChars(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 32 && code !== 127) {
      out += raw[i];
    }
  }
  return out;
}

export function canonicalizeCvarName(name: string): string {
  const cleaned = stripControlChars(name).trim();
  const lower = cleaned.toLowerCase();
  return CANONICAL_CVAR_NAMES[lower] ?? lower;
}

/**
 * Normalizes a cvar value for deterministic hashing and comparison.
 * Returns `null` when the cvar is empty, `"not found"`, or uninformative.
 */
export function normalizeCvarValue(
  cvarName: string,
  rawValue: string | null | undefined,
): string | null {
  if (typeof rawValue !== "string") {
    return null;
  }
  const canonicalName = canonicalizeCvarName(cvarName);
  const cleaned = stripControlChars(rawValue).trim();
  if (!cleaned) {
    return null;
  }
  const lower = cleaned.toLowerCase();
  if (lower === "not found" || lower === "<unset>") {
    return null;
  }

  if (canonicalName === "discord_id") {
    if (IGNORED_DISCORD_VALUES.has(lower) || cleaned.length < 3) {
      return null;
    }
    return cleaned.slice(0, 128);
  }

  if (NUMERIC_CVARS.has(canonicalName) && NUMERIC_STRING_REGEX.test(cleaned)) {
    const num = Number(cleaned);
    if (!Number.isFinite(num)) {
      return null;
    }
    if (Object.is(num, -0) || num === 0) {
      return "0";
    }
    // Canonicalize float precision (e.g. 2.4000 -> 2.4, 0.0220 -> 0.022)
    return String(Number(num.toFixed(6)));
  }

  if (canonicalName === "cg_crosshair_color" || canonicalName === "cg_clientHUD") {
    return cleaned.replace(/\s+/g, " ").toLowerCase();
  }

  return cleaned;
}

/**
 * Normalizes a raw `cvars` record using canonical cvar names and normalized values.
 */
export function normalizeClientCvars(
  cvars: Readonly<Record<string, string>>,
): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const key of Object.keys(cvars).sort()) {
    const canonicalKey = canonicalizeCvarName(key);
    if (!canonicalKey) {
      continue;
    }
    const val = normalizeCvarValue(canonicalKey, cvars[key]);
    if (val !== null) {
      normalized[canonicalKey] = val;
    }
  }
  return normalized;
}

/**
 * Extracts and validates the `discord_id` cvar from a raw or normalized `cvars` map.
 */
export function extractDiscordIdCvar(
  cvars: Readonly<Record<string, string>>,
): string | null {
  for (const [key, value] of Object.entries(cvars)) {
    if (canonicalizeCvarName(key) === "discord_id") {
      return normalizeCvarValue("discord_id", value);
    }
  }
  return null;
}

/**
 * Returns true if the normalized cvar value is a common universal Warfork stock default.
 */
export function isStockDefaultCvarValue(
  cvarName: string,
  normalizedValue: string,
): boolean {
  const canonicalName = canonicalizeCvarName(cvarName);
  const defaults = STOCK_DEFAULT_VALUES[canonicalName];
  if (!defaults) {
    return false;
  }
  return defaults.has(normalizedValue.toLowerCase());
}

/**
 * Computes a deterministic 64-hex-char SHA-256 hash over normalized client cvars.
 */
export function computeFingerprintHash(
  cvars: Readonly<Record<string, string>>,
): string {
  const normalized = normalizeClientCvars(cvars);
  const entries = Object.keys(normalized)
    .sort()
    .map((key) => `${key}=${normalized[key]}`);
  const canonical = entries.length > 0 ? entries.join("\n") : "empty";
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function areNormalizedValuesEqual(
  cvarName: string,
  valA: string,
  valB: string,
): boolean {
  if (valA === valB) {
    return true;
  }
  if (NUMERIC_CVARS.has(cvarName)) {
    const numA = Number(valA);
    const numB = Number(valB);
    if (Number.isFinite(numA) && Number.isFinite(numB)) {
      return Math.abs(numA - numB) <= FLOAT_MATCH_TOLERANCE;
    }
  }
  if (cvarName === "discord_id") {
    return valA.toLowerCase() === valB.toLowerCase();
  }
  return false;
}

export interface ClientFingerprintMatchScore {
  similarityPct: number;
  matchedCvars: string[];
  informativeMatchedCvars: string[];
  informativeMatches: number;
  totalCompared: number;
  discordMatch: boolean;
  discordIdValue: string | null;
  isHighConfidence: boolean;
}

/**
 * Computes weighted similarity between two players' client settings snapshots.
 * Universal stock defaults are downweighted (0.25x total weight and 0.0625x
 * match weight) so 25/25 stock configs score ~25% while partial-custom smurf
 * configs (e.g. 10 custom + 15 stock) still score high confidence (~84%+).
 */
export function scoreClientFingerprintMatch(
  cvarsA: Readonly<Record<string, string>>,
  cvarsB: Readonly<Record<string, string>>,
): ClientFingerprintMatchScore {
  const normA = normalizeClientCvars(cvarsA);
  const normB = normalizeClientCvars(cvarsB);

  const discordA = extractDiscordIdCvar(normA);
  const discordB = extractDiscordIdCvar(normB);
  const discordMatch =
    discordA !== null &&
    discordB !== null &&
    discordA.toLowerCase() === discordB.toLowerCase();

  let matchedWeight = 0;
  let totalWeight = 0;
  let totalCompared = 0;
  let informativeMatches = 0;
  const matchedCvars: string[] = [];
  const informativeMatchedCvars: string[] = [];

  for (const key of Object.keys(normA).sort()) {
    if (key === "discord_id") {
      continue;
    }
    const valA = normA[key];
    const valB = normB[key];
    if (valA === undefined || valB === undefined) {
      continue;
    }

    totalCompared++;
    const baseWeight = CVAR_WEIGHTS[key] ?? 1.0;
    const isMatch = areNormalizedValuesEqual(key, valA, valB);
    const bothStockDefault =
      isStockDefaultCvarValue(key, valA) && isStockDefaultCvarValue(key, valB);

    totalWeight += bothStockDefault
      ? baseWeight * STOCK_DEFAULT_MATCH_MULTIPLIER
      : baseWeight;
    if (isMatch) {
      matchedCvars.push(key);
      if (bothStockDefault) {
        matchedWeight +=
          baseWeight *
          STOCK_DEFAULT_MATCH_MULTIPLIER *
          STOCK_DEFAULT_MATCH_MULTIPLIER;
      } else {
        matchedWeight += baseWeight;
        informativeMatches++;
        informativeMatchedCvars.push(key);
      }
    }
  }

  informativeMatchedCvars.sort(
    (a, b) => (CVAR_WEIGHTS[b] ?? 1.0) - (CVAR_WEIGHTS[a] ?? 1.0) || a.localeCompare(b),
  );

  const rawPct = totalWeight > 0 ? (matchedWeight / totalWeight) * 100 : 0;
  const similarityPct = Math.max(0, Math.min(100, Math.round(rawPct)));
  const isHighConfidence =
    discordMatch ||
    (similarityPct >= 75 && informativeMatches >= 3 && totalCompared >= 6);

  return {
    similarityPct,
    matchedCvars,
    informativeMatchedCvars,
    informativeMatches,
    totalCompared,
    discordMatch,
    discordIdValue: discordMatch ? discordA : null,
    isHighConfidence,
  };
}

export interface FingerprintCandidateSnapshot {
  steamId: string;
  playerNameRaw: string;
  playerNameClean: string;
  cvars: Readonly<Record<string, string>>;
  collectedAt: Date | string | number;
  isBanned?: boolean;
}

export interface SuspiciousFingerprintMatch {
  steamIdA: string;
  playerNameRawA: string;
  playerNameCleanA: string;
  isBannedA: boolean;
  collectedAtA: number;
  steamIdB: string;
  playerNameRawB: string;
  playerNameCleanB: string;
  isBannedB: boolean;
  collectedAtB: number;
  similarityPct: number;
  matchedCvars: string[];
  informativeMatchedCvars: string[];
  informativeMatches: number;
  totalCompared: number;
  discordMatch: boolean;
  discordIdValue: string | null;
  isHighConfidence: boolean;
  involvesBanned: boolean;
  isBanEvasion: boolean;
}

export interface FindSuspiciousFingerprintMatchesOptions {
  bannedSteamIds?: ReadonlySet<string>;
  inspectSteamId?: string | null;
  minSimilarityPct?: number;
  maxResults?: number;
}

function toEpochMs(value: Date | string | number): number {
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === "number") {
    return value < 1e12 ? value * 1000 : value;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Compares distinct SteamID snapshots to surface suspected smurf, alt, and
 * ban-evasion pairs, prioritizing actively banned accounts and exact `discord_id` matches.
 */
export function findSuspiciousFingerprintMatches(
  snapshots: readonly FingerprintCandidateSnapshot[],
  options: FindSuspiciousFingerprintMatchesOptions = {},
): SuspiciousFingerprintMatch[] {
  const minSimilarityPct = options.minSimilarityPct ?? 75;
  const maxResults = options.maxResults ?? 100;
  const inspectSteamId = options.inspectSteamId?.trim() || null;
  const bannedSet = options.bannedSteamIds;

  // Deduplicate to latest snapshot per SteamID
  const latestBySteam = new Map<
    string,
    {
      steamId: string;
      playerNameRaw: string;
      playerNameClean: string;
      cvars: Readonly<Record<string, string>>;
      collectedAtMs: number;
      isBanned: boolean;
    }
  >();

  for (const snap of snapshots) {
    const collectedAtMs = toEpochMs(snap.collectedAt);
    const isBanned = Boolean(snap.isBanned || bannedSet?.has(snap.steamId));
    const existing = latestBySteam.get(snap.steamId);
    if (!existing || collectedAtMs >= existing.collectedAtMs) {
      latestBySteam.set(snap.steamId, {
        steamId: snap.steamId,
        playerNameRaw: snap.playerNameRaw,
        playerNameClean: snap.playerNameClean,
        cvars: snap.cvars,
        collectedAtMs,
        isBanned: isBanned || Boolean(existing?.isBanned),
      });
    } else if (isBanned && !existing.isBanned) {
      existing.isBanned = true;
    }
  }

  const deduped = [...latestBySteam.values()].sort((a, b) =>
    a.steamId.localeCompare(b.steamId),
  );

  const matches: SuspiciousFingerprintMatch[] = [];

  for (let i = 0; i < deduped.length; i++) {
    const a = deduped[i]!;
    for (let j = i + 1; j < deduped.length; j++) {
      const b = deduped[j]!;

      if (
        inspectSteamId &&
        a.steamId !== inspectSteamId &&
        b.steamId !== inspectSteamId
      ) {
        continue;
      }

      const score = scoreClientFingerprintMatch(a.cvars, b.cvars);
      const qualifies =
        score.discordMatch ||
        score.isHighConfidence ||
        (score.similarityPct >= minSimilarityPct &&
          score.informativeMatches >= 3 &&
          score.totalCompared >= 6);

      if (!qualifies) {
        continue;
      }

      const involvesBanned = a.isBanned || b.isBanned;
      const isBanEvasion = a.isBanned !== b.isBanned;

      // Put unbanned suspect (or inspected SteamID) first when comparing banned vs unbanned
      const swapOrder =
        (a.isBanned && !b.isBanned) ||
        (inspectSteamId !== null && b.steamId === inspectSteamId && a.steamId !== inspectSteamId && !a.isBanned);

      const first = swapOrder ? b : a;
      const second = swapOrder ? a : b;

      matches.push({
        steamIdA: first.steamId,
        playerNameRawA: first.playerNameRaw,
        playerNameCleanA: first.playerNameClean,
        isBannedA: first.isBanned,
        collectedAtA: first.collectedAtMs,
        steamIdB: second.steamId,
        playerNameRawB: second.playerNameRaw,
        playerNameCleanB: second.playerNameClean,
        isBannedB: second.isBanned,
        collectedAtB: second.collectedAtMs,
        similarityPct: score.similarityPct,
        matchedCvars: score.matchedCvars,
        informativeMatchedCvars: score.informativeMatchedCvars,
        informativeMatches: score.informativeMatches,
        totalCompared: score.totalCompared,
        discordMatch: score.discordMatch,
        discordIdValue: score.discordIdValue,
        isHighConfidence: score.isHighConfidence,
        involvesBanned,
        isBanEvasion,
      });
    }
  }

  matches.sort((x, y) => {
    // 1. Active ban evasion (banned <-> unbanned) first
    if (x.isBanEvasion !== y.isBanEvasion) {
      return x.isBanEvasion ? -1 : 1;
    }
    // 2. Any match involving a banned account
    if (x.involvesBanned !== y.involvesBanned) {
      return x.involvesBanned ? -1 : 1;
    }
    // 3. Exact discord_id match
    if (x.discordMatch !== y.discordMatch) {
      return x.discordMatch ? -1 : 1;
    }
    // 4. High confidence flag
    if (x.isHighConfidence !== y.isHighConfidence) {
      return x.isHighConfidence ? -1 : 1;
    }
    // 5. Higher similarity score & informative matches
    return (
      y.similarityPct - x.similarityPct ||
      y.informativeMatches - x.informativeMatches ||
      x.steamIdA.localeCompare(y.steamIdA) ||
      x.steamIdB.localeCompare(y.steamIdB)
    );
  });

  return matches.slice(0, maxResults);
}
