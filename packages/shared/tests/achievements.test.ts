import { describe, expect, it } from "vitest";
import {
  ACHIEVEMENTS,
  evaluatePlayerMatchAchievements,
  selectBestAchievementTitle,
  type AchievementEvaluationContext,
} from "../src/index.js";

function baseContext(
  overrides: Partial<AchievementEvaluationContext> = {},
): AchievementEvaluationContext {
  return {
    isRanked: true,
    forfeit: false,
    durationSeconds: 600,
    overtimeSeconds: 0,
    endedAt: new Date("2026-09-01T18:00:00Z"),
    won: true,
    lost: false,
    player: {
      steamId: "76561198000000001",
      teamIndex: 0,
      score: 12,
      frags: 12,
      deaths: 8,
      suicides: 0,
      damageGiven: 2400,
      damageTaken: 1900,
      items: {
        megaHealth: 4,
        redArmor: 5,
        yellowArmor: 6,
        greenArmor: 3,
        armorShards: 10,
      },
      weapons: {
        rl: { shots: 30, hits: 10, damage: 700 },
        lg: { shots: 150, hits: 50, damage: 400 },
        eb: { shots: 8, hits: 3, damage: 225 },
      },
      highlights: null,
    },
    opponent: {
      steamId: "76561198000000002",
      teamIndex: 1,
      score: 8,
      frags: 8,
      deaths: 12,
      suicides: 0,
      damageGiven: 1900,
      damageTaken: 2400,
      items: {
        megaHealth: 3,
        redArmor: 4,
        yellowArmor: 5,
        greenArmor: 4,
        armorShards: 8,
      },
      weapons: {
        rl: { shots: 25, hits: 8, damage: 500 },
      },
      highlights: null,
    },
    alreadyUnlockedIds: new Set<string>(),
    overallBefore: {
      displayRating: 1500,
      isProvisional: true,
      matchesPlayed: 2,
    },
    overallAfter: {
      displayRating: 1525,
      isProvisional: true,
      matchesPlayed: 3,
      rankAfter: null,
    },
    oppOverallBefore: {
      displayRating: 1500,
      isProvisional: true,
      matchesPlayed: 2,
    },
    mapAfter: {
      displayRating: 1525,
      isProvisional: true,
      matchesPlayed: 2,
      rankAfter: null,
    },
    calibratedPlayersInRegion: 1,
    calibratedPlayersOnMap: 1,
    calibratedRegionsCount: 0,
    calibratedMapsInRegionCount: 0,
    currentWinStreak: 1,
    previousLossStreak: 0,
    totalRankedMatches: 3,
    headToHeadMatches: 1,
    previousConsecutiveLossesToOpp: 0,
    overtimeLosses: 0,
    nightOwlMatches: 0,
    distinctCleanNames: 1,
    firstBloodCount: 0,
    ...overrides,
  };
}

function evalIds(ctx: AchievementEvaluationContext): Set<string> {
  return new Set(
    evaluatePlayerMatchAchievements(ctx).map((c) => c.achievementId),
  );
}

describe("Achievement catalog & evaluator", () => {
  it("contains all 58 unique achievements with Electrobolt naming and zero Rail references", () => {
    expect(ACHIEVEMENTS).toHaveLength(58);
    const ids = new Set(ACHIEVEMENTS.map((a) => a.id));
    expect(ids.size).toBe(58);

    for (const a of ACHIEVEMENTS) {
      expect(a.id).not.toMatch(/\brail\b/i);
      expect(a.name).not.toMatch(/\brail\b/i);
      expect(a.description).not.toMatch(/\brail\b/i);
    }

    expect(ids.has("electrobolt_surgeon")).toBe(true);
    expect(ids.has("knife_to_electrobolt_fight")).toBe(true);
  });

  it("never unlocks achievements for unranked matches or already unlocked IDs", () => {
    const unranked = evalIds(
      baseContext({
        isRanked: false,
        player: {
          ...baseContext().player,
          deaths: 0,
          suicides: 3,
          damageGiven: 5000,
        },
      }),
    );
    expect(unranked.size).toBe(0);

    const already = evalIds(
      baseContext({
        alreadyUnlockedIds: new Set(["heavy_hitter"]),
        player: { ...baseContext().player, damageGiven: 4500 },
      }),
    );
    expect(already.has("heavy_hitter")).toBe(false);
  });

  it("evaluates weapon mastery achievements accurately and respects forfeit guards", () => {
    const base = baseContext();
    const ids = evalIds(
      baseContext({
        player: {
          ...base.player,
          weapons: {
            gb: { shots: 10, hits: 6, damage: 260 },
            mg: { shots: 200, hits: 90, damage: 650 },
            rg: { shots: 40, hits: 20, damage: 350 },
            gl: { shots: 30, hits: 10, damage: 500 },
            rl: { shots: 40, hits: 20, damage: 1300 },
            pg: { shots: 150, hits: 60, damage: 850 },
            lg: { shots: 350, hits: 160, damage: 1100 },
            eb: { shots: 14, hits: 8, damage: 600 },
          },
        },
      }),
    );

    expect(ids.has("electrobolt_surgeon")).toBe(true);
    expect(ids.has("welder")).toBe(true);
    expect(ids.has("rocket_scientist")).toBe(true);
    expect(ids.has("spam_artist")).toBe(true);
    expect(ids.has("knife_to_electrobolt_fight")).toBe(true);
    expect(ids.has("swiss_army_knife")).toBe(true);
    expect(ids.has("lead_hose")).toBe(true);
    expect(ids.has("minimalist")).toBe(false);

    // Demoman (#1 GL) & Up Close (#2 RG) & Minimalist (2 weapons)
    const specIds = evalIds(
      baseContext({
        player: {
          ...base.player,
          weapons: {
            gl: { shots: 25, hits: 12, damage: 900 },
            rg: { shots: 30, hits: 15, damage: 450 },
          },
        },
      }),
    );
    expect(specIds.has("demoman")).toBe(true);
    expect(specIds.has("up_close_and_personal")).toBe(true);
    expect(specIds.has("minimalist")).toBe(true);

    // Forfeit matches still allow weapon mastery, but block full-match dominance/shutout achievements (S1-02)
    const forfeitIds = evalIds(
      baseContext({
        forfeit: true,
        player: {
          ...base.player,
          deaths: 0,
          weapons: {
            eb: { shots: 10, hits: 9, damage: 675 },
          },
        },
        opponent: {
          ...base.opponent,
          score: 0,
          items: { megaHealth: 0, redArmor: 0 },
        },
      }),
    );
    expect(forfeitIds.has("electrobolt_surgeon")).toBe(true);
    expect(forfeitIds.has("untouchable")).toBe(false);
    expect(forfeitIds.has("clean_sweep")).toBe(false);
    expect(forfeitIds.has("starvation_diet")).toBe(false);
    expect(forfeitIds.has("minimalist")).toBe(false);
  });

  it("evaluates item control and clutch achievements", () => {
    const base = baseContext();
    const ids = evalIds(
      baseContext({
        overtimeSeconds: 135,
        player: {
          ...base.player,
          score: 21,
          deaths: 0,
          suicides: 0,
          damageGiven: 4200,
          damageTaken: 3600,
          items: {
            megaHealth: 12,
            redArmor: 14,
            armorShards: 32,
          },
        },
        opponent: {
          ...base.opponent,
          score: 0,
          damageGiven: 4500,
          items: {
            megaHealth: 0,
            redArmor: 0,
          },
        },
      }),
    );

    expect(ids.has("clockwork")).toBe(true);
    expect(ids.has("iron_curtain")).toBe(true);
    expect(ids.has("total_lockout")).toBe(true);
    expect(ids.has("starvation_diet")).toBe(true);
    expect(ids.has("shard_goblin")).toBe(true);
    expect(ids.has("brick_wall")).toBe(true);
    expect(ids.has("untouchable")).toBe(true);
    expect(ids.has("clean_sweep")).toBe(true);
    expect(ids.has("overtime_warrior")).toBe(true);
    expect(ids.has("marathon_duel")).toBe(true);
    expect(ids.has("glass_cannon")).toBe(true);
    expect(ids.has("heavy_hitter")).toBe(true);
    expect(ids.has("no_mercy")).toBe(true);

    const scrapperPhotoIds = evalIds(
      baseContext({
        player: {
          ...base.player,
          score: 10,
          suicides: 2,
          items: { megaHealth: 2, redArmor: 3 },
        },
        opponent: {
          ...base.opponent,
          score: 9,
          items: { megaHealth: 5, redArmor: 6 },
        },
      }),
    );
    expect(scrapperPhotoIds.has("scrapper")).toBe(true);
    expect(scrapperPhotoIds.has("photo_finish")).toBe(true);
    expect(scrapperPhotoIds.has("the_hard_way")).toBe(true);
  });

  it("evaluates ladder, rivalry, secret, and highlight achievements", () => {
    const base = baseContext();
    const ids = evalIds(
      baseContext({
        overtimeSeconds: 60,
        overallBefore: {
          displayRating: 1500,
          isProvisional: false,
          matchesPlayed: 20,
        },
        overallAfter: {
          displayRating: 1545,
          isProvisional: false,
          matchesPlayed: 21,
          rankAfter: 1,
        },
        oppOverallBefore: {
          displayRating: 1750,
          isProvisional: false,
          matchesPlayed: 30,
        },
        mapAfter: {
          displayRating: 1620,
          isProvisional: false,
          matchesPlayed: 8,
          rankAfter: 1,
        },
        calibratedPlayersInRegion: 10,
        calibratedPlayersOnMap: 6,
        calibratedRegionsCount: 2,
        calibratedMapsInRegionCount: 5,
        currentWinStreak: 15,
        previousLossStreak: 5,
        totalRankedMatches: 500,
        headToHeadMatches: 12,
        previousConsecutiveLossesToOpp: 3,
        overtimeLosses: 3,
        nightOwlMatches: 10,
        distinctCleanNames: 5,
        firstBloodCount: 10,
        player: {
          ...base.player,
          suicides: 3,
          highlights: {
            midairKills: 2,
            gunbladeMeleeKills: 1,
            telefrags: 1,
            maxDeficit: 6,
            buzzerBeater: true,
            firstBlood: true,
            maxKillstreak: 10,
            speedKills: 1,
            maxKillSpeed: 780,
            lowHpKills: 1,
            regulationDamageDiff: 45,
          },
        },
      }),
    );

    const expected = [
      "calibrated",
      "giant_killer",
      "king_of_the_hill",
      "home_turf",
      "cartographer",
      "transatlantic",
      "hot_hand",
      "unstoppable",
      "godlike",
      "bitter_rivals",
      "nemesis_slain",
      "phoenix",
      "contender_10",
      "regular_50",
      "centurion_100",
      "gladiator_250",
      "warfork_legend_500",
      "gravitys_fault",
      "close_but_no_cigar",
      "night_owl",
      "identity_crisis",
      "mirror_match",
      "air_mail",
      "humiliation",
      "telefrag",
      "comeback_kid",
      "buzzer_beater",
      "first_blood_specialist",
      "rampage",
      "speed_demon",
      "last_stand",
    ];
    for (const id of expected) {
      expect(ids.has(id)).toBe(true);
    }

    const pacifistIds = evalIds(
      baseContext({
        forfeit: true,
        durationSeconds: 90,
        player: { ...base.player, frags: 0, score: 0 },
      }),
    );
    expect(pacifistIds.has("pacifist_victory")).toBe(true);
  });

  it("formats negative-score achievements with colon spacing instead of double hyphens", () => {
    const base = baseContext();
    const negUntouchable = evaluatePlayerMatchAchievements(
      baseContext({
        player: { ...base.player, score: 4, deaths: 0, suicides: 0 },
        opponent: { ...base.opponent, score: -1 },
      }),
    );
    expect(
      negUntouchable.find((c) => c.achievementId === "untouchable")?.detail,
    ).toBe("Zero deaths in 4 : -1 win");

    const negPhotoFinish = evaluatePlayerMatchAchievements(
      baseContext({
        player: { ...base.player, score: 0, deaths: 2, suicides: 0 },
        opponent: { ...base.opponent, score: -1 },
      }),
    );
    expect(
      negPhotoFinish.find((c) => c.achievementId === "photo_finish")?.detail,
    ).toBe("Won by 1 frag (0 : -1)");

    const negNoMercy = evaluatePlayerMatchAchievements(
      baseContext({
        player: { ...base.player, score: 20, deaths: 1, suicides: 0 },
        opponent: { ...base.opponent, score: -2 },
      }),
    );
    expect(
      negNoMercy.find((c) => c.achievementId === "no_mercy")?.detail,
    ).toBe("Won by 22 frags (20 : -2)");

    const posUntouchable = evaluatePlayerMatchAchievements(
      baseContext({
        player: { ...base.player, score: 12, deaths: 0, suicides: 0 },
        opponent: { ...base.opponent, score: 3 },
      }),
    );
    expect(
      posUntouchable.find((c) => c.achievementId === "untouchable")?.detail,
    ).toBe("Zero deaths in 12-3 win");
  });

  it("selectBestAchievementTitle respects featuredAchievementId and falls back to highest tier", () => {
    expect(selectBestAchievementTitle([])).toBeNull();
    expect(
      selectBestAchievementTitle(
        ["calibrated", "giant_killer", "untouchable"],
        "giant_killer",
      ),
    ).toBe("Giant Killer");
    expect(
      selectBestAchievementTitle(["calibrated", "giant_killer", "untouchable"]),
    ).toBe("Untouchable");
  });
});
