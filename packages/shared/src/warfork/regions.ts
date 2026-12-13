export const REGIONS = [
  "eu-west",
  "eu-east",
  "na-west",
  "na-central",
  "na-east",
] as const;

export type RegionSlug = (typeof REGIONS)[number];

export const DEFAULT_REGION: RegionSlug = "eu-west";

export const REGION_LABELS: Readonly<Record<RegionSlug, string>> = {
  "eu-west": "EU-West",
  "eu-east": "EU-East",
  "na-west": "NA-West",
  "na-central": "NA-Central",
  "na-east": "NA-East",
};

const REGION_SET: ReadonlySet<string> = new Set(REGIONS);

const LEGACY_REGION_ALIASES: Readonly<Record<string, RegionSlug>> = {
  eu: "eu-west",
};

/**
 * Type guard checking whether a string is one of the canonical region slugs.
 */
export function isValidRegion(value: string): value is RegionSlug {
  return REGION_SET.has(value);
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
 * Returns the human-readable label for a region slug (e.g. "eu-west" -> "EU-West").
 * Falls back gracefully for unknown/future region slugs stored in the database.
 */
export function getRegionLabel(region: string): string {
  if (isValidRegion(region)) {
    return REGION_LABELS[region];
  }
  const normalized = normalizeRegionSlug(region);
  if (normalized) {
    return REGION_LABELS[normalized];
  }
  const trimmed = region.trim();
  return trimmed.length > 0 ? trimmed : region;
}
