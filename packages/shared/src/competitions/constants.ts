import { isValidRegion, type RegionSlug } from "../warfork/regions.js";

export const COMPETITION_TYPES = ["cup"] as const;
export type CompetitionType = (typeof COMPETITION_TYPES)[number];

export const COMPETITION_SUPER_REGIONS = ["eu", "na"] as const;
export type CompetitionSuperRegion = (typeof COMPETITION_SUPER_REGIONS)[number];

export const SUPER_REGION_MEMBERS: Readonly<
  Record<CompetitionSuperRegion, readonly RegionSlug[]>
> = {
  eu: ["eu-west", "eu-east"],
  na: ["na-west", "na-central", "na-east"],
};

export const SUPER_REGION_LABELS: Readonly<
  Record<CompetitionSuperRegion, string>
> = {
  eu: "EU",
  na: "NA",
};

export const COMPETITION_STATUSES = [
  "draft",
  "registration",
  "check_in",
  "check_in_closed",
  "ceremonial_dm",
  "in_progress",
  "completed",
  "cancelled",
] as const;
export type CompetitionStatus = (typeof COMPETITION_STATUSES)[number];

export const CUP_FORMATS = ["single_elim", "double_elim"] as const;
export type CupFormat = (typeof CUP_FORMATS)[number];

export const CUP_SEEDING_MODES = ["auto_ordinal", "manual"] as const;
export type CupSeedingMode = (typeof CUP_SEEDING_MODES)[number];

export const CUP_REGISTRATION_STATUSES = [
  "registered",
  "waitlisted",
  "checked_in",
  "no_show",
  "withdrawn",
  "disqualified",
] as const;
export type CupRegistrationStatus = (typeof CUP_REGISTRATION_STATUSES)[number];

export const CUP_MATCH_BRACKET_SECTIONS = [
  "winners",
  "losers",
  "grand_final",
  "third_place",
] as const;
export type CupMatchBracketSection =
  (typeof CUP_MATCH_BRACKET_SECTIONS)[number];

export const CUP_MATCH_STATUSES = [
  "pending",
  "ready",
  "in_progress",
  "completed",
  "bye",
] as const;
export type CupMatchStatus = (typeof CUP_MATCH_STATUSES)[number];

export const CUP_MATCH_GAME_SOURCES = [
  "auto_pulled",
  "manual_linked",
  "manual_score",
] as const;
export type CupMatchGameSource = (typeof CUP_MATCH_GAME_SOURCES)[number];

export const CUP_VOD_POV_MODES = [
  "player1",
  "player2",
  "auto_chase",
] as const;
export type CupVodPovMode = (typeof CUP_VOD_POV_MODES)[number];

export const CUP_VOD_TIERS = ["720p60", "1080p60"] as const;
export type CupVodTier = (typeof CUP_VOD_TIERS)[number];

export const CUP_VOD_CODECS = ["h264", "hevc"] as const;
export type CupVodCodec = (typeof CUP_VOD_CODECS)[number];

export const CUP_VOD_STATUSES = [
  "queued",
  "rendering",
  "ready",
  "failed",
  "expired",
  "cancelled",
] as const;
export type CupVodStatus = (typeof CUP_VOD_STATUSES)[number];

export const CUP_BEST_OF_VALUES = [1, 3, 5, 7] as const;
export type CupBestOf = (typeof CUP_BEST_OF_VALUES)[number];

export const CUP_GRAND_FINAL_MODES = [
  "bracket_reset",
  "upper_advantage",
] as const;
export type CupGrandFinalMode = (typeof CUP_GRAND_FINAL_MODES)[number];

export const CUP_VETO_MODES = ["none", "ban_first", "pick_first"] as const;
export type CupVetoMode = (typeof CUP_VETO_MODES)[number];

export const CUP_VETO_VENUES = [
  "either",
  "discord_only",
  "ingame_only",
] as const;
export type CupVetoVenue = (typeof CUP_VETO_VENUES)[number];

export const CUP_CEREMONIAL_DM_STATUSES = [
  "pending",
  "provisioned",
  "in_progress",
  "completed",
  "skipped",
] as const;
export type CupCeremonialDmStatus = (typeof CUP_CEREMONIAL_DM_STATUSES)[number];

export const CUP_CEREMONIAL_DM_RESULT_SOURCES = [
  "auto_pulled",
  "manual_linked",
  "manual_score",
] as const;
export type CupCeremonialDmResultSource =
  (typeof CUP_CEREMONIAL_DM_RESULT_SOURCES)[number];

export const CUP_VETO_STATUSES = [
  "pending",
  "in_progress",
  "completed",
] as const;
export type CupVetoStatus = (typeof CUP_VETO_STATUSES)[number];

export const CUP_VETO_RECORDED_VENUES = [
  "discord",
  "ingame",
  "manual",
] as const;
export type CupVetoRecordedVenue = (typeof CUP_VETO_RECORDED_VENUES)[number];

export const CUP_CEREMONIAL_DM_MIN_TIME_LIMIT = 3;
export const CUP_CEREMONIAL_DM_MAX_TIME_LIMIT = 30;
export const CUP_CEREMONIAL_DM_DEFAULT_TIME_LIMIT = 10;
export const CUP_CEREMONIAL_DM_MAX_SINGLE_SERVER_PLAYERS = 16;

export interface StockDmMapEntry {
  readonly slug: string;
  readonly displayName: string;
}

/**
 * Built-in Warfork stock `wfdm*` maps bundled with every game server (`data0_21*.pk3`).
 * Used exclusively for Ceremonial DM map selection, validation, and server provisioning —
 * never added to the ranked `maps` table or public `/maps` catalog.
 */
export const CUP_STOCK_WFDM_MAPS: readonly StockDmMapEntry[] = [
  { slug: "wfdm1", displayName: "Flew over" },
  { slug: "wfdm2", displayName: "Le Dream On" },
  { slug: "wfdm3", displayName: "Deeper Underground" },
  { slug: "wfdm4", displayName: "Hazard" },
  { slug: "wfdm5", displayName: "viciious' lair" },
  { slug: "wfdm6", displayName: "deeemsix" },
  { slug: "wfdm7", displayName: "Crocinus bridge" },
  { slug: "wfdm8", displayName: "Baxandall" },
  { slug: "wfdm9", displayName: "Supersym" },
  { slug: "wfdm10", displayName: "Deflected" },
  { slug: "wfdm11", displayName: "Warehouse: C" },
  { slug: "wfdm12", displayName: "Courtyard" },
  { slug: "wfdm13", displayName: "Get Up, Stand Up" },
  { slug: "wfdm14", displayName: "Reflected" },
  { slug: "wfdm15", displayName: "Simply Put" },
  { slug: "wfdm16", displayName: "The Deepest Underground" },
  { slug: "wfdm17", displayName: "Le Toxiquet" },
  { slug: "wfdm18", displayName: "Praxtor" },
  { slug: "wfdm19", displayName: "Beyond the Lair" },
  { slug: "wfdm20", displayName: "Retrophobopolis" },
] as const;

export const CUP_STOCK_WFDM_MAP_SLUG_SET: ReadonlySet<string> = new Set(
  CUP_STOCK_WFDM_MAPS.map((m) => m.slug),
);

export function isStockWfdmMap(slug: string): boolean {
  return CUP_STOCK_WFDM_MAP_SLUG_SET.has(slug.trim().toLowerCase());
}

export const CUP_MIN_PLAYERS_LIMIT = 2;
export const CUP_MAX_PLAYERS_LIMIT = 128;
export const CUP_DEFAULT_MIN_PLAYERS = 4;
export const CUP_DEFAULT_MAX_PLAYERS = 32;
export const CUP_CEREMONIAL_DM_MIN_PLAYERS_GT_MIN = 1;
export const CUP_CEREMONIAL_DM_MIN_PLAYERS_GT_MAX = CUP_MAX_PLAYERS_LIMIT - 1;

export const CUP_MIN_CHECK_IN_MINUTES = 5;
export const CUP_MAX_CHECK_IN_MINUTES = 240;
export const CUP_DEFAULT_CHECK_IN_MINUTES = 30;

export const CUP_MIN_MAPPOOL_SIZE = 1;
export const CUP_MAX_MAPPOOL_SIZE = 32;

export const ACTIVE_COMPETITION_MAPPOOL_STATUSES = [
  "registration",
  "check_in",
  "check_in_closed",
  "ceremonial_dm",
  "in_progress",
] as const;

export const COMPETITION_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{2,47}$/;
export const COMPETITION_POOL_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const COMPETITION_MAP_SLUG_REGEX = /^[a-z0-9_-]{1,64}$/;

export const COMPETITION_RESERVED_SLUGS = [
  "manage",
  "new",
  "host",
  "default",
  "api",
  "cups",
  "ladders",
  "leagues",
  "showmatches",
] as const;
export const COMPETITION_RESERVED_SLUG_SET: ReadonlySet<string> = new Set(
  COMPETITION_RESERVED_SLUGS,
);

export const EXTERNAL_VOD_ALLOWED_HOSTS = [
  "youtube.com",
  "www.youtube.com",
  "youtu.be",
  "twitch.tv",
  "www.twitch.tv",
  "vimeo.com",
] as const;
export const EXTERNAL_VOD_ALLOWED_HOST_SET: ReadonlySet<string> = new Set(
  EXTERNAL_VOD_ALLOWED_HOSTS,
);

export const COMPETITION_EVENT_NOTIFY_CHANNEL = "warfork_competition_event";

export interface CupVodChapter {
  title: string;
  startSec: number;
  timestamp: string;
}

const COMPETITION_SUPER_REGION_SET: ReadonlySet<string> = new Set(
  COMPETITION_SUPER_REGIONS,
);

const REGION_TO_SUPER_REGION: Readonly<
  Record<RegionSlug, CompetitionSuperRegion>
> = {
  "eu-west": "eu",
  "eu-east": "eu",
  "na-west": "na",
  "na-central": "na",
  "na-east": "na",
};

export function isValidCompetitionSuperRegion(
  value: string,
): value is CompetitionSuperRegion {
  return COMPETITION_SUPER_REGION_SET.has(value);
}

export function getSuperRegionForRegion(
  region: RegionSlug,
): CompetitionSuperRegion {
  return REGION_TO_SUPER_REGION[region];
}

export type CompetitionRegionValidationResult =
  | {
      ok: true;
      superRegion: CompetitionSuperRegion;
      regions: RegionSlug[];
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Validates that a competition selects at least one canonical region and that
 * every selected region strictly belongs to the declared super-region (`eu` or `na`).
 * Deduplicates entries while preserving order.
 */
export function validateCompetitionRegions(
  superRegion: string,
  regions: readonly string[],
): CompetitionRegionValidationResult {
  const normalizedSuper = superRegion.trim().toLowerCase();
  if (!isValidCompetitionSuperRegion(normalizedSuper)) {
    return {
      ok: false,
      error: `Invalid super-region "${superRegion}". Allowed values: ${COMPETITION_SUPER_REGIONS.join(", ")}.`,
    };
  }

  if (regions.length < 1) {
    return {
      ok: false,
      error: "At least one region must be selected.",
    };
  }

  const allowedSet = new Set<string>(SUPER_REGION_MEMBERS[normalizedSuper]);
  const deduped: RegionSlug[] = [];
  const seen = new Set<RegionSlug>();

  for (const raw of regions) {
    const cleaned = raw.trim().toLowerCase();
    if (!isValidRegion(cleaned)) {
      return {
        ok: false,
        error: `Invalid region "${raw}".`,
      };
    }
    if (!allowedSet.has(cleaned)) {
      return {
        ok: false,
        error: `Region "${cleaned}" does not belong to super-region "${normalizedSuper}". Allowed: ${SUPER_REGION_MEMBERS[normalizedSuper].join(", ")}.`,
      };
    }
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      deduped.push(cleaned);
    }
  }

  return {
    ok: true,
    superRegion: normalizedSuper,
    regions: deduped,
  };
}

/**
 * Evaluates whether a cup's Ceremonial DM round should trigger given the final
 * checked-in bracket player count and optional `> N` threshold (`null` = always).
 */
export function shouldTriggerCeremonialDm(
  enabled: boolean,
  minPlayersGt: number | null | undefined,
  checkedInCount: number,
): boolean {
  if (!enabled) {
    return false;
  }
  if (minPlayersGt === null || minPlayersGt === undefined) {
    return true;
  }
  return checkedInCount > minPlayersGt;
}
