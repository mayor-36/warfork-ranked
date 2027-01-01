import { describe, expect, it } from "vitest";
import {
  ALL_MAPS_SCOPE,
  IDLE_SIGMA_DRIFT_PER_DAY,
  INITIAL_MU,
  INITIAL_SIGMA,
  MAP_PROVISIONAL_MATCH_THRESHOLD,
  OPENSKILL_TAU,
  PROVISIONAL_MATCH_THRESHOLD,
  REQUIRED_RANKED_DUEL_TIMELIMIT_SECONDS,
  createInitialPlayerRating,
  evaluateDuelEligibility,
  getProvisionalMatchThreshold,
  hasBotParticipant,
  inflateSigmaForInactivity,
  isTrackedDuelTimelimit,
  matchLogSchema,
  normalizeMapSlug,
  predictDuelWinProbability,
  rateDuelMatch,
  toDisplayRating,
  type MatchLog,
} from "../src/index.js";

function createDuelMatch(overrides: Partial<MatchLog> = {}): MatchLog {
  const base = matchLogSchema.parse({
    schemaVersion: 1,
    matchUuid: "1787850600_duel_wfdm12_a4f9c2",
    serverSlug: "eu-duel-1",
    gametype: "duel",
    gametypeVariant: "duel_ranked",
    map: "wfdm12",
    startedAt: "2026-08-27T17:10:00Z",
    endedAt: "2026-08-27T17:20:00Z",
    durationSeconds: 600,
    timeLimitSeconds: 600,
    overtimeSeconds: 0,
    forfeit: false,
    forfeitWinnerTeam: null,
    demoFilename: null,
    clips: [],
    teams: [
      {
        teamIndex: 0,
        score: 14,
        players: [
          {
            steamId: "76561198000000001",
            clientNum: 0,
            rawName: "^1ESCAPE^7 twinks",
            isBot: false,
            score: 14,
            frags: 14,
            deaths: 9,
            suicides: 0,
            damageGiven: 2840,
            damageTaken: 2110,
            healthTaken: 825,
            armorTaken: 1150,
            items: {
              megaHealth: 6,
              redArmor: 8,
              yellowArmor: 11,
              greenArmor: 5,
              armorShards: 19,
            },
            weapons: {},
          },
        ],
      },
      {
        teamIndex: 1,
        score: 9,
        players: [
          {
            steamId: "76561198000000002",
            clientNum: 1,
            rawName: "^4TETO^7 Maine",
            isBot: false,
            score: 9,
            frags: 9,
            deaths: 14,
            suicides: 1,
            damageGiven: 2110,
            damageTaken: 2840,
            healthTaken: 640,
            armorTaken: 890,
            items: {
              megaHealth: 3,
              redArmor: 4,
              yellowArmor: 9,
              greenArmor: 7,
              armorShards: 12,
            },
            weapons: {},
          },
        ],
      },
    ],
  });

  return { ...base, ...overrides };
}

describe("OpenSkill display rating and Plackett-Luce updates", () => {
  it("enforces 10-minute timelimit (600s) for ranked duel eligibility and tracking", () => {
    expect(REQUIRED_RANKED_DUEL_TIMELIMIT_SECONDS).toBe(600);

    const standard10m = createDuelMatch({ timeLimitSeconds: 600, durationSeconds: 600 });
    expect(isTrackedDuelTimelimit(standard10m)).toBe(true);
    expect(evaluateDuelEligibility(standard10m)).toEqual({
      isRanked: true,
      unrankedReason: null,
    });

    for (const badLimit of [0, 300, 900]) {
      const nonStandard = createDuelMatch({
        timeLimitSeconds: badLimit,
        durationSeconds: 300,
      });
      expect(isTrackedDuelTimelimit(nonStandard)).toBe(false);
      expect(evaluateDuelEligibility(nonStandard)).toEqual({
        isRanked: false,
        unrankedReason: "non_standard_timelimit",
      });
    }

    // Ceremonial DM gametypes are not constrained to 600s
    expect(isTrackedDuelTimelimit({ gametype: "dm", timeLimitSeconds: 300 })).toBe(true);
  });

  it("starts a fresh player at displayRating === 1500 and scales pure skill mu", () => {
    const fresh = createInitialPlayerRating();
    expect(fresh.mu).toBe(INITIAL_MU);
    expect(fresh.sigma).toBe(INITIAL_SIGMA);
    expect(fresh.matchesPlayed).toBe(0);
    expect(fresh.lastMatchAt).toBeNull();
    expect(toDisplayRating(fresh.mu, fresh.sigma)).toBe(1500);

    // Reference benchmarks centered at 1500
    expect(toDisplayRating(25, 2.5)).toBe(1500);
    expect(toDisplayRating(38, 2.4)).toBe(2020);
    expect(toDisplayRating(15, 2.5)).toBe(1100);
    // Lower clamp at 0
    expect(toDisplayRating(-20, 2.5)).toBe(0);
  });

  it("never rewards a fresh player with positive displayDelta on a loss", () => {
    const fresh = createInitialPlayerRating();
    const strong = { mu: 45, sigma: 2.5, matchesPlayed: 30 };

    const loss = rateDuelMatch(fresh, strong, "team1_win");
    expect(loss.playerA.mu).toBeLessThan(fresh.mu);
    expect(loss.playerA.displayDelta).toBeLessThanOrEqual(0);

    const win = rateDuelMatch(fresh, strong, "team0_win");
    expect(win.playerA.mu).toBeGreaterThan(fresh.mu);
    expect(win.playerA.displayDelta).toBeGreaterThanOrEqual(0);
  });

  it("applies OPENSKILL_TAU so veteran sigma does not collapse toward zero", () => {
    expect(OPENSKILL_TAU).toBeCloseTo(INITIAL_MU / 100, 10);

    let playerA = createInitialPlayerRating();
    let playerB = createInitialPlayerRating();

    for (let i = 1; i <= 100; i++) {
      const outcome = i % 2 === 1 ? "team0_win" : "team1_win";
      const res = rateDuelMatch(playerA, playerB, outcome);
      playerA = {
        mu: res.playerA.mu,
        sigma: res.playerA.sigma,
        matchesPlayed: res.playerA.matchesPlayed,
      };
      playerB = {
        mu: res.playerB.mu,
        sigma: res.playerB.sigma,
        matchesPlayed: res.playerB.matchesPlayed,
      };
    }

    expect(playerA.sigma).toBeGreaterThan(2.3);
    expect(playerB.sigma).toBeGreaterThan(2.3);
  });

  it("inflates sigma over idle time and recalibrates returning players faster", () => {
    expect(IDLE_SIGMA_DRIFT_PER_DAY).toBe(0.35);

    const lastMatch = new Date("2026-08-01T12:00:00Z");
    const sameTime = new Date("2026-08-01T12:00:00Z");
    const earlierTime = new Date("2026-07-30T12:00:00Z");
    const after30Days = new Date(lastMatch.getTime() + 30 * 86_400_000);
    const after90Days = new Date(lastMatch.getTime() + 90 * 86_400_000);
    const after365Days = new Date(lastMatch.getTime() + 365 * 86_400_000);
    const after1000Days = new Date(lastMatch.getTime() + 1000 * 86_400_000);

    expect(inflateSigmaForInactivity(2.4, null, after30Days)).toBe(2.4);
    expect(inflateSigmaForInactivity(2.4, lastMatch, null)).toBe(2.4);
    expect(inflateSigmaForInactivity(2.4, lastMatch, sameTime)).toBe(2.4);
    expect(inflateSigmaForInactivity(2.4, lastMatch, earlierTime)).toBe(2.4);

    const sig30 = inflateSigmaForInactivity(2.4, lastMatch, after30Days);
    const sig90 = inflateSigmaForInactivity(2.4, lastMatch, after90Days);
    const sig365 = inflateSigmaForInactivity(2.4, lastMatch, after365Days);
    const sig1000 = inflateSigmaForInactivity(2.4, lastMatch, after1000Days);

    expect(sig30).toBeGreaterThan(2.4);
    expect(sig90).toBeGreaterThan(sig30);
    expect(sig365).toBeGreaterThan(sig90);
    expect(sig365).toBeLessThan(INITIAL_SIGMA);
    expect(sig1000).toBe(INITIAL_SIGMA);

    const activeVeteran = {
      mu: 30,
      sigma: 2.4,
      matchesPlayed: 80,
      lastMatchAt: lastMatch,
    };
    const opponent = {
      mu: 30,
      sigma: 2.4,
      matchesPlayed: 80,
      lastMatchAt: after90Days,
    };

    const immediateMatch = rateDuelMatch(activeVeteran, opponent, "team0_win", {
      matchEndedAt: sameTime,
    });
    const returningMatch = rateDuelMatch(activeVeteran, opponent, "team0_win", {
      matchEndedAt: after90Days,
    });

    expect(returningMatch.playerA.mu - activeVeteran.mu).toBeGreaterThan(
      immediateMatch.playerA.mu - activeVeteran.mu,
    );
    expect(returningMatch.playerA.sigma).toBeGreaterThan(
      immediateMatch.playerA.sigma,
    );
  });

  it("produces deterministic updates for team0_win, team1_win, and draw", () => {
    const a = createInitialPlayerRating();
    const b = createInitialPlayerRating();

    const winRun1 = rateDuelMatch(a, b, "team0_win");
    const winRun2 = rateDuelMatch(a, b, "team0_win");
    expect(winRun1).toEqual(winRun2);
    expect(winRun1.playerA.mu).toBeGreaterThan(a.mu);
    expect(winRun1.playerB.mu).toBeLessThan(b.mu);
    expect(winRun1.playerA.sigma).toBeLessThan(a.sigma);
    expect(winRun1.playerB.sigma).toBeLessThan(b.sigma);
    expect(winRun1.playerA.displayDelta).toBeGreaterThan(0);
    expect(winRun1.playerB.displayDelta).toBeLessThan(0);
    expect(winRun1.playerA.ordinal).toBeCloseTo(
      winRun1.playerA.mu - 3 * winRun1.playerA.sigma,
      10,
    );

    const lossRun = rateDuelMatch(a, b, "team1_win");
    expect(lossRun.playerA.mu).toBeCloseTo(winRun1.playerB.mu, 10);
    expect(lossRun.playerB.mu).toBeCloseTo(winRun1.playerA.mu, 10);
    expect(lossRun.playerA.displayRating).toBe(winRun1.playerB.displayRating);
    expect(lossRun.playerB.displayRating).toBe(winRun1.playerA.displayRating);

    const drawEqual = rateDuelMatch(a, b, "draw");
    expect(drawEqual.playerA.mu).toBeCloseTo(drawEqual.playerB.mu, 10);
    expect(drawEqual.playerA.sigma).toBeCloseTo(drawEqual.playerB.sigma, 10);
    expect(drawEqual.playerA.sigma).toBeLessThan(a.sigma);
    expect(drawEqual.playerA.displayRating).toBe(drawEqual.playerB.displayRating);

    // Draw against a much stronger opponent benefits the underdog
    const strong = { mu: 35, sigma: 2.5, matchesPlayed: 20 };
    const underdog = { mu: 20, sigma: 3.5, matchesPlayed: 10 };
    const drawUpset = rateDuelMatch(strong, underdog, "draw");
    expect(drawUpset.playerA.mu).toBeLessThan(strong.mu);
    expect(drawUpset.playerB.mu).toBeGreaterThan(underdog.mu);
  });

  it("flips isProvisional from true to false on match 5", () => {
    let playerA = createInitialPlayerRating();
    let playerB = createInitialPlayerRating();

    for (let matchNumber = 1; matchNumber <= 5; matchNumber++) {
      const outcome = matchNumber % 2 === 1 ? "team0_win" : "team1_win";
      const result = rateDuelMatch(playerA, playerB, outcome);

      expect(result.playerA.matchesPlayed).toBe(matchNumber);
      expect(result.playerB.matchesPlayed).toBe(matchNumber);

      if (matchNumber < 5) {
        expect(result.playerA.isProvisional).toBe(true);
        expect(result.playerB.isProvisional).toBe(true);
      } else {
        expect(result.playerA.isProvisional).toBe(false);
        expect(result.playerB.isProvisional).toBe(false);
      }

      playerA = {
        mu: result.playerA.mu,
        sigma: result.playerA.sigma,
        matchesPlayed: result.playerA.matchesPlayed,
      };
      playerB = {
        mu: result.playerB.mu,
        sigma: result.playerB.sigma,
        matchesPlayed: result.playerB.matchesPlayed,
      };
    }
  });

  it("uses threshold 5 for all maps and 3 for individual maps", () => {
    expect(ALL_MAPS_SCOPE).toBe("all");
    expect(PROVISIONAL_MATCH_THRESHOLD).toBe(5);
    expect(MAP_PROVISIONAL_MATCH_THRESHOLD).toBe(3);
    expect(normalizeMapSlug("  WFDM12 ")).toBe("wfdm12");
    expect(normalizeMapSlug(null)).toBe("");

    expect(getProvisionalMatchThreshold("all")).toBe(5);
    expect(getProvisionalMatchThreshold(" ALL ")).toBe(5);
    expect(getProvisionalMatchThreshold("")).toBe(5);
    expect(getProvisionalMatchThreshold("wfdm12")).toBe(3);

    let playerA = createInitialPlayerRating();
    let playerB = createInitialPlayerRating();

    for (let matchNumber = 1; matchNumber <= 3; matchNumber++) {
      const outcome = matchNumber % 2 === 1 ? "team0_win" : "team1_win";
      const result = rateDuelMatch(playerA, playerB, outcome, {
        provisionalThreshold: MAP_PROVISIONAL_MATCH_THRESHOLD,
      });

      if (matchNumber < 3) {
        expect(result.playerA.isProvisional).toBe(true);
        expect(result.playerB.isProvisional).toBe(true);
      } else {
        expect(result.playerA.isProvisional).toBe(false);
        expect(result.playerB.isProvisional).toBe(false);
      }

      playerA = {
        mu: result.playerA.mu,
        sigma: result.playerA.sigma,
        matchesPlayed: result.playerA.matchesPlayed,
      };
      playerB = {
        mu: result.playerB.mu,
        sigma: result.playerB.sigma,
        matchesPlayed: result.playerB.matchesPlayed,
      };
    }
  });
});

describe("evaluateDuelEligibility", () => {
  it("accepts a valid 1v1 Duel >= 120 seconds", () => {
    expect(evaluateDuelEligibility(createDuelMatch({ durationSeconds: 120 }))).toEqual({
      isRanked: true,
      unrankedReason: null,
    });
  });

  it("accepts a forfeit match >= 60 seconds", () => {
    expect(
      evaluateDuelEligibility(
        createDuelMatch({
          durationSeconds: 60,
          forfeit: true,
          forfeitWinnerTeam: 0,
        }),
      ),
    ).toEqual({
      isRanked: true,
      unrankedReason: null,
    });
  });

  it("rejects matches with a bot present", () => {
    const match = createDuelMatch();
    expect(hasBotParticipant(match)).toBe(false);

    match.teams[1]!.players[0]!.isBot = true;
    match.teams[1]!.players[0]!.steamId = null;

    expect(hasBotParticipant(match)).toBe(true);
    expect(evaluateDuelEligibility(match)).toEqual({
      isRanked: false,
      unrankedReason: "bot_present",
    });
  });

  it("rejects matches with missing SteamID64", () => {
    const match = createDuelMatch();
    match.teams[0]!.players[0]!.steamId = null;

    expect(evaluateDuelEligibility(match)).toEqual({
      isRanked: false,
      unrankedReason: "missing_steam_id",
    });
  });

  it("rejects matches with the same SteamID on both sides", () => {
    const match = createDuelMatch();
    match.teams[1]!.players[0]!.steamId = match.teams[0]!.players[0]!.steamId;

    expect(evaluateDuelEligibility(match)).toEqual({
      isRanked: false,
      unrankedReason: "duplicate_steam_id",
    });
  });

  it("rejects normal matches under 120 seconds and forfeits under 60 seconds", () => {
    expect(
      evaluateDuelEligibility(
        createDuelMatch({ durationSeconds: 119, forfeit: false }),
      ),
    ).toEqual({
      isRanked: false,
      unrankedReason: "too_short",
    });

    expect(
      evaluateDuelEligibility(
        createDuelMatch({
          durationSeconds: 59,
          forfeit: true,
          forfeitWinnerTeam: 0,
        }),
      ),
    ).toEqual({
      isRanked: false,
      unrankedReason: "too_short",
    });
  });

  it("rejects non-duel gametypes and non-1v1 team rosters", () => {
    expect(
      evaluateDuelEligibility(createDuelMatch({ gametype: "ca" })),
    ).toEqual({
      isRanked: false,
      unrankedReason: "unsupported_gametype",
    });

    const match = createDuelMatch();
    match.teams[0]!.players.push({
      ...match.teams[0]!.players[0]!,
      steamId: "76561198000000003",
      clientNum: 2,
    });
    expect(evaluateDuelEligibility(match)).toEqual({
      isRanked: false,
      unrankedReason: "invalid_team_size",
    });
  });

  it("rejects non-{0,1} team indices and forfeits with missing winner team (M7)", () => {
    const badTeamIndices = createDuelMatch();
    badTeamIndices.teams[0]!.teamIndex = 2;
    badTeamIndices.teams[1]!.teamIndex = 3;
    expect(evaluateDuelEligibility(badTeamIndices)).toEqual({
      isRanked: false,
      unrankedReason: "invalid_team_index",
    });

    const forfeitWithoutWinner = createDuelMatch({
      forfeit: true,
      forfeitWinnerTeam: null,
    });
    expect(evaluateDuelEligibility(forfeitWithoutWinner)).toEqual({
      isRanked: false,
      unrankedReason: "invalid_forfeit",
    });
  });

  it("allow-lists gametypeVariant for ranked duel eligibility", () => {
    expect(
      evaluateDuelEligibility(createDuelMatch({ gametypeVariant: "duel_ranked" })),
    ).toEqual({ isRanked: true, unrankedReason: null });

    expect(
      evaluateDuelEligibility(createDuelMatch({ gametypeVariant: "admin_manual" })),
    ).toEqual({ isRanked: true, unrankedReason: null });

    expect(
      evaluateDuelEligibility(createDuelMatch({ gametypeVariant: "duel_instagib" })),
    ).toEqual({ isRanked: false, unrankedReason: "unsupported_gametype" });

    expect(
      evaluateDuelEligibility(createDuelMatch({ gametypeVariant: "duel" })),
    ).toEqual({ isRanked: false, unrankedReason: "unsupported_gametype" });
  });
});

describe("predictDuelWinProbability", () => {
  it("returns 0.5 for equal ratings and symmetric probabilities summing to 1", () => {
    const pEqual = predictDuelWinProbability(
      { mu: INITIAL_MU, sigma: INITIAL_SIGMA },
      { mu: INITIAL_MU, sigma: INITIAL_SIGMA },
    );
    expect(pEqual).toBeCloseTo(0.5, 6);

    const a = { mu: 32.5, sigma: 2.8 };
    const b = { mu: 25.0, sigma: 3.2 };
    const pA = predictDuelWinProbability(a, b);
    const pB = predictDuelWinProbability(b, a);
    expect(pA).toBeGreaterThan(0.5);
    expect(pA).toBeLessThan(1);
    expect(pA + pB).toBeCloseTo(1, 6);
  });

  it("reduces confidence toward 0.5 when uncertainty sigma is higher", () => {
    const certain = predictDuelWinProbability(
      { mu: 30, sigma: 2.4 },
      { mu: 25, sigma: 2.4 },
    );
    const uncertain = predictDuelWinProbability(
      { mu: 30, sigma: INITIAL_SIGMA },
      { mu: 25, sigma: INITIAL_SIGMA },
    );
    expect(certain).toBeGreaterThan(uncertain);
    expect(uncertain).toBeGreaterThan(0.5);
  });
});
