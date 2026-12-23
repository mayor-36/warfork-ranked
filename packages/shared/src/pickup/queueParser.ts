import {
  DEFAULT_REGION,
  ENABLED_REGIONS,
  normalizeRegionSlug,
  type RegionSlug,
} from "../warfork/regions.js";
import {
  PICKUP_MAPPOOL_SLUG_REGEX,
  RESERVED_MAPPOOL_SLUG_SET,
} from "./schemas.js";

const KNOWN_UNSUPPORTED_GAMETYPES: ReadonlySet<string> = new Set([
  "tdm",
  "ca",
  "ctf",
  "ffa",
  "bomb",
  "race",
]);

export interface ParseQueueSpecDefaults {
  playerDefaultRegion?: string | null;
  serverDefaultRegion?: string | null;
  allowedRegions?: readonly string[] | null;
  enabledRegions?: readonly RegionSlug[];
}

export interface ParsedQueueSpec {
  gametype: "duel";
  region: RegionSlug;
  mappoolSlug: string | null;
}

export type ParseQueueSpecErrorCode =
  | "unsupported_gametype"
  | "invalid_region"
  | "region_not_enabled"
  | "region_not_allowed"
  | "invalid_mappool_slug"
  | "too_many_arguments";

export type ParseQueueSpecResult =
  | { ok: true; spec: ParsedQueueSpec }
  | { ok: false; code: ParseQueueSpecErrorCode; error: string };

function isValidMappoolSlug(token: string): boolean {
  return (
    PICKUP_MAPPOOL_SLUG_REGEX.test(token) &&
    !RESERVED_MAPPOOL_SLUG_SET.has(token)
  );
}

function resolveDefaultRegion(
  defaults: ParseQueueSpecDefaults,
  enabledSet: ReadonlySet<RegionSlug>,
  allowedSet: ReadonlySet<RegionSlug> | null,
): RegionSlug | null {
  const candidates = [
    defaults.playerDefaultRegion,
    defaults.serverDefaultRegion,
    DEFAULT_REGION,
  ];

  for (const raw of candidates) {
    const normalized = normalizeRegionSlug(raw);
    if (!normalized || !enabledSet.has(normalized)) {
      continue;
    }
    if (allowedSet && !allowedSet.has(normalized)) {
      continue;
    }
    return normalized;
  }

  if (allowedSet) {
    for (const region of allowedSet) {
      if (enabledSet.has(region)) {
        return region;
      }
    }
    return null;
  }

  const firstEnabled = enabledSet.values().next().value;
  return firstEnabled ?? null;
}

/**
 * Parses slash arguments or classic text pickup queue syntax into a canonical
 * `{ gametype: "duel", region, mappoolSlug }` specification.
 */
export function parseQueueSpec(
  rawInput: string,
  defaults: ParseQueueSpecDefaults = {},
): ParseQueueSpecResult {
  const enabledList = defaults.enabledRegions ?? ENABLED_REGIONS;
  const enabledSet: ReadonlySet<RegionSlug> = new Set(enabledList);

  let allowedSet: Set<RegionSlug> | null = null;
  if (defaults.allowedRegions && defaults.allowedRegions.length > 0) {
    allowedSet = new Set<RegionSlug>();
    for (const rawAllowed of defaults.allowedRegions) {
      const normalized = normalizeRegionSlug(rawAllowed);
      if (normalized) {
        allowedSet.add(normalized);
      }
    }
  }

  const tokens = rawInput
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  if (tokens.length > 3) {
    return {
      ok: false,
      code: "too_many_arguments",
      error: "Too many queue arguments. Expected format: [duel] [region] [mappool].",
    };
  }

  let remaining = tokens;
  if (remaining[0] === "duel") {
    remaining = remaining.slice(1);
  } else if (remaining.length === 3) {
    return {
      ok: false,
      code: "unsupported_gametype",
      error: `Unsupported gametype "${remaining[0]}". Only "duel" queues are supported.`,
    };
  }

  let resolvedRegion: RegionSlug | null;
  let mappoolSlug: string | null = null;
  let regionWasExplicit = false;

  if (remaining.length === 0) {
    resolvedRegion = resolveDefaultRegion(defaults, enabledSet, allowedSet);
  } else if (remaining.length === 1) {
    const token = remaining[0]!;
    const maybeRegion = normalizeRegionSlug(token);
    if (maybeRegion) {
      resolvedRegion = maybeRegion;
      regionWasExplicit = true;
    } else if (KNOWN_UNSUPPORTED_GAMETYPES.has(token)) {
      return {
        ok: false,
        code: "unsupported_gametype",
        error: `Unsupported gametype "${token}". Only "duel" queues are supported.`,
      };
    } else if (isValidMappoolSlug(token)) {
      resolvedRegion = resolveDefaultRegion(defaults, enabledSet, allowedSet);
      mappoolSlug = token;
    } else {
      return {
        ok: false,
        code: "invalid_mappool_slug",
        error: `Unrecognized region or invalid mappool slug "${token}".`,
      };
    }
  } else {
    const [first, second] = remaining as [string, string];
    const maybeRegion = normalizeRegionSlug(first);
    if (!maybeRegion) {
      if (KNOWN_UNSUPPORTED_GAMETYPES.has(first)) {
        return {
          ok: false,
          code: "unsupported_gametype",
          error: `Unsupported gametype "${first}". Only "duel" queues are supported.`,
        };
      }
      return {
        ok: false,
        code: "invalid_region",
        error: `Unrecognized region "${first}".`,
      };
    }
    if (!isValidMappoolSlug(second)) {
      return {
        ok: false,
        code: "invalid_mappool_slug",
        error: `Invalid mappool slug "${second}".`,
      };
    }
    resolvedRegion = maybeRegion;
    mappoolSlug = second;
    regionWasExplicit = true;
  }

  if (!resolvedRegion) {
    return {
      ok: false,
      code: allowedSet ? "region_not_allowed" : "region_not_enabled",
      error: "No enabled pickup region is available for this channel.",
    };
  }

  if (!enabledSet.has(resolvedRegion)) {
    return {
      ok: false,
      code: "region_not_enabled",
      error: `Region "${resolvedRegion}" is not currently enabled.`,
    };
  }

  if (allowedSet && !allowedSet.has(resolvedRegion)) {
    return {
      ok: false,
      code: "region_not_allowed",
      error: regionWasExplicit
        ? `Region "${resolvedRegion}" is not allowed in this channel.`
        : "No allowed pickup region is available in this channel.",
    };
  }

  return {
    ok: true,
    spec: {
      gametype: "duel",
      region: resolvedRegion,
      mappoolSlug,
    },
  };
}
