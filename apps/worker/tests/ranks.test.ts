import { describe, expect, it } from "vitest";
import {
  buildRegionRatingsSnapshot,
  computeLeaderboardRankMap,
  computeSnapshotVersion,
} from "../src/ingest/ranks.js";

describe("computeLeaderboardRankMap", () => {
  it("ranks non-provisional players by displayRating DESC, wins DESC, steamId ASC", () => {
    const ranks = computeLeaderboardRankMap([
      {
        steamId: "76561198000000003",
        displayRating: 1600,
        wins: 10,
        isProvisional: false,
      },
      {
        steamId: "76561198000000001",
        displayRating: 1600,
        wins: 12,
        isProvisional: false,
      },
      {
        steamId: "76561198000000002",
        displayRating: 1600,
        wins: 12,
        isProvisional: false,
      },
      {
        steamId: "76561198000000004",
        displayRating: 1900,
        wins: 2,
        isProvisional: true,
      },
      {
        steamId: "76561198000000005",
        displayRating: 1750,
        wins: 20,
        isProvisional: false,
      },
    ]);

    expect(ranks.get("76561198000000005")).toBe(1);
    expect(ranks.get("76561198000000001")).toBe(2);
    expect(ranks.get("76561198000000002")).toBe(3);
    expect(ranks.get("76561198000000003")).toBe(4);
    expect(ranks.has("76561198000000004")).toBe(false);
  });
});

describe("buildRegionRatingsSnapshot", () => {
  it("builds overall and registered-map scopes with stable deterministic version", () => {
    const rows = [
      {
        steamId: "76561198000000002",
        mapName: "all",
        displayRating: 1580,
        wins: 2,
        isProvisional: true,
        matchesPlayed: 2,
      },
      {
        steamId: "76561198000000001",
        mapName: "all",
        displayRating: 1650,
        wins: 8,
        isProvisional: false,
        matchesPlayed: 10,
      },
      {
        steamId: "76561198000000001",
        mapName: "wfdm12",
        displayRating: 1720,
        wins: 5,
        isProvisional: false,
        matchesPlayed: 6,
      },
      {
        steamId: "76561198000000001",
        mapName: "unregistered_map",
        displayRating: 1600,
        wins: 1,
        isProvisional: true,
        matchesPlayed: 1,
      },
    ];

    const snapA = buildRegionRatingsSnapshot(rows, ["wfdm12", "wfdm2"], {
      region: "eu-west",
    });
    const snapB = buildRegionRatingsSnapshot([...rows].reverse(), ["wfdm2", "wfdm12"], {
      region: "eu-west",
    });

    expect(snapA.regionLabel).toBe("EU");
    expect(snapA.version).toBe(snapB.version);
    expect(snapA.version).toMatch(/^[0-9a-f]{16}$/);

    const p1 = snapA.players["76561198000000001"]!;
    expect(p1.overall).toEqual({
      displayRating: 1650,
      rank: 1,
      isProvisional: false,
      matchesPlayed: 10,
      provisionalThreshold: 5,
    });
    expect(p1.maps.wfdm12).toEqual({
      displayRating: 1720,
      rank: 1,
      isProvisional: false,
      matchesPlayed: 6,
      provisionalThreshold: 3,
    });
    expect(p1.maps.unregistered_map).toBeUndefined();

    const p2 = snapA.players["76561198000000002"]!;
    expect(p2.overall).toEqual({
      displayRating: 1580,
      rank: null,
      isProvisional: true,
      matchesPlayed: 2,
      provisionalThreshold: 5,
    });

    const changed = computeSnapshotVersion({
      ...snapA,
      players: {
        ...snapA.players,
        "76561198000000001": {
          ...p1,
          overall: { ...p1.overall!, displayRating: 1660 },
        },
      },
    });
    expect(changed).not.toBe(snapA.version);
  });

  it("includes mu and sigma when numeric on row and omits them when absent", () => {
    const snap = buildRegionRatingsSnapshot(
      [
        {
          steamId: "76561198000000001",
          mapName: "all",
          displayRating: 1650,
          wins: 8,
          isProvisional: false,
          matchesPlayed: 10,
          mu: 28.751234,
          sigma: 3.123456,
        },
        {
          steamId: "76561198000000002",
          mapName: "all",
          displayRating: 1500,
          wins: 0,
          isProvisional: true,
          matchesPlayed: 1,
        },
      ],
      ["wfdm12"],
      { region: "eu-west" },
    );

    expect(snap.players["76561198000000001"]?.overall).toEqual({
      displayRating: 1650,
      rank: 1,
      isProvisional: false,
      matchesPlayed: 10,
      provisionalThreshold: 5,
      mu: 28.7512,
      sigma: 3.1235,
    });
    expect(snap.players["76561198000000002"]?.overall).toEqual({
      displayRating: 1500,
      rank: null,
      isProvisional: true,
      matchesPlayed: 1,
      provisionalThreshold: 5,
    });
  });
});
