import { describe, expect, it } from "vitest";
import {
  WEAPON_KEYS,
  WEAPONS,
  WEAPONS_ORDERED,
  calculateAccuracy,
  getWeaponMetadata,
  isWeaponKey,
} from "../src/index.js";

describe("Warfork weapon utilities", () => {
  it("defines metadata for all 8 Warfork weapons in display order", () => {
    expect(WEAPON_KEYS).toEqual(["gb", "mg", "rg", "gl", "rl", "pg", "lg", "eb"]);
    expect(WEAPONS_ORDERED.map((w) => w.key)).toEqual([
      "gb",
      "mg",
      "rg",
      "gl",
      "rl",
      "pg",
      "lg",
      "eb",
    ]);
    expect(getWeaponMetadata("eb")).toEqual({
      key: "eb",
      shortLabel: "EB",
      name: "Electrobolt",
      displayOrder: 8,
    });
    expect(WEAPONS.rl.shortLabel).toBe("RL");
    expect(isWeaponKey("lg")).toBe(true);
    expect(isWeaponKey("bfg")).toBe(false);
  });

  it("computes accuracy ratio and safely handles zero or invalid shots", () => {
    expect(calculateAccuracy(6, 12)).toBeCloseTo(0.5);
    expect(calculateAccuracy(0, 0)).toBe(0);
    expect(calculateAccuracy(5, 0)).toBe(0);
    expect(calculateAccuracy(0, 20)).toBe(0);
    expect(calculateAccuracy(-1, 10)).toBe(0);
    expect(calculateAccuracy(10, -5)).toBe(0);
    expect(calculateAccuracy(Number.NaN, 10)).toBe(0);
  });
});
