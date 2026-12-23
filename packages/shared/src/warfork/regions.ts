export const REGIONS = [
  "eu-west",
  "eu-east",
  "na-west",
  "na-central",
  "na-east",
] as const;

export type RegionSlug = (typeof REGIONS)[number];

/**
 * Regions currently exposed in the Web UI and public `/api/v1/*` endpoints.
 * Ordered by display priority (first entry is the default view).
 * Adding another sub-region here automatically expands its continent group's labels.
 */
export const ENABLED_REGIONS = [
  "na-east",
  "eu-west",
] as const satisfies readonly RegionSlug[];

export type EnabledRegionSlug = (typeof ENABLED_REGIONS)[number];

export const DEFAULT_REGION: EnabledRegionSlug = "na-east";

export const REGION_LABELS: Readonly<Record<RegionSlug, string>> = {
  "eu-west": "EU-West",
  "eu-east": "EU-East",
  "na-west": "NA-West",
  "na-central": "NA-Central",
  "na-east": "NA-East",
};

const REGION_GROUPS: Readonly<Record<RegionSlug, string>> = {
  "eu-west": "EU",
  "eu-east": "EU",
  "na-west": "NA",
  "na-central": "NA",
  "na-east": "NA",
};

const REGION_SET: ReadonlySet<string> = new Set(REGIONS);
const ENABLED_REGION_SET: ReadonlySet<string> = new Set(ENABLED_REGIONS);

const LEGACY_REGION_ALIASES: Readonly<Record<string, RegionSlug>> = {
  eu: "eu-west",
  na: "na-east",
};

/**
 * Type guard checking whether a string is one of the canonical region slugs.
 */
export function isValidRegion(value: string): value is RegionSlug {
  return REGION_SET.has(value);
}

/**
 * Type guard checking whether a string is one of the publicly enabled region slugs.
 */
export function isEnabledRegion(value: string): value is EnabledRegionSlug {
  return ENABLED_REGION_SET.has(value);
}

/**
 * Normalizes a region string (including legacy aliases like "EU" -> "eu-west")
 * to a canonical RegionSlug, or returns null if unrecognized.
 */
export function normalizeRegionSlug(
  value: string | null | undefined,
): RegionSlug | null {
  if (typeof value !== "string") {
    return null;
  }
  const cleaned = value.trim().toLowerCase().replace(/_/g, "-");
  if (isValidRegion(cleaned)) {
    return cleaned;
  }
  return LEGACY_REGION_ALIASES[cleaned] ?? null;
}

/**
 * Returns the human-readable label for a region slug.
 * When only one region in a continent group (EU or NA) is enabled, it collapses
 * to the macro label ("EU" or "NA"); once 2+ regions in that group are enabled,
 * labels automatically expand to their full sub-region names (e.g. "NA-East").
 * Disabled regions always retain their full canonical label.
 */
export function getRegionLabel(
  region: string,
  enabledRegions: readonly RegionSlug[] = ENABLED_REGIONS,
): string {
  const canonical = isValidRegion(region)
    ? region
    : normalizeRegionSlug(region);
  if (!canonical) {
    const trimmed = region.trim();
    return trimmed.length > 0 ? trimmed : region;
  }

  if (enabledRegions.includes(canonical)) {
    const group = REGION_GROUPS[canonical];
    const enabledInGroup = new Set(
      enabledRegions.filter((r) => REGION_GROUPS[r] === group),
    );
    if (enabledInGroup.size === 1) {
      return group;
    }
  }

  return REGION_LABELS[canonical];
}
