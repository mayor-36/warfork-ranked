import { describe, expect, it } from "vitest";
import {
  DEFAULT_REGION,
  ENABLED_REGIONS,
  REGION_LABELS,
  REGIONS,
  getRegionLabel,
  isEnabledRegion,
  isValidRegion,
  normalizeRegionSlug,
} from "../src/index.js";

describe("Warfork region definitions", () => {
  it("defines the 5 canonical regions, enabled launch regions, and default region", () => {
    expect(REGIONS).toEqual([
      "eu-west",
      "eu-east",
      "na-west",
      "na-central",
      "na-east",
    ]);
    expect(ENABLED_REGIONS).toEqual(["na-east", "eu-west"]);
    expect(DEFAULT_REGION).toBe("na-east");
    expect(REGION_LABELS).toEqual({
      "eu-west": "EU-West",
      "eu-east": "EU-East",
      "na-west": "NA-West",
      "na-central": "NA-Central",
      "na-east": "NA-East",
    });
  });

  it("validates canonical region slugs strictly via isValidRegion", () => {
    for (const region of REGIONS) {
      expect(isValidRegion(region)).toBe(true);
    }

    expect(isValidRegion("EU")).toBe(false);
    expect(isValidRegion("EU-West")).toBe(false);
    expect(isValidRegion("global")).toBe(false);
    expect(isValidRegion("asia")).toBe(false);
    expect(isValidRegion("")).toBe(false);
  });

  it("validates enabled launch region slugs strictly via isEnabledRegion", () => {
    expect(isEnabledRegion("na-east")).toBe(true);
    expect(isEnabledRegion("eu-west")).toBe(true);

    expect(isEnabledRegion("eu-east")).toBe(false);
    expect(isEnabledRegion("na-west")).toBe(false);
    expect(isEnabledRegion("na-central")).toBe(false);
    expect(isEnabledRegion("eu")).toBe(false);
    expect(isEnabledRegion("na")).toBe(false);
    expect(isEnabledRegion("")).toBe(false);
  });

  it("normalizes canonical slugs and legacy EU alias via normalizeRegionSlug", () => {
    expect(normalizeRegionSlug("eu-west")).toBe("eu-west");
    expect(normalizeRegionSlug("  NA-East  ")).toBe("na-east");
    expect(normalizeRegionSlug("na_central")).toBe("na-central");
    expect(normalizeRegionSlug("EU")).toBe("eu-west");
    expect(normalizeRegionSlug("eu")).toBe("eu-west");
    expect(normalizeRegionSlug("NA")).toBe("na-east");
    expect(normalizeRegionSlug("na")).toBe("na-east");

    expect(normalizeRegionSlug("global")).toBeNull();
    expect(normalizeRegionSlug("asia")).toBeNull();
    expect(normalizeRegionSlug("")).toBeNull();
    expect(normalizeRegionSlug(null)).toBeNull();
    expect(normalizeRegionSlug(undefined)).toBeNull();
  });

  it("collapses single-region continent groups to NA/EU and preserves disabled/fallback labels", () => {
    expect(getRegionLabel("na-east")).toBe("NA");
    expect(getRegionLabel("eu-west")).toBe("EU");
    expect(getRegionLabel("EU")).toBe("EU");

    // Disabled regions keep full canonical labels so they never collide with collapsed active ones
    expect(getRegionLabel("eu-east")).toBe("EU-East");
    expect(getRegionLabel("na-west")).toBe("NA-West");
    expect(getRegionLabel("na-central")).toBe("NA-Central");

    // Unknown regions fall back safely
    expect(getRegionLabel("ap-east")).toBe("ap-east");
  });

  it("expands continent labels automatically when 2+ sub-regions in that group are enabled", () => {
    const naExpanded = ["na-west", "na-east", "eu-west"] as const;
    expect(getRegionLabel("na-west", naExpanded)).toBe("NA-West");
    expect(getRegionLabel("na-east", naExpanded)).toBe("NA-East");
    expect(getRegionLabel("eu-west", naExpanded)).toBe("EU");

    expect(getRegionLabel("eu-west", REGIONS)).toBe("EU-West");
    expect(getRegionLabel("eu-east", REGIONS)).toBe("EU-East");
    expect(getRegionLabel("na-west", REGIONS)).toBe("NA-West");
    expect(getRegionLabel("na-central", REGIONS)).toBe("NA-Central");
    expect(getRegionLabel("na-east", REGIONS)).toBe("NA-East");
    expect(getRegionLabel("EU", REGIONS)).toBe("EU-West");
  });
});
