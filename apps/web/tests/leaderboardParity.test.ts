import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq, inArray } from "drizzle-orm";
import {
  createDb,
  playerBans,
  playerProfiles,
  playerRatings,
  players,
  runMigrations,
  type Database,
} from "@warfork-ranked/db";
import { formatLeaderboardRank } from "../src/lib/format.js";
import {
  clearLeaderboardCache,
  getLeaderboard,
  normalizeLeaderboardRank,
} from "../src/lib/queries/leaderboard.js";

describe("P1B-03 leaderboard rank helpers", () => {
  it("normalizes provisional and null ranks to null instead of 0", () => {
    expect(normalizeLeaderboardRank(null, true)).toBeNull();
    expect(normalizeLeaderboardRank(1, true)).toBeNull();
    expect(normalizeLeaderboardRank(null, false)).toBeNull();
    expect(normalizeLeaderboardRank(undefined, false)).toBeNull();
    expect(normalizeLeaderboardRank(0, false)).toBeNull();
    expect(normalizeLeaderboardRank(-3, false)).toBeNull();
    expect(normalizeLeaderboardRank(1, false)).toBe(1);
    expect(normalizeLeaderboardRank("4", false)).toBe(4);
  });

  it("formats null rank as em-dash and numeric ranks with # prefix", () => {
    expect(formatLeaderboardRank(null)).toBe("—");
    expect(formatLeaderboardRank(1)).toBe("#1");
    expect(formatLeaderboardRank(12)).toBe("#12");
  });
});

interface RecordedQuery {
  text: string;
  values: unknown[];
}

function createFakeLeaderboardDb(
  mockRows: Array<{
    rank: number | null;
    steamId: string;
    latestName: string;
    latestNameRaw: string;
    steamAvatarHash?: string | null;
    countryCode: string | null;
    region: string;
    map: string;
    displayRating: number;
    peakDisplayRating: number;
    mu: number;
    sigma: number;
    ordinal: number;
    matchesPlayed: number;
    wins: number;
    losses: number;
    draws: number;
    isProvisional: boolean;
    lastMatchAt: Date;
  }>,
): { db: Database; queries: RecordedQuery[] } {
  const queries: RecordedQuery[] = [];
  const fakePool = {
    query: async (
      queryConfig: string | { text: string; values?: unknown[]; rowMode?: string },
      values?: unknown[],
    ) => {
      const text =
        typeof queryConfig === "string" ? queryConfig : queryConfig.text;
      const params =
        typeof queryConfig === "string"
          ? (values ?? [])
          : (queryConfig.values ?? []);
      const isArrayMode =
        typeof queryConfig !== "string" && queryConfig.rowMode === "array";

      queries.push({ text, values: params });

      const normalized = text.toLowerCase();

      if (normalized.includes("select count(")) {
        return {
          rows: isArrayMode ? [[mockRows.length]] : [{ total: mockRows.length }],
        };
      }

      if (normalized.includes('"ranked_leaderboard"')) {
        const rows = mockRows.map((r) =>
          isArrayMode
            ? [
                r.rank,
                r.steamId,
                r.latestName,
                r.latestNameRaw,
                r.steamAvatarHash ?? null,
                r.countryCode,
                r.region,
                r.map,
                r.displayRating,
                r.peakDisplayRating,
                r.mu,
                r.sigma,
                r.ordinal,
                r.matchesPlayed,
                r.wins,
                r.losses,
                r.draws,
                r.isProvisional,
                r.lastMatchAt,
              ]
            : r,
        );
        return { rows };
      }

      // Moderation / aliases / profiles / bans queries return empty
      return { rows: [] };
    },
  };

  return {
    db: drizzle(fakePool as never) as unknown as Database,
    queries,
  };
}

describe("P1B-03 getLeaderboard SQL and row mapping", () => {
  beforeEach(() => {
    clearLeaderboardCache();
  });

  const now = new Date("2026-12-25T00:00:00Z");
  const sampleInterleavedRows = [
    {
      rank: null,
      steamId: "76561198000000010",
      latestName: "ProvTop",
      latestNameRaw: "ProvTop",
      countryCode: null,
      region: "eu-west",
      map: "all",
      displayRating: 1850,
      peakDisplayRating: 1850,
      mu: 33.75,
      sigma: 5.5,
      ordinal: 17.25,
      matchesPlayed: 2,
      wins: 2,
      losses: 0,
      draws: 0,
      isProvisional: true,
      lastMatchAt: now,
    },
    {
      rank: 1,
      steamId: "76561198000000001",
      latestName: "CalibratedOne",
      latestNameRaw: "CalibratedOne",
      countryCode: "DE",
      region: "eu-west",
      map: "all",
      displayRating: 1750,
      peakDisplayRating: 1780,
      mu: 31.25,
      sigma: 2.5,
      ordinal: 23.75,
      matchesPlayed: 15,
      wins: 12,
      losses: 3,
      draws: 0,
      isProvisional: false,
      lastMatchAt: now,
    },
    {
      rank: null,
      steamId: "76561198000000011",
      latestName: "ProvMid",
      latestNameRaw: "ProvMid",
      countryCode: null,
      region: "eu-west",
      map: "all",
      displayRating: 1700,
      peakDisplayRating: 1700,
      mu: 30,
      sigma: 6,
      ordinal: 12,
      matchesPlayed: 3,
      wins: 2,
      losses: 1,
      draws: 0,
      isProvisional: true,
      lastMatchAt: now,
    },
    {
      rank: 2,
      steamId: "76561198000000002",
      latestName: "CalibratedTwo",
      latestNameRaw: "CalibratedTwo",
      countryCode: "FR",
      region: "eu-west",
      map: "all",
      displayRating: 1650,
      peakDisplayRating: 1660,
      mu: 28.75,
      sigma: 2.6,
      ordinal: 20.95,
      matchesPlayed: 10,
      wins: 7,
      losses: 3,
      draws: 0,
      isProvisional: false,
      lastMatchAt: now,
    },
  ];

  it("emits partitioned calibrated rank SQL and rating-interleaved ORDER BY for paginated queries", async () => {
    const { db, queries } = createFakeLeaderboardDb(sampleInterleavedRows);

    const res = await getLeaderboard(db, {
      region: "eu-west",
      limit: 50,
      offset: 0,
    });

    const pageQuery = queries.find(
      (q) =>
        q.text.includes('"ranked_leaderboard"') &&
        !q.text.toLowerCase().includes("select count("),
    );
    expect(pageQuery).toBeDefined();
    const sqlText = pageQuery!.text.toLowerCase();

    expect(sqlText).toContain(
      'case when "player_ratings"."is_provisional" then null else row_number() over (partition by "player_ratings"."is_provisional" order by "player_ratings"."display_rating" desc, "player_ratings"."wins" desc, "player_ratings"."steam_id" asc)::int end as "rank"',
    );
    expect(sqlText).toContain(
      'case\n        when "player_profiles"."country_code" is not null then "player_profiles"."country_code"\n        when coalesce("player_profiles"."country_code_overridden", false) then null\n        else "players"."country_code"\n      end as "country_code"',
    );
    expect(sqlText).toContain(
      'order by "ranked_leaderboard"."display_rating" desc, "ranked_leaderboard"."wins" desc, "ranked_leaderboard"."steam_id" asc',
    );
    expect(sqlText).not.toContain('order by "ranked_leaderboard"."rank"');

    expect(res.items.map((i) => ({ name: i.latestName, rank: i.rank, isProvisional: i.isProvisional }))).toEqual([
      { name: "ProvTop", rank: null, isProvisional: true },
      { name: "CalibratedOne", rank: 1, isProvisional: false },
      { name: "ProvMid", rank: null, isProvisional: true },
      { name: "CalibratedTwo", rank: 2, isProvisional: false },
    ]);
  });

  it("emits rating-interleaved ORDER BY and preserves null/calibrated ranks for search queries", async () => {
    const { db, queries } = createFakeLeaderboardDb(sampleInterleavedRows);

    const res = await getLeaderboard(db, {
      region: "eu-west",
      q: "Prov",
      limit: 50,
      offset: 0,
    });

    const searchQuery = queries.find((q) =>
      q.text.includes('"ranked_leaderboard"'),
    );
    expect(searchQuery).toBeDefined();
    const sqlText = searchQuery!.text.toLowerCase();

    expect(sqlText).toContain(
      'case when "player_ratings"."is_provisional" then null else row_number() over (partition by "player_ratings"."is_provisional" order by "player_ratings"."display_rating" desc, "player_ratings"."wins" desc, "player_ratings"."steam_id" asc)::int end as "rank"',
    );
    expect(sqlText).toContain(
      'case\n        when "player_profiles"."country_code" is not null then "player_profiles"."country_code"\n        when coalesce("player_profiles"."country_code_overridden", false) then null\n        else "players"."country_code"\n      end as "country_code"',
    );
    expect(sqlText).toContain(
      'order by "ranked_leaderboard"."display_rating" desc, "ranked_leaderboard"."wins" desc, "ranked_leaderboard"."steam_id" asc',
    );
    expect(sqlText).not.toContain('order by "ranked_leaderboard"."rank"');

    expect(res.items.map((i) => ({ name: i.latestName, rank: i.rank }))).toEqual([
      { name: "ProvTop", rank: null },
      { name: "ProvMid", rank: null },
    ]);
  });
});

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";
const describePg = TEST_DATABASE_URL ? describe : describe.skip;

describePg("P1B-03 leaderboard parity PostgreSQL integration", () => {
  let db: Database;
  let closeDb: () => Promise<void>;

  const TEST_SEASON = "p1b-03-parity-test";
  const STEAM_BANNED = "76561198990000001";
  const STEAM_PROV_TOP = "76561198990000002";
  const STEAM_CAL_1 = "76561198990000003";
  const STEAM_PROV_MID = "76561198990000004";
  const STEAM_CAL_2 = "76561198990000005";
  const STEAM_CAL_3 = "76561198990000006";
  const STEAM_CAL_4 = "76561198990000007";
  const ALL_TEST_STEAM_IDS = [
    STEAM_BANNED,
    STEAM_PROV_TOP,
    STEAM_CAL_1,
    STEAM_PROV_MID,
    STEAM_CAL_2,
    STEAM_CAL_3,
    STEAM_CAL_4,
  ];

  beforeAll(async () => {
    await runMigrations(TEST_DATABASE_URL);
    const conn = createDb(TEST_DATABASE_URL);
    db = conn.db;
    closeDb = conn.close;

    const now = new Date();
    await db
      .insert(players)
      .values([
        { steamId: STEAM_BANNED, latestName: "P1B03Banned", latestNameRaw: "P1B03Banned", countryCode: "US", firstSeenAt: now, lastSeenAt: now },
        { steamId: STEAM_PROV_TOP, latestName: "P1B03ProvTop", latestNameRaw: "P1B03ProvTop", countryCode: "SE", firstSeenAt: now, lastSeenAt: now },
        { steamId: STEAM_CAL_1, latestName: "P1B03CalOne", latestNameRaw: "P1B03CalOne", countryCode: "DE", firstSeenAt: now, lastSeenAt: now },
        { steamId: STEAM_PROV_MID, latestName: "P1B03ProvMid", latestNameRaw: "P1B03ProvMid", countryCode: "FR", firstSeenAt: now, lastSeenAt: now },
        { steamId: STEAM_CAL_2, latestName: "P1B03CalTwo", latestNameRaw: "P1B03CalTwo", countryCode: "GB", firstSeenAt: now, lastSeenAt: now },
        { steamId: STEAM_CAL_3, latestName: "P1B03CalThree", latestNameRaw: "P1B03CalThree", countryCode: null, firstSeenAt: now, lastSeenAt: now },
        { steamId: STEAM_CAL_4, latestName: "P1B03CalFour", latestNameRaw: "P1B03CalFour", countryCode: "PL", firstSeenAt: now, lastSeenAt: now },
      ])
      .onConflictDoNothing();

    await db
      .insert(playerProfiles)
      .values([
        // Manual override beats Steam default (DE -> JP)
        { steamId: STEAM_CAL_1, countryCode: "JP", countryCodeOverridden: true, createdAt: now, updatedAt: now },
        // Explicit hide suppresses Steam default (FR -> null)
        { steamId: STEAM_PROV_MID, countryCode: null, countryCodeOverridden: true, createdAt: now, updatedAt: now },
        // Auto (not overridden) inherits Steam default (GB -> GB)
        { steamId: STEAM_CAL_2, countryCode: null, countryCodeOverridden: false, createdAt: now, updatedAt: now },
      ])
      .onConflictDoNothing();

    await db.delete(playerRatings).where(eq(playerRatings.seasonId, TEST_SEASON));

    await db.insert(playerRatings).values([
      // Actively banned player with highest rating -> excluded completely
      {
        steamId: STEAM_BANNED,
        gametype: "duel",
        seasonId: TEST_SEASON,
        region: "eu-west",
        mapName: "all",
        mu: 40,
        sigma: 2.5,
        ordinal: 32.5,
        displayRating: 2100,
        peakDisplayRating: 2100,
        matchesPlayed: 20,
        wins: 19,
        losses: 1,
        draws: 0,
        isProvisional: false,
        lastMatchAt: now,
      },
      // Provisional above #1
      {
        steamId: STEAM_PROV_TOP,
        gametype: "duel",
        seasonId: TEST_SEASON,
        region: "eu-west",
        mapName: "all",
        mu: 35,
        sigma: 6,
        ordinal: 17,
        displayRating: 1900,
        peakDisplayRating: 1900,
        matchesPlayed: 2,
        wins: 2,
        losses: 0,
        draws: 0,
        isProvisional: true,
        lastMatchAt: now,
      },
      // Calibrated #1
      {
        steamId: STEAM_CAL_1,
        gametype: "duel",
        seasonId: TEST_SEASON,
        region: "eu-west",
        mapName: "all",
        mu: 32.5,
        sigma: 2.5,
        ordinal: 25,
        displayRating: 1800,
        peakDisplayRating: 1800,
        matchesPlayed: 15,
        wins: 12,
        losses: 3,
        draws: 0,
        isProvisional: false,
        lastMatchAt: now,
      },
      // Interleaved provisional between #1 and #2
      {
        steamId: STEAM_PROV_MID,
        gametype: "duel",
        seasonId: TEST_SEASON,
        region: "eu-west",
        mapName: "all",
        mu: 30,
        sigma: 5.5,
        ordinal: 13.5,
        displayRating: 1700,
        peakDisplayRating: 1700,
        matchesPlayed: 3,
        wins: 2,
        losses: 1,
        draws: 0,
        isProvisional: true,
        lastMatchAt: now,
      },
      // Calibrated tie-breakers: same displayRating (1600), wins DESC then steamId ASC
      {
        steamId: STEAM_CAL_2,
        gametype: "duel",
        seasonId: TEST_SEASON,
        region: "eu-west",
        mapName: "all",
        mu: 27.5,
        sigma: 2.5,
        ordinal: 20,
        displayRating: 1600,
        peakDisplayRating: 1600,
        matchesPlayed: 14,
        wins: 10,
        losses: 4,
        draws: 0,
        isProvisional: false,
        lastMatchAt: now,
      },
      {
        steamId: STEAM_CAL_3,
        gametype: "duel",
        seasonId: TEST_SEASON,
        region: "eu-west",
        mapName: "all",
        mu: 27.5,
        sigma: 2.5,
        ordinal: 20,
        displayRating: 1600,
        peakDisplayRating: 1600,
        matchesPlayed: 14,
        wins: 10,
        losses: 4,
        draws: 0,
        isProvisional: false,
        lastMatchAt: now,
      },
      {
        steamId: STEAM_CAL_4,
        gametype: "duel",
        seasonId: TEST_SEASON,
        region: "eu-west",
        mapName: "all",
        mu: 27.5,
        sigma: 2.5,
        ordinal: 20,
        displayRating: 1600,
        peakDisplayRating: 1600,
        matchesPlayed: 14,
        wins: 8,
        losses: 6,
        draws: 0,
        isProvisional: false,
        lastMatchAt: now,
      },
    ]);

    await db.insert(playerBans).values({
      steamId: STEAM_BANNED,
      createdBySteamId: STEAM_CAL_1,
      reason: "P1B-03 test ban",
      hideProfile: false,
    });
  }, 30_000);

  afterAll(async () => {
    await db
      .delete(playerRatings)
      .where(eq(playerRatings.seasonId, TEST_SEASON))
      .catch(() => {});
    await db
      .delete(playerBans)
      .where(eq(playerBans.steamId, STEAM_BANNED))
      .catch(() => {});
    await db
      .delete(playerProfiles)
      .where(inArray(playerProfiles.steamId, ALL_TEST_STEAM_IDS))
      .catch(() => {});
    await db
      .delete(players)
      .where(inArray(players.steamId, ALL_TEST_STEAM_IDS))
      .catch(() => {});
    await closeDb?.();
  });

  it("interleaves provisional rows with rank=null and assigns gapless calibrated ranks across pagination and search", async () => {
    clearLeaderboardCache();

    const full = await getLeaderboard(db, {
      region: "eu-west",
      seasonId: TEST_SEASON,
      limit: 50,
      offset: 0,
    });

    expect(full.total).toBe(6);
    expect(
      full.items.map((item) => ({
        steamId: item.steamId,
        rank: item.rank,
        isProvisional: item.isProvisional,
        countryCode: item.countryCode,
      })),
    ).toEqual([
      { steamId: STEAM_PROV_TOP, rank: null, isProvisional: true, countryCode: "SE" },
      { steamId: STEAM_CAL_1, rank: 1, isProvisional: false, countryCode: "JP" },
      { steamId: STEAM_PROV_MID, rank: null, isProvisional: true, countryCode: null },
      { steamId: STEAM_CAL_2, rank: 2, isProvisional: false, countryCode: "GB" },
      { steamId: STEAM_CAL_3, rank: 3, isProvisional: false, countryCode: null },
      { steamId: STEAM_CAL_4, rank: 4, isProvisional: false, countryCode: "PL" },
    ]);

    // Pagination keeps exact interleaved slice and gapless calibrated ranks
    const page2 = await getLeaderboard(db, {
      region: "eu-west",
      seasonId: TEST_SEASON,
      limit: 2,
      offset: 2,
    });
    expect(page2.items.map((i) => ({ steamId: i.steamId, rank: i.rank }))).toEqual([
      { steamId: STEAM_PROV_MID, rank: null },
      { steamId: STEAM_CAL_2, rank: 2 },
    ]);

    // Search preserves global calibrated ranks (not re-numbered from 1) and null for provisional
    const search = await getLeaderboard(db, {
      region: "eu-west",
      seasonId: TEST_SEASON,
      q: "P1B03CalFour",
    });
    expect(search.items).toHaveLength(1);
    expect(search.items[0]?.rank).toBe(4);

    const provSearch = await getLeaderboard(db, {
      region: "eu-west",
      seasonId: TEST_SEASON,
      q: "P1B03Prov",
    });
    expect(provSearch.items.map((i) => ({ steamId: i.steamId, rank: i.rank }))).toEqual([
      { steamId: STEAM_PROV_TOP, rank: null },
      { steamId: STEAM_PROV_MID, rank: null },
    ]);
  });
});
