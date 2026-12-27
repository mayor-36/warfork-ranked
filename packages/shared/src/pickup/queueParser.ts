import {
  DEFAULT_REGION,
  ENABLED_REGIONS,
  normalizeRegionSlug,
  type RegionSlug,
} from "../warfork/regions.js";
import { sanitizeEchoInput } from "./format.js";
import {
  isSupportedPickupGametype,
  isUnrankedGametype,
  KNOWN_UNSUPPORTED_GAMETYPES,
  RESERVED_MAPPOOL_SLUG_SET,
  UNRANKED_ANY_REGION,
  type PickupGametype,
} from "./schemas.js";

// Matches both manual pickup_mappools (2-32 chars) and live competition slugs (3-48 chars)
const PICKUP_QUEUE_MAPPOOL_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{1,47}$/;

const KNOWN_UNSUPPORTED_GAMETYPE_SET: ReadonlySet<string> = new Set(
  KNOWN_UNSUPPORTED_GAMETYPES,
);

const SINGLE_TOKEN_GAMETYPE_ALIASES: Readonly<Record<string, PickupGametype>> =
  {
    duel: "duel",
    ranked: "duel",
    "ranked-duel": "duel",
    ranked_duel: "duel",
    rduel: "duel",
    "unranked-duel": "unranked-duel",
    unranked_duel: "unranked-duel",
    uduel: "unranked-duel",
    bomb: "unranked-bomb",
    "unranked-bomb": "unranked-bomb",
    unranked_bomb: "unranked-bomb",
    ubomb: "unranked-bomb",
  };

export interface ParseQueueSpecDefaults {
  playerDefaultRegion?: string | null;
  playerMostPlayedRegion?: string | null;
  playerMostPlayedRegions?: readonly string[] | null;
  serverDefaultRegion?: string | null;
  allowedRegions?: readonly string[] | null;
  enabledRegions?: readonly RegionSlug[];
  allowedGametypes?: readonly PickupGametype[] | null;
}

export interface ParsedQueueSpec {
  gametype: PickupGametype;
  region: RegionSlug | typeof UNRANKED_ANY_REGION;
  mappoolSlug: string | null;
}

export type ParseQueueSpecErrorCode =
  | "unsupported_gametype"
  | "gametype_not_allowed"
  | "mappool_not_supported"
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
    PICKUP_QUEUE_MAPPOOL_SLUG_REGEX.test(token) &&
    !RESERVED_MAPPOOL_SLUG_SET.has(token)
  );
}

function normalizeAllowedGametypes(
  allowedGametypes?: readonly PickupGametype[] | null,
): PickupGametype[] {
  if (!allowedGametypes || allowedGametypes.length === 0) {
    return ["duel"];
  }
  const out: PickupGametype[] = [];
  const seen = new Set<PickupGametype>();
  for (const g of allowedGametypes) {
    if (isSupportedPickupGametype(g) && !seen.has(g)) {
      seen.add(g);
      out.push(g);
    }
  }
  return out.length > 0 ? out : ["duel"];
}

function getDefaultGametype(allowed: readonly PickupGametype[]): PickupGametype {
  if (allowed.length === 1) {
    return allowed[0]!;
  }
  if (allowed.includes("duel")) {
    return "duel";
  }
  return allowed[0] ?? "duel";
}

function formatGametypeDisplayLabel(gametype: PickupGametype): string {
  switch (gametype) {
    case "duel":
      return "Ranked Duel";
    case "unranked-duel":
      return "Unranked Duel";
    case "unranked-bomb":
      return "Unranked Bomb";
  }
}

type GametypePrefixResolution =
  | {
      ok: true;
      gametype: PickupGametype;
      remaining: string[];
      wasExplicit: boolean;
    }
  | {
      ok: false;
      code: "unsupported_gametype";
      error: string;
    };

function consumeGametypePrefix(
  tokens: readonly string[],
  allowed: readonly PickupGametype[],
): GametypePrefixResolution {
  if (tokens.length === 0) {
    return {
      ok: true,
      gametype: getDefaultGametype(allowed),
      remaining: [],
      wasExplicit: false,
    };
  }

  const first = tokens[0]!;
  const second = tokens[1];

  // Two-word gametype aliases
  if (first === "ranked" && second === "duel") {
    return {
      ok: true,
      gametype: "duel",
      remaining: tokens.slice(2),
      wasExplicit: true,
    };
  }
  if (first === "unranked") {
    if (second === "duel") {
      return {
        ok: true,
        gametype: "unranked-duel",
        remaining: tokens.slice(2),
        wasExplicit: true,
      };
    }
    if (second === "bomb") {
      return {
        ok: true,
        gametype: "unranked-bomb",
        remaining: tokens.slice(2),
        wasExplicit: true,
      };
    }
    return {
      ok: false,
      code: "unsupported_gametype",
      error:
        'Please specify "unranked-duel" or "unranked-bomb" (e.g. `/add gametype:unranked-duel` or `!add bomb`).',
    };
  }

  // Single-word gametype aliases
  const alias = SINGLE_TOKEN_GAMETYPE_ALIASES[first];
  if (alias) {
    return {
      ok: true,
      gametype: alias,
      remaining: tokens.slice(1),
      wasExplicit: true,
    };
  }

  if (KNOWN_UNSUPPORTED_GAMETYPE_SET.has(first)) {
    return {
      ok: false,
      code: "unsupported_gametype",
      error: `Unsupported gametype "${sanitizeEchoInput(first, 32)}". Supported modes: Ranked Duel, Unranked Duel, and Unranked Bomb.`,
    };
  }

  return {
    ok: true,
    gametype: getDefaultGametype(allowed),
    remaining: [...tokens],
    wasExplicit: false,
  };
}

function resolveDefaultRegion(
  defaults: ParseQueueSpecDefaults,
  enabledSet: ReadonlySet<RegionSlug>,
  allowedSet: ReadonlySet<RegionSlug> | null,
): RegionSlug | null {
  const candidates: Array<string | null | undefined> = [
    defaults.playerDefaultRegion,
    defaults.playerMostPlayedRegion,
    ...(defaults.playerMostPlayedRegions ?? []),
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
 * Returns `true` when `parseQueueSpec(rawInput, ...)` would fall back to
 * default region resolution (i.e. Ranked Duel with no explicit region and the
 * input is not already invalid/unsupported). Always returns `false` for
 * region-agnostic unranked modes so callers skip player profile & match-history
 * DB queries.
 */
export function queueInputNeedsDefaultRegion(
  rawInput: string,
  allowedGametypes?: readonly PickupGametype[] | null,
): boolean {
  const tokens = rawInput
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  const allowed = normalizeAllowedGametypes(allowedGametypes);
  const prefix = consumeGametypePrefix(tokens, allowed);
  if (!prefix.ok) {
    return false;
  }

  if (!allowed.includes(prefix.gametype)) {
    return false;
  }

  if (isUnrankedGametype(prefix.gametype)) {
    return false;
  }

  const remaining = prefix.remaining;
  if (remaining.length > 2) {
    return false;
  }

  if (remaining.length === 0) {
    return true;
  }

  if (remaining.length === 1) {
    const token = remaining[0]!;
    return (
      normalizeRegionSlug(token) === null &&
      !KNOWN_UNSUPPORTED_GAMETYPE_SET.has(token) &&
      (token === "default" || isValidMappoolSlug(token))
    );
  }

  return false;
}

/**
 * Parses slash arguments or classic text pickup queue syntax into a canonical
 * `{ gametype, region, mappoolSlug }` specification supporting Ranked Duel,
 * Unranked Duel, and Unranked Bomb.
 */
export function parseQueueSpec(
  rawInput: string,
  defaults: ParseQueueSpecDefaults = {},
): ParseQueueSpecResult {
  const enabledList = defaults.enabledRegions ?? ENABLED_REGIONS;
  const enabledSet: ReadonlySet<RegionSlug> = new Set(enabledList);
  const allowedGametypes = normalizeAllowedGametypes(defaults.allowedGametypes);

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

  const prefix = consumeGametypePrefix(tokens, allowedGametypes);
  if (!prefix.ok) {
    return prefix;
  }

  const { gametype, remaining } = prefix;

  if (!allowedGametypes.includes(gametype)) {
    const allowedLabels = allowedGametypes
      .map(formatGametypeDisplayLabel)
      .join(", ");
    return {
      ok: false,
      code: "gametype_not_allowed",
      error: `**${formatGametypeDisplayLabel(gametype)}** queues are not enabled in this channel. Allowed mode(s): ${allowedLabels}.`,
    };
  }

  if (isUnrankedGametype(gametype)) {
    if (remaining.length > 0) {
      const firstExtra = remaining[0]!;
      const modeLabel = formatGametypeDisplayLabel(gametype);
      const shortAlias = gametype === "unranked-bomb" ? "bomb" : "uduel";
      const isRegionToken = normalizeRegionSlug(firstExtra) !== null;
      return {
        ok: false,
        code: isRegionToken ? "region_not_allowed" : "mappool_not_supported",
        error: `${modeLabel} is region-agnostic and does not use custom mappools — use \`/add gametype:${gametype}\` or \`!add ${shortAlias}\`.`,
      };
    }

    return {
      ok: true,
      spec: {
        gametype,
        region: UNRANKED_ANY_REGION,
        mappoolSlug: null,
      },
    };
  }

  // Ranked Duel parsing
  if (remaining.length > 2) {
    if (!prefix.wasExplicit && remaining.length === 3) {
      return {
        ok: false,
        code: "unsupported_gametype",
        error: `Unsupported gametype "${sanitizeEchoInput(remaining[0] ?? "", 32)}". Supported modes: Ranked Duel, Unranked Duel, and Unranked Bomb.`,
      };
    }
    return {
      ok: false,
      code: "too_many_arguments",
      error:
        "Too many queue arguments. Expected format: [duel] [region] [mappool].",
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
    } else if (KNOWN_UNSUPPORTED_GAMETYPE_SET.has(token)) {
      return {
        ok: false,
        code: "unsupported_gametype",
        error: `Unsupported gametype "${sanitizeEchoInput(token, 32)}". Supported modes: Ranked Duel, Unranked Duel, and Unranked Bomb.`,
      };
    } else if (token === "default") {
      resolvedRegion = resolveDefaultRegion(defaults, enabledSet, allowedSet);
      mappoolSlug = null;
    } else if (isValidMappoolSlug(token)) {
      resolvedRegion = resolveDefaultRegion(defaults, enabledSet, allowedSet);
      mappoolSlug = token;
    } else {
      return {
        ok: false,
        code: "invalid_mappool_slug",
        error: `Unrecognized region or invalid mappool slug "${sanitizeEchoInput(token, 32)}".`,
      };
    }
  } else {
    const [first, second] = remaining as [string, string];
    const maybeRegion = normalizeRegionSlug(first);
    if (!maybeRegion) {
      if (KNOWN_UNSUPPORTED_GAMETYPE_SET.has(first)) {
        return {
          ok: false,
          code: "unsupported_gametype",
          error: `Unsupported gametype "${sanitizeEchoInput(first, 32)}". Supported modes: Ranked Duel, Unranked Duel, and Unranked Bomb.`,
        };
      }
      return {
        ok: false,
        code: "invalid_region",
        error: `Unrecognized region "${sanitizeEchoInput(first, 32)}".`,
      };
    }
    if (second === "default") {
      resolvedRegion = maybeRegion;
      mappoolSlug = null;
      regionWasExplicit = true;
    } else if (!isValidMappoolSlug(second)) {
      return {
        ok: false,
        code: "invalid_mappool_slug",
        error: `Invalid mappool slug "${sanitizeEchoInput(second, 32)}".`,
      };
    } else {
      resolvedRegion = maybeRegion;
      mappoolSlug = second;
      regionWasExplicit = true;
    }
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
