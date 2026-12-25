import { stripWarforkColors, type MatchLog } from "@warfork-ranked/shared";

export const DEFAULT_DEMO_TIMESTAMP_TOLERANCE_MS = 5 * 60 * 1000;
export const DEFAULT_DEMO_MIN_STABLE_AGE_MS = 15_000;

export interface DemoFileCandidate {
  filename: string;
  sizeBytes?: number | null;
  mtimeMs?: number | null;
}

export interface ParsedDemoFilename {
  filename: string;
  timestampMs: number;
  gametype: string;
  map: string;
  rest: string;
}

export interface DemoMatchOptions {
  timestampToleranceMs?: number;
}

const DEMO_PREFIX_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})_(.+)\.wfdz22$/i;

const GENERIC_REMAINDER_REGEX = /^([^_]+)_([^_]+)_(.+)$/;

const KNOWN_COMPOUND_GAMETYPES: readonly string[] = ["duel_ranked"];

const GAMETYPE_DEMO_ALIASES: Readonly<Record<string, readonly string[]>> = {
  duel: ["duel", "duel_ranked"],
};

function parseUtcTimestamp(
  yearStr: string,
  monthStr: string,
  dayStr: string,
  hourStr: string,
  minuteStr: string,
): number | null {
  const year = Number.parseInt(yearStr, 10);
  const month = Number.parseInt(monthStr, 10);
  const day = Number.parseInt(dayStr, 10);
  const hour = Number.parseInt(hourStr, 10);
  const minute = Number.parseInt(minuteStr, 10);

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59
  ) {
    return null;
  }

  const timestampMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const date = new Date(timestampMs);

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute
  ) {
    return null;
  }

  return timestampMs;
}

function extractDemoPrefix(filename: string): {
  timestampMs: number;
  remainder: string;
} | null {
  const match = DEMO_PREFIX_REGEX.exec(filename);
  if (!match) {
    return null;
  }

  const [, yearStr, monthStr, dayStr, hourStr, minuteStr, remainder] = match;
  if (!yearStr || !monthStr || !dayStr || !hourStr || !minuteStr || !remainder) {
    return null;
  }

  const timestampMs = parseUtcTimestamp(
    yearStr,
    monthStr,
    dayStr,
    hourStr,
    minuteStr,
  );
  if (timestampMs === null) {
    return null;
  }

  return { timestampMs, remainder };
}

/**
 * Parses a Warfork demo filename following the standard format:
 * YYYY-MM-DD_HH-MM_{gametype}_{map}_{players_and_suffix}.wfdz22
 */
export function parseDemoFilename(filename: string): ParsedDemoFilename | null {
  const prefix = extractDemoPrefix(filename);
  if (!prefix) {
    return null;
  }

  const lowerRemainder = prefix.remainder.toLowerCase();
  for (const compoundGt of KNOWN_COMPOUND_GAMETYPES) {
    if (lowerRemainder.startsWith(`${compoundGt}_`)) {
      const gametype = prefix.remainder.slice(0, compoundGt.length);
      const afterGt = prefix.remainder.slice(compoundGt.length + 1);
      const sepIndex = afterGt.indexOf("_");
      if (sepIndex <= 0 || sepIndex === afterGt.length - 1) {
        return null;
      }
      const map = afterGt.slice(0, sepIndex);
      const rest = afterGt.slice(sepIndex + 1);
      return {
        filename,
        timestampMs: prefix.timestampMs,
        gametype,
        map,
        rest,
      };
    }
  }

  const parts = GENERIC_REMAINDER_REGEX.exec(prefix.remainder);
  if (!parts) {
    return null;
  }

  const [, gametype, map, rest] = parts;
  if (!gametype || !map || !rest) {
    return null;
  }

  return {
    filename,
    timestampMs: prefix.timestampMs,
    gametype,
    map,
    rest,
  };
}

/**
 * Normalizes a Warfork nickname or demo name segment by stripping ^0-^9 color codes
 * and converting non-alphanumeric runs into underscores.
 */
export function normalizeNameForDemoMatch(rawName: string): string {
  return stripWarforkColors(rawName)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

const EMPTY_DEMO_NAME_PLACEHOLDERS: ReadonlySet<string> = new Set([
  "",
  "unnamed",
  "player",
]);

function normalizeDemoSegment(segment: string): string {
  return segment
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function doesPlayerMatchSingleSide(
  normalizedPlayerName: string,
  rawSide: string,
): boolean {
  const normalizedSide = normalizeDemoSegment(rawSide);
  if (!normalizedPlayerName) {
    return EMPTY_DEMO_NAME_PLACEHOLDERS.has(normalizedSide);
  }
  if (!normalizedSide) {
    return false;
  }
  return doesPlayerMatchDemoSegment(
    normalizedPlayerName,
    normalizedSide,
    normalizedSide.replace(/_/g, ""),
    tokenizeNormalized(normalizedSide),
  );
}

function tokenizeNormalized(normalized: string): string[] {
  return normalized.split("_").filter((token) => token.length > 0);
}

function doesPlayerMatchDemoSegment(
  normalizedPlayerName: string,
  normalizedRest: string,
  compactRest: string,
  restTokens: readonly string[],
): boolean {
  if (!normalizedPlayerName) {
    return false;
  }

  if (normalizedRest.includes(normalizedPlayerName)) {
    return true;
  }

  const compactPlayer = normalizedPlayerName.replace(/_/g, "");
  if (compactPlayer.length > 0 && compactRest.includes(compactPlayer)) {
    return true;
  }

  const playerTokens = tokenizeNormalized(normalizedPlayerName);
  if (playerTokens.length === 0) {
    return false;
  }

  const significantTokens = playerTokens.filter((token) => token.length >= 2);
  const tokensToMatch =
    significantTokens.length > 0 ? significantTokens : playerTokens;

  return tokensToMatch.every((token) =>
    restTokens.some((restToken) => restToken === token || restToken.includes(token)),
  );
}

function extractRestForMatch(
  remainder: string,
  gametype: string,
  gametypeVariant: string,
  map: string,
): string | null {
  const lowerRemainder = remainder.toLowerCase();
  const lowerMap = map.toLowerCase();
  const lowerGametype = gametype.toLowerCase();
  const lowerVariant = gametypeVariant.toLowerCase();

  const allowedGametypes = new Set<string>([lowerGametype, lowerVariant]);
  for (const alias of GAMETYPE_DEMO_ALIASES[lowerGametype] ?? []) {
    allowedGametypes.add(alias);
  }
  for (const alias of GAMETYPE_DEMO_ALIASES[lowerVariant] ?? []) {
    allowedGametypes.add(alias);
  }

  for (const gt of allowedGametypes) {
    const expectedPrefix = `${gt}_${lowerMap}_`;
    if (lowerRemainder.startsWith(expectedPrefix)) {
      const rest = remainder.slice(expectedPrefix.length);
      return rest.length > 0 ? rest : null;
    }
  }

  return null;
}

export interface DemoStabilityObservation {
  sizeBytes: number | null;
  mtimeMs: number | null;
  firstSeenAtMs: number;
}

/**
 * Returns true once a demo file's mtime is at least `minAgeMs` older than `nowMs`,
 * indicating the Warfork server has finished flushing and closing the file.
 */
export function isDemoFileStable(
  mtimeMs: number,
  nowMs: number,
  minAgeMs: number = DEFAULT_DEMO_MIN_STABLE_AGE_MS,
): boolean {
  if (
    !Number.isFinite(mtimeMs) ||
    !Number.isFinite(nowMs) ||
    !Number.isFinite(minAgeMs)
  ) {
    return false;
  }
  return nowMs - mtimeMs >= minAgeMs;
}

/**
 * Determines whether a demo candidate is finished writing using EITHER:
 * 1. mtime age >= `minAgeMs` relative to `nowMs`, OR
 * 2. unchanged positive `sizeBytes` + `mtimeMs` observed across polls for at least
 *    `minAgeMs` on the hub's own clock (immune to fast game-server clocks).
 */
export function isDemoCandidateStable(
  candidate: DemoFileCandidate,
  nowMs: number,
  observationCache: Map<string, DemoStabilityObservation>,
  minAgeMs: number = DEFAULT_DEMO_MIN_STABLE_AGE_MS,
): boolean {
  const sizeBytes =
    typeof candidate.sizeBytes === "number" && Number.isFinite(candidate.sizeBytes)
      ? candidate.sizeBytes
      : null;
  const mtimeMs =
    typeof candidate.mtimeMs === "number" && Number.isFinite(candidate.mtimeMs)
      ? candidate.mtimeMs
      : null;

  const prev = observationCache.get(candidate.filename);
  const unchanged =
    prev !== undefined &&
    prev.sizeBytes === sizeBytes &&
    prev.mtimeMs === mtimeMs;
  const obs: DemoStabilityObservation = unchanged
    ? prev
    : { sizeBytes, mtimeMs, firstSeenAtMs: nowMs };
  observationCache.set(candidate.filename, obs);

  if (mtimeMs !== null && isDemoFileStable(mtimeMs, nowMs, minAgeMs)) {
    return true;
  }

  if (
    unchanged &&
    sizeBytes !== null &&
    sizeBytes > 0 &&
    Number.isFinite(nowMs) &&
    Number.isFinite(minAgeMs) &&
    nowMs - obs.firstSeenAtMs >= minAgeMs
  ) {
    return true;
  }

  return false;
}

/**
 * Matches a validated MatchLog against a list of available `.wfdz22` demo candidates.
 *
 * Rules:
 * 1. If `match.demoFilename` is non-null and exists in `candidates`, return it directly.
 * 2. Otherwise, filter candidates by matching gametype & map (case-insensitive),
 *    timestamp within `±5 minutes` of `match.startedAt`, and fuzzy-matching sanitized
 *    player names (with Warfork ^0-^9 color codes stripped).
 * 3. Return `null` cleanly if no candidate matches confidently.
 */
export function matchDemoFile(
  match: MatchLog,
  candidates: readonly DemoFileCandidate[],
  options: DemoMatchOptions = {},
): DemoFileCandidate | null {
  if (candidates.length === 0) {
    return null;
  }

  // Rule 1: Direct filename match when populated in the match log
  if (match.demoFilename !== null) {
    const directMatch = candidates.find(
      (candidate) => candidate.filename === match.demoFilename,
    );
    if (directMatch) {
      return directMatch;
    }
  }

  // Rule 2: Fallback matching by gametype, map, timestamp tolerance, and player names
  const startedAtMs = Date.parse(match.startedAt);
  if (!Number.isFinite(startedAtMs)) {
    return null;
  }

  const toleranceMs =
    options.timestampToleranceMs ?? DEFAULT_DEMO_TIMESTAMP_TOLERANCE_MS;

  const allPlayers = match.teams.flatMap((team) => team.players);
  if (allPlayers.length === 0) {
    return null;
  }

  const normalizedPlayers = allPlayers.map((player) =>
    normalizeNameForDemoMatch(player.rawName),
  );
  const hasNonAsciiEmptyPlayer = normalizedPlayers.some(
    (name) => name.length === 0,
  );

  let bestCandidate: DemoFileCandidate | null = null;
  let bestTimeDiffMs = Number.POSITIVE_INFINITY;

  for (const candidate of candidates) {
    const prefix = extractDemoPrefix(candidate.filename);
    if (!prefix) {
      continue;
    }

    const timeDiffMs = Math.abs(prefix.timestampMs - startedAtMs);
    if (timeDiffMs > toleranceMs) {
      continue;
    }

    const rest = extractRestForMatch(
      prefix.remainder,
      match.gametype,
      match.gametypeVariant,
      match.map,
    );
    if (!rest) {
      continue;
    }

    // Strip optional trailing _autoNNNN suffix before comparing player names
    const restWithoutAuto = rest.replace(/_auto\d+$/i, "");

    let allPlayersMatched = false;
    if (hasNonAsciiEmptyPlayer) {
      const vsSplit = restWithoutAuto.split(/_vs_/i);
      if (normalizedPlayers.length === 2 && vsSplit.length === 2) {
        const [p0, p1] = normalizedPlayers as [string, string];
        const [sideA, sideB] = vsSplit as [string, string];
        allPlayersMatched =
          (doesPlayerMatchSingleSide(p0, sideA) &&
            doesPlayerMatchSingleSide(p1, sideB)) ||
          (doesPlayerMatchSingleSide(p0, sideB) &&
            doesPlayerMatchSingleSide(p1, sideA));
      } else if (
        normalizedPlayers.length === 1 &&
        normalizedPlayers[0] === "" &&
        vsSplit.length === 1
      ) {
        allPlayersMatched = doesPlayerMatchSingleSide("", restWithoutAuto);
      }
    } else {
      const normalizedRest = normalizeDemoSegment(restWithoutAuto);
      const compactRest = normalizedRest.replace(/_/g, "");
      const restTokens = tokenizeNormalized(normalizedRest);

      allPlayersMatched = normalizedPlayers.every((playerName) =>
        doesPlayerMatchDemoSegment(
          playerName,
          normalizedRest,
          compactRest,
          restTokens,
        ),
      );
    }

    if (!allPlayersMatched) {
      continue;
    }

    if (
      timeDiffMs < bestTimeDiffMs ||
      (timeDiffMs === bestTimeDiffMs &&
        bestCandidate !== null &&
        candidate.filename.localeCompare(bestCandidate.filename) < 0)
    ) {
      bestCandidate = candidate;
      bestTimeDiffMs = timeDiffMs;
    }
  }

  return bestCandidate;
}
