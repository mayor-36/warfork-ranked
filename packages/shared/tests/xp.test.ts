import { describe, expect, it } from "vitest";
import {
  ACHIEVEMENT_TIER_XP,
  ADMIN_JOB_TYPES,
  CUMULATIVE_XP_BY_LEVEL,
  XP_CATEGORY_META,
  XP_LEVEL_BASE,
  XP_LEVEL_CURVE_CAP,
  XP_LEVEL_GROWTH,
  XP_POST_100_STEP,
  XP_REWARDS,
  accumulateCategoryTotals,
  calculateLevelProgress,
  cumulativeXpForLevel,
  evaluateAchievementXp,
  evaluateCupXp,
  evaluatePlayerMatchXp,
  formatUtcDayKey,
  getRequiredPermissionForJob,
  summarizeXpBreakdownForChat,
  xpRequiredForNextLevel,
  type MatchXpEvaluationContext,
  type XpAwardItem,
  type XpCategory,
} from "../src/index.js";

function makeBaseMatchCtx(
  overrides: Partial<MatchXpEvaluationContext> = {},
): MatchXpEvaluationContext {
  return {
    won: false,
    forfeit: false,
    frags: 0,
    playerScore: 5,
    opponentScore: 15,
    overtimeSeconds: 0,
    mapName: "wfdm2",
    isFirstMap: false,
    isNewOpponent: false,
    isFirstMatchOfDay: false,
    isFirstWinOfDay: false,
    winStreakAfter: 0,
    myOverallBefore: { displayRating: 1500, isProvisional: false },
    oppOverallBefore: { displayRating: 1500, isProvisional: false },
    highlights: null,
    ...overrides,
  };
}

describe("XP level curve & config", () => {
  it("exports expected curve constants and all 8 categories", () => {
    expect(XP_LEVEL_BASE).toBe(250);
    expect(XP_LEVEL_GROWTH).toBe(1.05);
    expect(XP_LEVEL_CURVE_CAP).toBe(100);
    expect(XP_POST_100_STEP).toBe(31_310);

    const categoryKeys = XP_CATEGORY_META.map((c) => c.key);
    expect(categoryKeys).toEqual<XpCategory[]>([
      "match",
      "frags",
      "discovery",
      "daily",
      "grit",
      "highlights",
      "achievements",
      "cups",
    ]);
  });

  it("matches all spec level curve milestones (1, 2, 10, 25, 50, 75, 100, 101, 120)", () => {
    expect(xpRequiredForNextLevel(0)).toBe(250);
    expect(xpRequiredForNextLevel(-5)).toBe(250);
    expect(xpRequiredForNextLevel(Number.NaN)).toBe(250);
    expect(xpRequiredForNextLevel(1)).toBe(250);
    expect(xpRequiredForNextLevel(2)).toBe(260);
    expect(xpRequiredForNextLevel(10)).toBe(390);
    expect(xpRequiredForNextLevel(25)).toBe(810);
    expect(xpRequiredForNextLevel(50)).toBe(2_730);
    expect(xpRequiredForNextLevel(75)).toBe(9_250);
    expect(xpRequiredForNextLevel(100)).toBe(31_310);
    expect(xpRequiredForNextLevel(101)).toBe(31_310);
    expect(xpRequiredForNextLevel(120)).toBe(31_310);

    expect(CUMULATIVE_XP_BY_LEVEL[1]).toBe(0);
    expect(CUMULATIVE_XP_BY_LEVEL[2]).toBe(250);
    expect(CUMULATIVE_XP_BY_LEVEL[10]).toBe(2_760);
    expect(CUMULATIVE_XP_BY_LEVEL[25]).toBe(11_130);
    expect(CUMULATIVE_XP_BY_LEVEL[50]).toBe(49_630);
    expect(CUMULATIVE_XP_BY_LEVEL[75]).toBe(179_960);
    expect(CUMULATIVE_XP_BY_LEVEL[100]).toBe(621_220);

    expect(cumulativeXpForLevel(0)).toBe(0);
    expect(cumulativeXpForLevel(1)).toBe(0);
    expect(cumulativeXpForLevel(2)).toBe(250);
    expect(cumulativeXpForLevel(10)).toBe(2_760);
    expect(cumulativeXpForLevel(25)).toBe(11_130);
    expect(cumulativeXpForLevel(50)).toBe(49_630);
    expect(cumulativeXpForLevel(75)).toBe(179_960);
    expect(cumulativeXpForLevel(100)).toBe(621_220);
    expect(cumulativeXpForLevel(101)).toBe(621_220 + 31_310);
    expect(cumulativeXpForLevel(120)).toBe(621_220 + 20 * 31_310);

    for (let level = 1; level <= 120; level++) {
      expect(cumulativeXpForLevel(level + 1) - cumulativeXpForLevel(level)).toBe(
        xpRequiredForNextLevel(level),
      );
    }
  });

  it("satisfies calculateLevelProgress invariants across edge cases and levels", () => {
    // Negative / NaN / Infinity clamp to 0 (Level 1)
    for (const invalid of [-100, -1, 0, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(calculateLevelProgress(invalid)).toEqual({
        level: 1,
        totalXp: 0,
        currentLevelXp: 0,
        nextLevelXp: 250,
        xpIntoLevel: 0,
        xpToNextLevel: 250,
        progressPct: 0,
      });
    }

    // Just before Level 2
    expect(calculateLevelProgress(249)).toEqual({
      level: 1,
      totalXp: 249,
      currentLevelXp: 0,
      nextLevelXp: 250,
      xpIntoLevel: 249,
      xpToNextLevel: 250,
      progressPct: 99,
    });

    // Exact milestones up to 120
    for (const level of [1, 2, 10, 25, 50, 75, 100, 101, 120]) {
      const startXp = cumulativeXpForLevel(level);
      const step = xpRequiredForNextLevel(level);

      const atStart = calculateLevelProgress(startXp);
      expect(atStart.level).toBe(level);
      expect(atStart.currentLevelXp).toBe(startXp);
      expect(atStart.nextLevelXp).toBe(startXp + step);
      expect(atStart.xpIntoLevel).toBe(0);
      expect(atStart.xpToNextLevel).toBe(step);
      expect(atStart.progressPct).toBe(0);

      const atHalf = calculateLevelProgress(startXp + Math.floor(step / 2));
      expect(atHalf.level).toBe(level);
      expect(atHalf.progressPct).toBe(50);

      const atEnd = calculateLevelProgress(startXp + step - 1);
      expect(atEnd.level).toBe(level);
      expect(atEnd.xpIntoLevel).toBe(step - 1);
      expect(atEnd.progressPct).toBeGreaterThanOrEqual(99);
      expect(atEnd.progressPct).toBeLessThan(100);
    }

    // Fractional XP is floored
    expect(calculateLevelProgress(250.9)).toEqual(calculateLevelProgress(250));
  });

  it("formats UTC calendar day keys correctly", () => {
    expect(formatUtcDayKey(new Date("2026-05-01T23:59:59.999Z"))).toBe("2026-05-01");
    expect(formatUtcDayKey("2026-05-02T00:00:00.000Z")).toBe("2026-05-02");
    expect(formatUtcDayKey(Date.UTC(2026, 0, 5, 12, 30, 0))).toBe("2026-01-05");
    expect(() => formatUtcDayKey("not-a-date")).toThrow(RangeError);
  });
});

describe("evaluatePlayerMatchXp", () => {
  it("returns 0 XP (empty array) for forfeit losers and normal XP for forfeit winners", () => {
    const loserItems = evaluatePlayerMatchXp(
      makeBaseMatchCtx({
        won: false,
        forfeit: true,
        frags: 12,
        playerScore: 12,
        opponentScore: 13,
        isFirstMap: true,
        isNewOpponent: true,
        isFirstMatchOfDay: true,
        highlights: {
          firstBlood: true,
          midairKills: 2,
          buzzerBeater: true,
        },
      }),
    );
    expect(loserItems).toEqual([]);

    const winnerItems = evaluatePlayerMatchXp(
      makeBaseMatchCtx({
        won: true,
        forfeit: true,
        frags: 8,
        playerScore: 8,
        opponentScore: 7, // margin <= 3, but forfeit disables close_match
        isFirstMap: true,
        isNewOpponent: true,
        isFirstMatchOfDay: true,
        isFirstWinOfDay: true,
      }),
    );
    const bySource = new Map(winnerItems.map((item) => [item.source, item]));
    expect(bySource.get("duel_played")?.amount).toBe(30);
    expect(bySource.get("duel_won")?.amount).toBe(15);
    expect(bySource.get("frags")?.amount).toBe(16);
    expect(bySource.get("first_map")?.amount).toBe(35);
    expect(bySource.get("new_opponent")?.amount).toBe(15);
    expect(bySource.get("first_match_of_day")?.amount).toBe(25);
    expect(bySource.get("first_win_of_day")?.amount).toBe(35);
    expect(bySource.has("close_match")).toBe(false);
  });

  it("clamps negative frags to 0 (omitted) and keeps high frags uncapped", () => {
    const negative = evaluatePlayerMatchXp(makeBaseMatchCtx({ frags: -4 }));
    expect(negative.find((i) => i.source === "frags")).toBeUndefined();

    const zero = evaluatePlayerMatchXp(makeBaseMatchCtx({ frags: 0 }));
    expect(zero.find((i) => i.source === "frags")).toBeUndefined();

    const high = evaluatePlayerMatchXp(makeBaseMatchCtx({ frags: 120 }));
    const fragItem = high.find((i) => i.source === "frags");
    expect(fragItem).toEqual({
      source: "frags",
      category: "frags",
      amount: 240,
      label: "120 Frags",
      count: 120,
    });
  });

  it("enforces overtime_match vs close_match mutual exclusivity", () => {
    const otClose = evaluatePlayerMatchXp(
      makeBaseMatchCtx({
        overtimeSeconds: 120,
        playerScore: 15,
        opponentScore: 14,
      }),
    );
    expect(otClose.find((i) => i.source === "overtime_match")?.amount).toBe(15);
    expect(otClose.find((i) => i.source === "close_match")).toBeUndefined();

    const regClose = evaluatePlayerMatchXp(
      makeBaseMatchCtx({
        overtimeSeconds: 0,
        playerScore: 10,
        opponentScore: 13, // margin = 3
      }),
    );
    expect(regClose.find((i) => i.source === "close_match")?.amount).toBe(10);
    expect(regClose.find((i) => i.source === "overtime_match")).toBeUndefined();

    const regBlowout = evaluatePlayerMatchXp(
      makeBaseMatchCtx({
        overtimeSeconds: 0,
        playerScore: 10,
        opponentScore: 14, // margin = 4
      }),
    );
    expect(regBlowout.find((i) => i.source === "close_match")).toBeUndefined();
  });

  it("scales win streak XP from 2 wins (+5) up to cap at 6+ wins (+25)", () => {
    const streakCases: Array<[number, number | undefined]> = [
      [0, undefined],
      [1, undefined],
      [2, 5],
      [3, 10],
      [4, 15],
      [5, 20],
      [6, 25],
      [12, 25],
    ];

    for (const [streak, expected] of streakCases) {
      const items = evaluatePlayerMatchXp(
        makeBaseMatchCtx({ won: true, winStreakAfter: streak }),
      );
      expect(items.find((i) => i.source === "win_streak")?.amount).toBe(
        expected,
      );
    }

    // Losers never get win_streak or first_win_of_day
    const lossItems = evaluatePlayerMatchXp(
      makeBaseMatchCtx({
        won: false,
        winStreakAfter: 5,
        isFirstWinOfDay: true,
      }),
    );
    expect(lossItems.find((i) => i.source === "win_streak")).toBeUndefined();
    expect(
      lossItems.find((i) => i.source === "first_win_of_day"),
    ).toBeUndefined();
  });

  it("awards underdog_win only for >= 100 rating diff against calibrated opponent on a win", () => {
    // Exactly 100 above, calibrated -> awarded
    const exact = evaluatePlayerMatchXp(
      makeBaseMatchCtx({
        won: true,
        myOverallBefore: { displayRating: 1400, isProvisional: false },
        oppOverallBefore: { displayRating: 1500, isProvisional: false },
      }),
    );
    expect(exact.find((i) => i.source === "underdog_win")?.amount).toBe(15);

    // 99 above -> not awarded
    const belowThreshold = evaluatePlayerMatchXp(
      makeBaseMatchCtx({
        won: true,
        myOverallBefore: { displayRating: 1401, isProvisional: false },
        oppOverallBefore: { displayRating: 1500, isProvisional: false },
      }),
    );
    expect(
      belowThreshold.find((i) => i.source === "underdog_win"),
    ).toBeUndefined();

    // Provisional opponent -> not awarded
    const provisionalOpp = evaluatePlayerMatchXp(
      makeBaseMatchCtx({
        won: true,
        myOverallBefore: { displayRating: 1200, isProvisional: false },
        oppOverallBefore: { displayRating: 1700, isProvisional: true },
      }),
    );
    expect(
      provisionalOpp.find((i) => i.source === "underdog_win"),
    ).toBeUndefined();

    // Loss against higher-rated opponent -> not awarded
    const lost = evaluatePlayerMatchXp(
      makeBaseMatchCtx({
        won: false,
        myOverallBefore: { displayRating: 1200, isProvisional: false },
        oppOverallBefore: { displayRating: 1700, isProvisional: false },
      }),
    );
    expect(lost.find((i) => i.source === "underdog_win")).toBeUndefined();
  });

  it("awards all 7 highlight XP sources with exact per-frag multipliers", () => {
    const items = evaluatePlayerMatchXp(
      makeBaseMatchCtx({
        won: true,
        frags: 15,
        highlights: {
          firstBlood: true,
          speedKills: 3,
          lowHpKills: 2,
          midairKills: 4,
          gunbladeMeleeKills: 1,
          telefrags: 2,
          buzzerBeater: true,
        },
      }),
    );

    const bySource = new Map(items.map((item) => [item.source, item]));
    expect(bySource.get("highlight_first_blood")?.amount).toBe(3);
    expect(bySource.get("highlight_first_blood")?.amount).toBe(
      XP_REWARDS.highlightFirstBlood,
    );
    expect(bySource.get("highlight_speed_kill")?.amount).toBe(3 * 5);
    expect(bySource.get("highlight_low_hp_kill")?.amount).toBe(2 * 5);
    expect(bySource.get("highlight_midair")?.amount).toBe(4 * 7);
    expect(bySource.get("highlight_gb_melee")?.amount).toBe(1 * 8);
    expect(bySource.get("highlight_telefrag")?.amount).toBe(2 * 8);
    expect(bySource.get("highlight_buzzer_beater")?.amount).toBe(8);
    expect(bySource.get("highlight_buzzer_beater")?.amount).toBe(
      XP_REWARDS.highlightBuzzerBeater,
    );
  });
});

describe("evaluateAchievementXp", () => {
  it("maps all 5 achievement tiers accurately and ignores unknown/duplicate IDs", () => {
    expect(ACHIEVEMENT_TIER_XP).toEqual({
      bronze: 35,
      silver: 65,
      secret: 100,
      gold: 115,
      diamond: 165,
    });

    const items = evaluateAchievementXp([
      "spam_artist", // bronze
      "welder", // silver
      "gravitys_fault", // secret
      "demoman", // gold
      "untouchable", // diamond
      "spam_artist", // duplicate
      "nonexistent_achievement", // unknown
    ]);

    expect(items).toHaveLength(5);
    expect(items.map((i) => [i.meta?.achievementId, i.meta?.tier, i.amount])).toEqual([
      ["spam_artist", "bronze", 35],
      ["welder", "silver", 65],
      ["gravitys_fault", "secret", 100],
      ["demoman", "gold", 115],
      ["untouchable", "diamond", 165],
    ]);
    for (const item of items) {
      expect(item.source).toBe("achievement");
      expect(item.category).toBe("achievements");
    }
  });
});

describe("evaluateCupXp", () => {
  it("awards participation (+50) and podium (+165 / +100 / +65) XP", () => {
    const awards = evaluateCupXp({
      competitionId: 42,
      title: "EU Weekly #1",
      participantSteamIds: [
        "76561198000000001",
        "76561198000000002",
        "76561198000000003",
        "76561198000000004",
        "76561198000000001", // duplicate
      ],
      winnerSteamId: "76561198000000001",
      runnerUpSteamId: "76561198000000002",
      thirdPlaceSteamId: "76561198000000003",
    });

    expect(awards.size).toBe(4);
    expect(awards.get("76561198000000001")?.participation?.amount).toBe(50);
    expect(awards.get("76561198000000001")?.podium?.amount).toBe(165);
    expect(awards.get("76561198000000001")?.podium?.meta?.placement).toBe(1);

    expect(awards.get("76561198000000002")?.participation?.amount).toBe(50);
    expect(awards.get("76561198000000002")?.podium?.amount).toBe(100);
    expect(awards.get("76561198000000002")?.podium?.meta?.placement).toBe(2);

    expect(awards.get("76561198000000003")?.participation?.amount).toBe(50);
    expect(awards.get("76561198000000003")?.podium?.amount).toBe(65);
    expect(awards.get("76561198000000003")?.podium?.meta?.placement).toBe(3);

    expect(awards.get("76561198000000004")?.participation?.amount).toBe(50);
    expect(awards.get("76561198000000004")?.podium).toBeNull();
  });
});

describe("summarizeXpBreakdownForChat & accumulateCategoryTotals", () => {
  it("formats concise chat summaries and truncates cleanly when over maxLength", () => {
    expect(summarizeXpBreakdownForChat([])).toBe("");

    const items = evaluatePlayerMatchXp(
      makeBaseMatchCtx({
        won: true,
        frags: 14,
        isFirstMap: true,
        isNewOpponent: true,
        isFirstMatchOfDay: true,
        isFirstWinOfDay: true,
        overtimeSeconds: 60,
        winStreakAfter: 3,
        myOverallBefore: { displayRating: 1400, isProvisional: false },
        oppOverallBefore: { displayRating: 1550, isProvisional: false },
        highlights: {
          firstBlood: true,
          midairKills: 2,
          buzzerBeater: true,
        },
      }),
    );

    const short = summarizeXpBreakdownForChat(items.slice(0, 4), 150);
    expect(short).toBe("Duel +30, Win +15, 14 Frags +28, New Map +35");

    const truncated = summarizeXpBreakdownForChat(items, 60);
    expect(truncated.length).toBeLessThanOrEqual(60);
    expect(truncated).toMatch(/\+\d+ more$/);
  });

  it("accumulates category totals without mutating existing totals", () => {
    const initial = { match: 150, frags: 50 };
    const batch: XpAwardItem[] = [
      { source: "duel_played", category: "match", amount: 100, label: "Duel Played" },
      { source: "frags", category: "frags", amount: 35, label: "7 Frags", count: 7 },
      { source: "first_map", category: "discovery", amount: 100, label: "New Map" },
    ];

    const updated = accumulateCategoryTotals(initial, batch);
    expect(initial).toEqual({ match: 150, frags: 50 });
    expect(updated).toEqual({ match: 250, frags: 85, discovery: 100 });
  });
});

describe("RBAC xp.recalculate job", () => {
  it("includes xp.recalculate in ADMIN_JOB_TYPES and maps to ratings:recalculate", () => {
    expect(ADMIN_JOB_TYPES).toContain("xp.recalculate");
    expect(getRequiredPermissionForJob("xp.recalculate")).toBe(
      "ratings:recalculate",
    );
  });
});
