import { beforeEach, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Database } from "@warfork-ranked/db";
import type { XpAwardItem, XpCategoryTotals } from "@warfork-ranked/shared";
import {
  formatAdminJobSummary,
  getJobTypeLabel,
} from "../src/lib/admin/jobSummary.js";
import {
  clearXpLeaderboardCache,
  getMatchXpEvents,
  getPlayerXpProfile,
  getXpLeaderboard,
} from "../src/lib/queries/xp.js";

interface RecordedQuery {
  text: string;
  values: unknown[];
}

interface MockXpLeaderboardRow {
  rank: number;
  steamId: string;
  latestName: string;
  latestNameRaw: string;
  steamAvatarHash?: string | null;
  countryCode: string | null;
  totalXp: number;
  level: number;
  matchesXpCount: number;
  lastXpAt: Date;
}

function createFakeXpLeaderboardDb(options: {
  rows: MockXpLeaderboardRow[];
  slurRules?: Array<{ id: number; normalizedTerm: string; matchMode: string }>;
  aliases?: Array<{ steamId: string; name: string; nameRaw: string }>;
}): { db: Database; queries: RecordedQuery[] } {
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

      if (normalized.includes("from \"slur_rules\"")) {
        const rules = options.slurRules ?? [];
        return {
          rows: rules.map((r) =>
            isArrayMode ? [r.id, r.normalizedTerm, r.matchMode] : r,
          ),
        };
      }

      if (normalized.includes("from \"player_aliases\"")) {
        const aliases = options.aliases ?? [];
        return {
          rows: aliases.map((a) =>
            isArrayMode ? [a.steamId, a.name, a.nameRaw] : a,
          ),
        };
      }

      if (normalized.includes("select count(")) {
        return {
          rows: isArrayMode
            ? [[options.rows.length]]
            : [{ total: options.rows.length }],
        };
      }

      if (normalized.includes('"ranked_xp_leaderboard"')) {
        return {
          rows: options.rows.map((r) =>
            isArrayMode
              ? [
                  r.rank,
                  r.steamId,
                  r.latestName,
                  r.latestNameRaw,
                  r.steamAvatarHash ?? null,
                  r.countryCode,
                  r.totalXp,
                  r.level,
                  r.matchesXpCount,
                  r.lastXpAt,
                ]
              : r,
          ),
        };
      }

      return { rows: [] };
    },
  };

  return {
    db: drizzle(fakePool as never) as unknown as Database,
    queries,
  };
}

describe("Phase 7 getXpLeaderboard SQL, ordering, ban exclusion, search & slur filtering", () => {
  beforeEach(() => {
    clearXpLeaderboardCache();
  });

  const t1 = new Date("2026-12-20T12:00:00Z");
  const t2 = new Date("2026-12-21T12:00:00Z");

  const sampleRows: MockXpLeaderboardRow[] = [
    {
      rank: 1,
      steamId: "76561198000000001",
      latestName: "Alpha",
      latestNameRaw: "^1Alpha",
      countryCode: "DE",
      totalXp: 1500,
      level: 6,
      matchesXpCount: 5,
      lastXpAt: t1,
    },
    {
      rank: 2,
      steamId: "76561198000000002",
      latestName: "Bravo",
      latestNameRaw: "Bravo",
      countryCode: "US",
      totalXp: 1500,
      level: 6,
      matchesXpCount: 6,
      lastXpAt: t2,
    },
    {
      rank: 3,
      steamId: "76561198000000003",
      latestName: "Charlie",
      latestNameRaw: "Charlie",
      countryCode: null,
      totalXp: 300,
      level: 2,
      matchesXpCount: 1,
      lastXpAt: t2,
    },
  ];

  it("emits global total_xp DESC, last_xp_at ASC, steam_id ASC ordering and excludes actively banned players", async () => {
    const { db, queries } = createFakeXpLeaderboardDb({ rows: sampleRows });

    const res = await getXpLeaderboard(db, { limit: 50, offset: 0 });

    const pageQuery = queries.find(
      (q) =>
        q.text.includes('"ranked_xp_leaderboard"') &&
        !q.text.toLowerCase().includes("select count("),
    );
    expect(pageQuery).toBeDefined();
    const sqlText = pageQuery!.text.toLowerCase();

    expect(sqlText).toContain(
      'row_number() over (order by "player_xp"."total_xp" desc, "player_xp"."last_xp_at" asc, "player_xp"."steam_id" asc)::int as "rank"',
    );
    expect(sqlText).toContain("from player_bans pb");
    expect(sqlText).toContain("pb.revoked_at is null");
    expect(sqlText).toContain(
      'order by "ranked_xp_leaderboard"."total_xp" desc, "ranked_xp_leaderboard"."last_xp_at" asc, "ranked_xp_leaderboard"."steam_id" asc',
    );

    expect(res.total).toBe(3);
    expect(res.items.map((i) => ({ rank: i.rank, steamId: i.steamId, level: i.level, totalXp: i.totalXp }))).toEqual([
      { rank: 1, steamId: "76561198000000001", level: 6, totalXp: 1500 },
      { rank: 2, steamId: "76561198000000002", level: 6, totalXp: 1500 },
      { rank: 3, steamId: "76561198000000003", level: 2, totalXp: 300 },
    ]);
    // Verify level progress calculated accurately for 300 XP (Lv 2 starts at 250, Lv 2->3 needs 260)
    expect(res.items[2]).toMatchObject({
      level: 2,
      totalXp: 300,
      xpIntoLevel: 50,
      xpToNextLevel: 260,
      progressPct: Math.floor((50 / 260) * 100),
    });
  });

  it("returns empty results for search queries shorter than minimum length", async () => {
    const { db, queries } = createFakeXpLeaderboardDb({ rows: sampleRows });
    const res = await getXpLeaderboard(db, { q: "a" });
    expect(res.items).toEqual([]);
    expect(res.total).toBe(0);
    expect(queries).toHaveLength(0);
  });

  it("filters search queries matching slur rules and returns empty results", async () => {
    const { db, queries } = createFakeXpLeaderboardDb({
      rows: sampleRows,
      slurRules: [{ id: 1, normalizedTerm: "badword", matchMode: "substring" }],
    });

    const res = await getXpLeaderboard(db, { q: "badword" });
    expect(res.items).toEqual([]);
    expect(res.total).toBe(0);
    // Should not query ranked_xp_leaderboard once slur is detected
    expect(
      queries.some((q) => q.text.includes('"ranked_xp_leaderboard"')),
    ).toBe(false);
  });

  it("matches players by display name or alias while preserving global rank", async () => {
    const { db } = createFakeXpLeaderboardDb({
      rows: sampleRows,
      aliases: [
        {
          steamId: "76561198000000003",
          name: "OldAlias",
          nameRaw: "OldAlias",
        },
      ],
    });

    const byName = await getXpLeaderboard(db, { q: "Bravo" });
    expect(byName.total).toBe(1);
    expect(byName.items[0]?.steamId).toBe("76561198000000002");
    expect(byName.items[0]?.rank).toBe(2);

    const byAlias = await getXpLeaderboard(db, { q: "OldAlias" });
    expect(byAlias.total).toBe(1);
    expect(byAlias.items[0]?.steamId).toBe("76561198000000003");
    expect(byAlias.items[0]?.rank).toBe(3);
  });
});

describe("Phase 7 getPlayerXpProfile", () => {
  function createFakePlayerXpDb(opts: {
    xpRow: {
      steamId: string;
      totalXp: number;
      level: number;
      matchesXpCount: number;
      categoryTotalsJson: XpCategoryTotals;
      lastXpAt: Date;
      updatedAt: Date;
    } | null;
    totalRankedPlayers: number;
    aheadCount?: number;
    isBanned?: boolean;
    events?: Array<{
      id: number;
      sourceType: string;
      eventKey: string;
      matchId: number | null;
      matchMapName: string | null;
      matchRegion: string | null;
      competitionId: number | null;
      competitionSlug: string | null;
      competitionTitle: string | null;
      achievementId: string | null;
      xpAmount: number;
      levelBefore: number;
      levelAfter: number;
      totalXpAfter: number;
      breakdownJson: XpAwardItem[];
      awardedAt: Date;
    }>;
  }): Database {
    const fakePool = {
      query: async (
        queryConfig: string | { text: string; values?: unknown[]; rowMode?: string },
      ) => {
        const text =
          typeof queryConfig === "string" ? queryConfig : queryConfig.text;
        const isArrayMode =
          typeof queryConfig !== "string" && queryConfig.rowMode === "array";
        const normalized = text.toLowerCase();

        if (normalized.includes('from "player_bans"')) {
          return {
            rows: opts.isBanned ? (isArrayMode ? [[1]] : [{ id: 1 }]) : [],
          };
        }

        if (normalized.includes('from "xp_events"')) {
          const evs = opts.events ?? [];
          return {
            rows: evs.map((e) =>
              isArrayMode
                ? [
                    e.id,
                    e.sourceType,
                    e.eventKey,
                    e.matchId,
                    e.matchMapName,
                    e.matchRegion,
                    e.competitionId,
                    e.competitionSlug,
                    e.competitionTitle,
                    e.achievementId,
                    e.xpAmount,
                    e.levelBefore,
                    e.levelAfter,
                    e.totalXpAfter,
                    e.breakdownJson,
                    e.awardedAt,
                  ]
                : e,
            ),
          };
        }

        if (normalized.includes("select count(") && normalized.includes('from "player_xp"')) {
          // Distinguish total ranked query vs ahead count query
          const isAheadQuery = normalized.includes('>"') || normalized.includes("> $") || normalized.includes("< $");
          const val = isAheadQuery
            ? (opts.aheadCount ?? 0)
            : opts.totalRankedPlayers;
          return {
            rows: isArrayMode ? [[val]] : [{ total: val, ahead: val }],
          };
        }

        if (normalized.includes('from "player_xp"')) {
          if (!opts.xpRow) {
            return { rows: [] };
          }
          const r = opts.xpRow;
          return {
            rows: [
              isArrayMode
                ? [
                    r.steamId,
                    r.totalXp,
                    r.level,
                    r.matchesXpCount,
                    r.categoryTotalsJson,
                    r.lastXpAt,
                    r.updatedAt,
                  ]
                : r,
            ],
          };
        }

        return { rows: [] };
      },
    };
    return drizzle(fakePool as never) as unknown as Database;
  }

  it("defaults cleanly to Level 1 / 0 XP with null globalRank when player has no player_xp row", async () => {
    const db = createFakePlayerXpDb({
      xpRow: null,
      totalRankedPlayers: 42,
    });

    const profile = await getPlayerXpProfile(db, "76561198000000099");
    expect(profile).toEqual({
      level: 1,
      totalXp: 0,
      currentLevelXp: 0,
      nextLevelXp: 250,
      xpIntoLevel: 0,
      xpToNextLevel: 250,
      progressPct: 0,
      globalRank: null,
      totalRankedPlayers: 42,
      matchesXpCount: 0,
      categoryTotals: {},
      recentEvents: [],
    });
  });

  it("returns populated level progress, globalRank, categoryTotals, and recentEvents", async () => {
    const now = new Date("2026-12-26T15:00:00Z");
    const db = createFakePlayerXpDb({
      xpRow: {
        steamId: "76561198000000001",
        totalXp: 510,
        level: 3,
        matchesXpCount: 2,
        categoryTotalsJson: { match: 300, frags: 110, discovery: 100 },
        lastXpAt: now,
        updatedAt: now,
      },
      totalRankedPlayers: 100,
      aheadCount: 4,
      events: [
        {
          id: 10,
          sourceType: "match",
          eventKey: "match:42",
          matchId: 42,
          matchMapName: "wfdm1",
          matchRegion: "eu-west",
          competitionId: null,
          competitionSlug: null,
          competitionTitle: null,
          achievementId: null,
          xpAmount: 260,
          levelBefore: 2,
          levelAfter: 3,
          totalXpAfter: 510,
          breakdownJson: [
            { source: "duel_played", category: "match", amount: 100, label: "Duel Played" },
            { source: "duel_won", category: "match", amount: 50, label: "Duel Won" },
            { source: "frags", category: "frags", amount: 110, label: "22 Frags", count: 22 },
          ],
          awardedAt: now,
        },
      ],
    });

    const profile = await getPlayerXpProfile(db, "76561198000000001", 10);
    expect(profile.level).toBe(3);
    expect(profile.totalXp).toBe(510);
    expect(profile.globalRank).toBe(5);
    expect(profile.totalRankedPlayers).toBe(100);
    expect(profile.matchesXpCount).toBe(2);
    expect(profile.categoryTotals).toEqual({
      match: 300,
      frags: 110,
      discovery: 100,
    });
    expect(profile.recentEvents).toHaveLength(1);
    expect(profile.recentEvents[0]?.matchId).toBe(42);
    expect(profile.recentEvents[0]?.matchMapName).toBe("wfdm1");
  });

  it("returns null globalRank for an actively banned player", async () => {
    const now = new Date("2026-12-26T15:00:00Z");
    const db = createFakePlayerXpDb({
      xpRow: {
        steamId: "76561198000000001",
        totalXp: 5000,
        level: 15,
        matchesXpCount: 20,
        categoryTotalsJson: { match: 3000, frags: 2000 },
        lastXpAt: now,
        updatedAt: now,
      },
      totalRankedPlayers: 100,
      isBanned: true,
    });

    const profile = await getPlayerXpProfile(db, "76561198000000001");
    expect(profile.globalRank).toBeNull();
    expect(profile.totalXp).toBe(5000);
  });
});

describe("Phase 7 getMatchXpEvents grouping", () => {
  it("groups match and achievement xp_events per steamId and computes level-up state", async () => {
    const fakeRows = [
      {
        id: 1,
        steamId: "76561198000000001",
        sourceType: "match",
        xpAmount: 220,
        levelBefore: 1,
        levelAfter: 1,
        breakdownJson: [
          { source: "duel_played", category: "match", amount: 100, label: "Duel Played" },
          { source: "duel_won", category: "match", amount: 50, label: "Duel Won" },
          { source: "frags", category: "frags", amount: 70, label: "14 Frags", count: 14 },
        ],
      },
      {
        id: 2,
        steamId: "76561198000000001",
        sourceType: "achievement",
        xpAmount: 100,
        levelBefore: 1,
        levelAfter: 2,
        breakdownJson: [
          { source: "achievement", category: "achievements", amount: 100, label: "First Blood (Bronze)" },
        ],
      },
      {
        id: 3,
        steamId: "76561198000000002",
        sourceType: "match",
        xpAmount: 140,
        levelBefore: 4,
        levelAfter: 4,
        breakdownJson: [
          { source: "duel_played", category: "match", amount: 100, label: "Duel Played" },
          { source: "frags", category: "frags", amount: 40, label: "8 Frags", count: 8 },
        ],
      },
    ];

    const fakePool = {
      query: async (
        queryConfig: string | { text: string; rowMode?: string },
      ) => {
        const isArrayMode =
          typeof queryConfig !== "string" && queryConfig.rowMode === "array";
        return {
          rows: fakeRows.map((r) =>
            isArrayMode
              ? [
                  r.id,
                  r.steamId,
                  r.sourceType,
                  r.xpAmount,
                  r.levelBefore,
                  r.levelAfter,
                  r.breakdownJson,
                ]
              : r,
          ),
        };
      },
    };
    const db = drizzle(fakePool as never) as unknown as Database;

    const map = await getMatchXpEvents(db, 77);
    expect(map.size).toBe(2);

    expect(map.get("76561198000000001")).toEqual({
      totalXpGained: 320,
      matchXpGained: 220,
      achievementXpGained: 100,
      levelBefore: 1,
      levelAfter: 2,
      leveledUp: true,
      breakdown: [
        { source: "duel_played", category: "match", amount: 100, label: "Duel Played" },
        { source: "duel_won", category: "match", amount: 50, label: "Duel Won" },
        { source: "frags", category: "frags", amount: 70, label: "14 Frags", count: 14 },
        { source: "achievement", category: "achievements", amount: 100, label: "First Blood (Bronze)" },
      ],
    });

    expect(map.get("76561198000000002")).toEqual({
      totalXpGained: 140,
      matchXpGained: 140,
      achievementXpGained: 0,
      levelBefore: 4,
      levelAfter: 4,
      leveledUp: false,
      breakdown: [
        { source: "duel_played", category: "match", amount: 100, label: "Duel Played" },
        { source: "frags", category: "frags", amount: 40, label: "8 Frags", count: 8 },
      ],
    });

    const empty = await getMatchXpEvents(db, 0);
    expect(empty.size).toBe(0);
  });
});

describe("Phase 7 formatAdminJobSummary for xp.recalculate", () => {
  it("formats label and completed summary for xp.recalculate jobs", () => {
    expect(getJobTypeLabel("xp.recalculate")).toBe("XP Replay");

    expect(
      formatAdminJobSummary({
        type: "xp.recalculate",
        status: "done",
        resultJson: {
          matchesReplayed: 128,
          cupsReplayed: 4,
          xpEventsCreated: 312,
          playersWithXp: 57,
        },
      }),
    ).toEqual({
      label: "XP Replay",
      summary: "Replayed 128 matches & 4 cups (312 XP events across 57 players)",
    });

    expect(
      formatAdminJobSummary({
        type: "xp.recalculate",
        status: "running",
      }),
    ).toEqual({
      label: "XP Replay",
      summary: "Running on worker…",
    });

    expect(
      formatAdminJobSummary({
        type: "xp.recalculate",
        status: "failed",
        errorText: "Advisory lock timeout",
      }),
    ).toEqual({
      label: "XP Replay",
      summary: "Advisory lock timeout",
    });
  });
});
