import { describe, expect, it } from "vitest";
import {
  DEFAULT_REGION,
  REGION_LABELS,
  REGIONS,
  getRegionLabel,
  isValidRegion,
  normalizeRegionSlug,
} from "../src/index.js";

describe("Warfork region definitions", () => {
  it("defines the 5 canonical regions and default region", () => {
    expect(REGIONS).toEqual([
      "eu-west",
      "eu-east",
      "na-west",
      "na-central",
      "na-east",
    ]);
    expect(DEFAULT_REGION).toBe("eu-west");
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

  it("normalizes canonical slugs and legacy EU alias via normalizeRegionSlug", () => {
    expect(normalizeRegionSlug("eu-west")).toBe("eu-west");
    expect(normalizeRegionSlug("  NA-East  ")).toBe("na-east");
    expect(normalizeRegionSlug("na_central")).toBe("na-central");
    expect(normalizeRegionSlug("EU")).toBe("eu-west");
    expect(normalizeRegionSlug("eu")).toBe("eu-west");

    expect(normalizeRegionSlug("global")).toBeNull();
    expect(normalizeRegionSlug("asia")).toBeNull();
    expect(normalizeRegionSlug("")).toBeNull();
    expect(normalizeRegionSlug(null)).toBeNull();
    expect(normalizeRegionSlug(undefined)).toBeNull();
  });

  it("formats human-readable labels and falls back safely for future regions", () => {
    expect(getRegionLabel("eu-west")).toBe("EU-West");
    expect(getRegionLabel("eu-east")).toBe("EU-East");
    expect(getRegionLabel("na-west")).toBe("NA-West");
    expect(getRegionLabel("na-central")).toBe("NA-Central");
    expect(getRegionLabel("na-east")).toBe("NA-East");
    expect(getRegionLabel("EU")).toBe("EU-West");
    expect(getRegionLabel("ap-east")).toBe("ap-east");
  });
});
