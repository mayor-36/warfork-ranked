import { describe, expect, it } from "vitest";
import {
  botInternalCompetitionProvisionSchema,
  buildBracketSeedOrder,
  COMPETITION_RESERVED_SLUGS,
  competitionHostPermissionUpsertSchema,
  competitionSlugSchema,
  computeAutoSeeds,
  createCupCompetitionSchema,
  createDefaultCupBestOfRules,
  cupBestOfRulesSchema,
  cupManualResultSchema,
  cupVodRequestSchema,
  externalVodUrlSchema,
  findDownstreamAffectedMatches,
  generateDoubleElimBracket,
  generateSingleElimBracket,
  planDownstreamCascadeReset,
  planMatchAdvancement,
  promoteWaitlistForBracket,
  resolveMatchBestOf,
  updateCupCompetitionSchema,
  validateCompetitionRegions,
  type BracketMatchState,
  type BracketParticipant,
  type CupGrandFinalMode,
  type CupRatingSnapshotRow,
  type PlannedMatchUpdate,
} from "../src/index.js";

function makeParticipants(count: number): BracketParticipant[] {
  return Array.from({ length: count }, (_, i) => ({
    steamId: String(76561198300000001n + BigInt(i)),
    seed: i + 1,
  }));
}

function makeSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function applyUpdates(
  matches: BracketMatchState[],
  updates: readonly PlannedMatchUpdate[],
): void {
  const byKey = new Map(matches.map((m) => [m.matchKey, m]));
  for (const upd of updates) {
    const target = byKey.get(upd.matchKey);
    if (!target) {
      throw new Error(`Missing match ${upd.matchKey}`);
    }
    target.status = upd.status;
    target.player1SteamId = upd.player1SteamId;
    target.player1Seed = upd.player1Seed;
    target.player2SteamId = upd.player2SteamId;
    target.player2Seed = upd.player2Seed;
    target.winnerSteamId = upd.winnerSteamId;
    target.loserSteamId = upd.loserSteamId;
  }
}

function simulateTournament(
  initialMatches: BracketMatchState[],
  pickWinner: (match: BracketMatchState) => string,
  options?: { grandFinalMode?: CupGrandFinalMode },
): {
  completed: boolean;
  podium: {
    winnerSteamId: string;
    runnerUpSteamId: string;
    thirdPlaceSteamId: string | null;
  } | null;
  lossesBySteam: Map<string, number>;
  activatedReset: boolean;
  skippedReset: boolean;
} {
  const state = initialMatches.map((m) => ({ ...m }));
  const lossesBySteam = new Map<string, number>();
  let completed = false;
  let podium = null;
  let activatedReset = false;
  let skippedReset = false;

  for (let guard = 0; guard < 1000; guard++) {
    const nextReady = state.find((m) => m.status === "ready");
    if (!nextReady) {
      break;
    }
    const winner = pickWinner(nextReady);
    const plan = planMatchAdvancement(
      state,
      nextReady.matchKey,
      winner,
      options,
    );
    const loser =
      winner === nextReady.player1SteamId
        ? nextReady.player2SteamId!
        : nextReady.player1SteamId!;
    lossesBySteam.set(loser, (lossesBySteam.get(loser) ?? 0) + 1);
    if (plan.activatedResetMatchKey) activatedReset = true;
    if (plan.skippedResetMatchKey) skippedReset = true;
    applyUpdates(state, plan.updates);
    if (plan.competitionCompleted) {
      completed = true;
      podium = plan.podium;
    }
  }

  for (const m of state) {
    expect(["completed", "bye"]).toContain(m.status);
  }

  return { completed, podium, lossesBySteam, activatedReset, skippedReset };
}

describe("Competition region validation", () => {
  it("allows multi-region selections within the same super-region and deduplicates", () => {
    expect(
      validateCompetitionRegions("eu", ["eu-west", "eu-east", "eu-west"]),
    ).toEqual({
      ok: true,
      superRegion: "eu",
      regions: ["eu-west", "eu-east"],
    });
    expect(
      validateCompetitionRegions("na", ["na-east", "na-central", "na-west"]),
    ).toEqual({
      ok: true,
      superRegion: "na",
      regions: ["na-east", "na-central", "na-west"],
    });
  });

  it("rejects cross-super-region selections, empty arrays, and invalid regions", () => {
    expect(validateCompetitionRegions("eu", ["eu-west", "na-east"]).ok).toBe(
      false,
    );
    expect(validateCompetitionRegions("na", ["na-east", "eu-west"]).ok).toBe(
      false,
    );
    expect(validateCompetitionRegions("eu", []).ok).toBe(false);
    expect(validateCompetitionRegions("global", ["eu-west"]).ok).toBe(false);
    expect(validateCompetitionRegions("eu", ["eu"]).ok).toBe(false);
  });
});

describe("Competition Zod schemas", () => {
  it("validates competition slugs and rejects reserved names", () => {
    expect(competitionSlugSchema.parse("  Winter-Cup-2026 ")).toBe(
      "winter-cup-2026",
    );
    for (const reserved of COMPETITION_RESERVED_SLUGS) {
      expect(competitionSlugSchema.safeParse(reserved).success).toBe(false);
    }
    expect(competitionSlugSchema.safeParse("ab").success).toBe(false);
    expect(competitionSlugSchema.safeParse("bad_slug").success).toBe(false);
    expect(competitionSlugSchema.safeParse("-leading").success).toBe(false);
  });

  it("validates cupBestOfRulesSchema with defaults", () => {
    expect(cupBestOfRulesSchema.parse({})).toEqual(
      createDefaultCupBestOfRules(3),
    );
    expect(
      cupBestOfRulesSchema.parse({
        defaultBestOf: 1,
        semiFinals: 3,
        grandFinal: 5,
      }),
    ).toMatchObject({
      defaultBestOf: 1,
      semiFinals: 3,
      grandFinal: 5,
      quarterFinals: null,
      grandFinalReset: null,
    });
    expect(cupBestOfRulesSchema.parse({ defaultBestOf: 7 })).toMatchObject({
      defaultBestOf: 7,
    });
    expect(cupBestOfRulesSchema.safeParse({ defaultBestOf: 9 }).success).toBe(
      false,
    );
  });

  it("validates create/update cup schemas including super-region, min/max, and 3rd-place guard", () => {
    const valid = createCupCompetitionSchema.parse({
      slug: "winter-eu-1",
      title: "Winter EU Cup #1",
      format: "double_elim",
      superRegion: "eu",
      regions: ["eu-west", "eu-east"],
      mappoolSlugs: ["wfdm12", "WFDM2", "wfdm12"],
      startsAt: "2027-01-10T18:00:00Z",
    });
    expect(valid.mappoolSlugs).toEqual(["wfdm12", "wfdm2"]);
    expect(valid.minPlayers).toBe(4);
    expect(valid.maxPlayers).toBe(32);
    expect(valid.grandFinalMode).toBe("bracket_reset");
    expect(valid.ceremonialDmEnabled).toBe(false);
    expect(valid.ceremonialDmDeterminesSeeding).toBe(false);
    expect(valid.ceremonialDmTimeLimitMin).toBe(10);
    expect(valid.vetoMode).toBe("none");
    expect(valid.vetoVenue).toBe("either");
    expect(valid.bestOfRules.defaultBestOf).toBe(3);

    expect(
      createCupCompetitionSchema.safeParse({
        slug: "cross-region",
        title: "Cross Region",
        format: "single_elim",
        superRegion: "eu",
        regions: ["eu-west", "na-east"],
        mappoolSlugs: ["wfdm12"],
        startsAt: "2027-01-10T18:00:00Z",
      }).success,
    ).toBe(false);

    expect(
      createCupCompetitionSchema.safeParse({
        slug: "bad-minmax",
        title: "Bad Min Max",
        format: "single_elim",
        superRegion: "na",
        regions: ["na-east"],
        mappoolSlugs: ["wfdm12"],
        startsAt: "2027-01-10T18:00:00Z",
        minPlayers: 16,
        maxPlayers: 8,
      }).success,
    ).toBe(false);

    expect(
      createCupCompetitionSchema.safeParse({
        slug: "de-third",
        title: "DE Third",
        format: "double_elim",
        superRegion: "na",
        regions: ["na-east"],
        mappoolSlugs: ["wfdm12"],
        startsAt: "2027-01-10T18:00:00Z",
        hasThirdPlaceMatch: true,
      }).success,
    ).toBe(false);

    expect(
      updateCupCompetitionSchema.safeParse({ superRegion: "eu" }).success,
    ).toBe(false);
    expect(
      updateCupCompetitionSchema.safeParse({
        superRegion: "na",
        regions: ["na-east", "na-central"],
      }).success,
    ).toBe(true);

    // Mappool slugs are deduped and sorted alphabetically by slug
    const sortedUpdate = updateCupCompetitionSchema.parse({
      mappoolSlugs: ["wfdm6", "wfda1", "wfdm2", "wfda1"],
    });
    expect(sortedUpdate.mappoolSlugs).toEqual(["wfda1", "wfdm2", "wfdm6"]);
  });

  it("validates external VOD URLs, manual results, VOD requests, host permissions, and bot provision payloads", () => {
    for (const url of [
      "https://youtube.com/watch?v=abc",
      "https://www.youtube.com/watch?v=abc",
      "https://youtu.be/abc",
      "https://twitch.tv/videos/123",
      "https://www.twitch.tv/videos/123",
      "https://vimeo.com/123456",
    ]) {
      expect(externalVodUrlSchema.safeParse(url).success).toBe(true);
    }
    for (const bad of [
      "http://youtube.com/watch?v=abc",
      "https://evil.example/video",
      "javascript:alert(1)",
      "https://user:pass@youtube.com/watch?v=abc",
    ]) {
      expect(externalVodUrlSchema.safeParse(bad).success).toBe(false);
    }

    expect(
      cupManualResultSchema.parse({
        mode: "manual_score",
        cupMatchId: 12,
        games: [{ mapName: "WFDM12", player1Score: 15, player2Score: 10, winnerSlot: 1 }],
      }),
    ).toMatchObject({
      mode: "manual_score",
      cupMatchId: 12,
      confirmCascadeReset: false,
    });
    expect(
      cupManualResultSchema.safeParse({ mode: "walkover", cupMatchId: 5, winnerSlot: 3 })
        .success,
    ).toBe(false);

    expect(
      cupVodRequestSchema.parse({ cupMatchId: 7, povMode: "auto_chase", tier: "720p60" }),
    ).toMatchObject({ codec: "h264", includeTitleCards: true });
    expect(
      cupVodRequestSchema.parse({ cupMatchId: 7, povMode: "player1", tier: "1080p60" }),
    ).toMatchObject({ codec: "hevc" });

    expect(
      competitionHostPermissionUpsertSchema.parse({
        steamId: "76561198300000001",
      }),
    ).toMatchObject({
      allowedTypes: ["cup"],
      isActive: true,
      maxActiveCompetitions: 3,
    });

    expect(
      botInternalCompetitionProvisionSchema.safeParse({
        competitionId: 1,
        cupMatchId: 2,
        poolSlug: "winter-cup-1",
        regions: ["eu-west", "eu-east"],
        mappoolSlugs: ["wfdm12"],
        playerNames: ["Alice", "Bob"],
      }).success,
    ).toBe(true);
    expect(
      botInternalCompetitionProvisionSchema.safeParse({
        competitionId: 1,
        cupMatchId: 2,
        poolSlug: "winter-cup-1",
        regions: ["eu-west", "na-east"],
        mappoolSlugs: ["wfdm12"],
        playerNames: ["Alice", "Bob"],
      }).success,
    ).toBe(false);
  });
});

describe("Waitlist promotion & OpenSkill ordinal auto-seeding", () => {
  it("prioritizes checked-in main-spot players before checked-in waitlisted players in signup order", () => {
    const result = promoteWaitlistForBracket(
      [
        {
          steamId: "s-wl-2",
          status: "checked_in",
          wasWaitlisted: true,
          registeredAt: "2027-01-01T10:05:00Z",
        },
        {
          steamId: "s-main-noshow",
          status: "no_show",
          wasWaitlisted: false,
          registeredAt: "2027-01-01T10:00:00Z",
        },
        {
          steamId: "s-main-2",
          status: "checked_in",
          wasWaitlisted: false,
          registeredAt: "2027-01-01T10:02:00Z",
        },
        {
          steamId: "s-wl-1",
          status: "checked_in",
          wasWaitlisted: true,
          registeredAt: "2027-01-01T10:04:00Z",
        },
        {
          steamId: "s-main-1",
          status: "checked_in",
          wasWaitlisted: false,
          registeredAt: "2027-01-01T10:01:00Z",
        },
        {
          steamId: "s-wl-3",
          status: "checked_in",
          wasWaitlisted: true,
          registeredAt: "2027-01-01T10:06:00Z",
        },
      ],
      4,
    );

    expect(result.promoted.map((r) => r.steamId)).toEqual([
      "s-main-1",
      "s-main-2",
      "s-wl-1",
      "s-wl-2",
    ]);
    expect(result.overflowWaitlisted.map((r) => r.steamId)).toEqual(["s-wl-3"]);
    expect(result.notCheckedIn.map((r) => r.steamId)).toEqual(["s-main-noshow"]);
  });

  it("seeds strictly by best conservative ordinal across selected regions and shuffles unrated players at bottom", () => {
    const p1 = "76561198300000001";
    const p2 = "76561198300000002";
    const p3 = "76561198300000003";
    const u1 = "76561198300000004";
    const u2 = "76561198300000005";

    const ratings = new Map<string, CupRatingSnapshotRow[]>([
      [
        p1,
        [
          { steamId: p1, region: "eu-west", mu: 32, sigma: 6, displayRating: 1780, matchesPlayed: 10 }, // ord 14
          { steamId: p1, region: "eu-east", mu: 35, sigma: 5, displayRating: 1900, matchesPlayed: 20 }, // ord 20 (best!)
        ],
      ],
      [
        p2,
        [
          { steamId: p2, region: "eu-west", mu: 34, sigma: 3, displayRating: 1860, matchesPlayed: 40 }, // ord 25 (highest!)
        ],
      ],
      [
        p3,
        [
          { steamId: p3, region: "na-east", mu: 50, sigma: 2, displayRating: 2500, matchesPlayed: 50 }, // excluded region!
          { steamId: p3, region: "eu-west", mu: 28, sigma: 4, displayRating: 1620, matchesPlayed: 5 }, // ord 16
        ],
      ],
      [
        u1,
        [
          { steamId: u1, region: "na-east", mu: 45, sigma: 3, displayRating: 2300, matchesPlayed: 30 }, // excluded region -> unrated!
        ],
      ],
      [u2, []],
    ]);

    const seeded = computeAutoSeeds(
      [{ steamId: u1 }, { steamId: p3 }, { steamId: p1 }, { steamId: u2 }, { steamId: p2 }],
      ratings,
      ["eu-west", "eu-east"],
      makeSeededRng(42),
    );

    expect(seeded.slice(0, 3).map((s) => s.steamId)).toEqual([p2, p1, p3]);
    expect(seeded[0]).toMatchObject({
      seed: 1,
      seedOrdinalSnapshot: 25,
      seedRatingSnapshot: 1860,
      seedRegionSnapshot: "eu-west",
    });
    expect(seeded[1]).toMatchObject({
      seed: 2,
      seedOrdinalSnapshot: 20,
      seedRatingSnapshot: 1900,
      seedRegionSnapshot: "eu-east",
    });
    expect(seeded[2]).toMatchObject({
      seed: 3,
      seedOrdinalSnapshot: 16,
      seedRatingSnapshot: 1620,
      seedRegionSnapshot: "eu-west",
    });
    expect(seeded.slice(3).map((s) => s.seed)).toEqual([4, 5]);
    expect(seeded.slice(3).every((s) => s.seedOrdinalSnapshot === null)).toBe(true);
    expect(new Set(seeded.slice(3).map((s) => s.steamId))).toEqual(new Set([u1, u2]));
  });
});

describe("Bracket engine (Single & Double Elimination)", () => {
  const PLAYER_COUNTS = [2, 3, 4, 5, 6, 8, 12, 16, 32] as const;

  it("builds standard power-of-2 fold seed ordering", () => {
    expect(buildBracketSeedOrder(2)).toEqual([1, 2]);
    expect(buildBracketSeedOrder(4)).toEqual([1, 4, 2, 3]);
    expect(buildBracketSeedOrder(8)).toEqual([1, 8, 4, 5, 2, 7, 3, 6]);
    expect(buildBracketSeedOrder(16)).toEqual([
      1, 16, 8, 9, 4, 13, 5, 12, 2, 15, 7, 10, 3, 14, 6, 11,
    ]);
  });

  it("resolves stage-from-finals bestOf rules accurately", () => {
    const rules = cupBestOfRulesSchema.parse({
      defaultBestOf: 1,
      quarterFinals: 3,
      semiFinals: 3,
      thirdPlace: 3,
      winnersSemiFinals: 3,
      winnersFinal: 5,
      losersEarly: 1,
      losersSemiFinal: 3,
      losersFinal: 5,
      grandFinal: 5,
      grandFinalReset: 3,
    });

    expect(resolveMatchBestOf("winners", 4, rules, "single_elim")).toBe(1);
    expect(resolveMatchBestOf("winners", 3, rules, "single_elim")).toBe(3);
    expect(resolveMatchBestOf("winners", 2, rules, "single_elim")).toBe(3);
    expect(resolveMatchBestOf("winners", 1, rules, "single_elim")).toBe(5);
    expect(resolveMatchBestOf("third_place", 1, rules, "single_elim")).toBe(3);

    expect(resolveMatchBestOf("winners", 2, rules, "double_elim")).toBe(3);
    expect(resolveMatchBestOf("winners", 1, rules, "double_elim")).toBe(5);
    expect(resolveMatchBestOf("losers", 4, rules, "double_elim")).toBe(1);
    expect(resolveMatchBestOf("losers", 2, rules, "double_elim")).toBe(3);
    expect(resolveMatchBestOf("losers", 1, rules, "double_elim")).toBe(5);
    expect(resolveMatchBestOf("grand_final", 1, rules, "double_elim")).toBe(5);
    expect(resolveMatchBestOf("grand_final", 0, rules, "double_elim")).toBe(3);

    const fallbackRules = cupBestOfRulesSchema.parse({
      defaultBestOf: 1,
      grandFinal: 5,
    });
    expect(
      resolveMatchBestOf("grand_final", 0, fallbackRules, "double_elim"),
    ).toBe(5);
  });

  it("generates and completes Single Elimination brackets for 2..32 players with optional 3rd place", () => {
    const rules = createDefaultCupBestOfRules(3);

    for (const count of PLAYER_COUNTS) {
      const participants = makeParticipants(count);
      const bracket = generateSingleElimBracket(participants, {
        bestOfRules: rules,
        hasThirdPlaceMatch: true,
      });

      const hasThirdPlace = bracket.some((m) => m.matchKey === "3P-1");
      expect(hasThirdPlace).toBe(count >= 3);

      // Top seeds receive R1 BYEs when count is not a power of 2
      const r1 = bracket.filter(
        (m) => m.bracketSection === "winners" && m.roundNumber === 1,
      );
      const byeCount = r1.filter((m) => m.status === "bye").length;
      const bracketSize = Math.pow(2, Math.ceil(Math.log2(count)));
      expect(byeCount).toBe(bracketSize - count);
      for (const byeMatch of r1.filter((m) => m.status === "bye")) {
        expect(byeMatch.winnerSteamId).not.toBeNull();
      }

      // Simulate with higher seed always winning
      const sim = simulateTournament(bracket, (m) =>
        m.player1Seed! < m.player2Seed! ? m.player1SteamId! : m.player2SteamId!,
      );
      expect(sim.completed).toBe(true);
      expect(sim.podium?.winnerSteamId).toBe(participants[0]!.steamId);
      expect(sim.podium?.runnerUpSteamId).toBe(participants[1]!.steamId);
      if (count >= 3) {
        expect(sim.podium?.thirdPlaceSteamId).toBe(participants[2]!.steamId);
      } else {
        expect(sim.podium?.thirdPlaceSteamId).toBeNull();
      }
      expect(sim.lossesBySteam.get(participants[0]!.steamId) ?? 0).toBe(0);
    }
  });

  it("generates and completes Double Elimination brackets for 2..32 players (GF-2 skipped when Winners champ wins GF-1)", () => {
    const rules = createDefaultCupBestOfRules(3);

    for (const count of PLAYER_COUNTS) {
      const participants = makeParticipants(count);
      const bracket = generateDoubleElimBracket(participants, {
        bestOfRules: rules,
        grandFinalMode: "bracket_reset",
      });

      const sim = simulateTournament(bracket, (m) =>
        m.player1Seed! < m.player2Seed! ? m.player1SteamId! : m.player2SteamId!,
      );
      expect(sim.completed).toBe(true);
      expect(sim.skippedReset).toBe(true);
      expect(sim.activatedReset).toBe(false);
      expect(sim.podium?.winnerSteamId).toBe(participants[0]!.steamId);
      expect(sim.podium?.runnerUpSteamId).toBe(participants[1]!.steamId);
      if (count >= 3) {
        expect(sim.podium?.thirdPlaceSteamId).toBe(participants[2]!.steamId);
      } else {
        expect(sim.podium?.thirdPlaceSteamId).toBeNull();
      }

      // Every player except champion has exactly 2 losses
      for (const p of participants) {
        const losses = sim.lossesBySteam.get(p.steamId) ?? 0;
        if (p.steamId === sim.podium!.winnerSteamId) {
          expect(losses).toBe(0);
        } else {
          expect(losses).toBe(2);
        }
      }
    }
  });

  it("activates GF-2 reset when Losers champ wins GF-1 in bracket_reset mode, and finishes immediately in upper_advantage mode", () => {
    const rules = createDefaultCupBestOfRules(3);

    for (const count of PLAYER_COUNTS) {
      const participants = makeParticipants(count);

      // Case A: grandFinalMode = "bracket_reset", Losers champ wins GF-1 and GF-2
      const bracketReset = generateDoubleElimBracket(participants, {
        bestOfRules: rules,
        grandFinalMode: "bracket_reset",
      });
      const simReset = simulateTournament(bracketReset, (m) => {
        if (m.matchKey === "GF-1" || m.matchKey === "GF-2") {
          return m.player2SteamId!;
        }
        return m.player1Seed! < m.player2Seed!
          ? m.player1SteamId!
          : m.player2SteamId!;
      });
      expect(simReset.completed).toBe(true);
      expect(simReset.activatedReset).toBe(true);
      expect(simReset.skippedReset).toBe(false);
      expect(simReset.podium?.winnerSteamId).toBe(participants[1]!.steamId);
      expect(simReset.podium?.runnerUpSteamId).toBe(participants[0]!.steamId);
      expect(simReset.lossesBySteam.get(participants[1]!.steamId)).toBe(1);
      expect(simReset.lossesBySteam.get(participants[0]!.steamId)).toBe(2);

      // Case B: grandFinalMode = "upper_advantage", Losers champ wins GF-1 immediately
      const bracketUpperAdv = generateDoubleElimBracket(participants, {
        bestOfRules: rules,
        grandFinalMode: "upper_advantage",
      });
      expect(bracketUpperAdv.some((m) => m.matchKey === "GF-2")).toBe(false);
      const gf1 = bracketUpperAdv.find((m) => m.matchKey === "GF-1")!;
      expect(gf1.player1MapAdvantage).toBe(1);
      expect(gf1.player1Wins).toBe(1);
      expect(gf1.player2Wins).toBe(0);

      const simUpperAdv = simulateTournament(
        bracketUpperAdv,
        (m) => {
          if (m.matchKey === "GF-1") return m.player2SteamId!;
          return m.player1Seed! < m.player2Seed!
            ? m.player1SteamId!
            : m.player2SteamId!;
        },
        { grandFinalMode: "upper_advantage" },
      );
      expect(simUpperAdv.completed).toBe(true);
      expect(simUpperAdv.activatedReset).toBe(false);
      expect(simUpperAdv.podium?.winnerSteamId).toBe(participants[1]!.steamId);
      expect(simUpperAdv.podium?.runnerUpSteamId).toBe(participants[0]!.steamId);
    }
  });

  it("crosses Winners drop-ins to avoid immediate rematches in 8- and 16-player Double Elim", () => {
    const rules = createDefaultCupBestOfRules(3);
    const bracket8 = generateDoubleElimBracket(makeParticipants(8), {
      bestOfRules: rules,
    });
    const byKey8 = new Map(bracket8.map((m) => [m.matchKey, m]));
    expect(byKey8.get("W2-1")?.nextLoserMatchKey).toBe("L2-2");
    expect(byKey8.get("W2-2")?.nextLoserMatchKey).toBe("L2-1");

    const bracket16 = generateDoubleElimBracket(makeParticipants(16), {
      bestOfRules: rules,
    });
    const byKey16 = new Map(bracket16.map((m) => [m.matchKey, m]));
    expect(byKey16.get("W2-1")?.nextLoserMatchKey).toBe("L2-4");
    expect(byKey16.get("W2-2")?.nextLoserMatchKey).toBe("L2-3");
    expect(byKey16.get("W2-3")?.nextLoserMatchKey).toBe("L2-2");
    expect(byKey16.get("W2-4")?.nextLoserMatchKey).toBe("L2-1");
    expect(byKey16.get("W3-1")?.nextLoserMatchKey).toBe("L4-1");
    expect(byKey16.get("W3-2")?.nextLoserMatchKey).toBe("L4-2");
  });

  it("plans transitive downstream cascade resets while preserving unrelated BYE sibling slots", () => {
    const participants = makeParticipants(5);
    const bracket: BracketMatchState[] = generateDoubleElimBracket(
      participants,
      { bestOfRules: createDefaultCupBestOfRules(3), grandFinalMode: "bracket_reset" },
    );
    const s1 = participants[0]!.steamId;
    const s4 = participants[3]!.steamId;
    const s5 = participants[4]!.steamId;

    // W1-2 is 4 vs 5. Advance 4 -> W2-1 (vs seed 1 BYE), 5 -> L1-1 (vs BYE -> L2-1).
    const step1 = planMatchAdvancement(bracket, "W1-2", s4);
    applyUpdates(bracket, step1.updates);
    // Advance W2-1: 1 beats 4 -> 4 drops to L2-2 (vs BYE-vs-BYE -> L3-1).
    const step2 = planMatchAdvancement(bracket, "W2-1", s1);
    applyUpdates(bracket, step2.updates);

    const affected = findDownstreamAffectedMatches(bracket, "W1-2");
    const affectedKeys = affected.map((m) => m.matchKey);
    expect(affectedKeys).toContain("W2-1");
    expect(affectedKeys).toContain("L1-1");
    expect(affectedKeys).toContain("L2-1");
    expect(affectedKeys).toContain("L2-2");
    expect(affectedKeys).toContain("L3-1");

    const resetPlan = planDownstreamCascadeReset(bracket, "W1-2");
    applyUpdates(bracket, resetPlan.updates);

    const w2_1 = bracket.find((m) => m.matchKey === "W2-1")!;
    // Static Round 1 BYE winner (seed 1) stays intact in slot 1!
    expect(w2_1.player1SteamId).toBe(s1);
    expect(w2_1.player2SteamId).toBeNull();
    expect(w2_1.status).toBe("pending");

    // Re-apply W1-2 with seed 5 winning -> W2-1 becomes ready (1 vs 5) and L1-1 auto-advances 4 to L2-1
    const replay = planMatchAdvancement(bracket, "W1-2", s5);
    applyUpdates(bracket, replay.updates);
    expect(w2_1.player1SteamId).toBe(s1);
    expect(w2_1.player2SteamId).toBe(s5);
    expect(w2_1.status).toBe("ready");
    const l2_1 = bracket.find((m) => m.matchKey === "L2-1")!;
    expect(l2_1.player1SteamId).toBe(s4);
  });

  it("includes skipped GF-2 when planning cascade reset on GF-1", () => {
    const participants = makeParticipants(4);
    const bracket: BracketMatchState[] = generateDoubleElimBracket(
      participants,
      { bestOfRules: createDefaultCupBestOfRules(3), grandFinalMode: "bracket_reset" },
    );
    const sim = simulateTournament(bracket, (m) =>
      m.player1Seed! < m.player2Seed! ? m.player1SteamId! : m.player2SteamId!,
    );
    expect(sim.skippedReset).toBe(true);

    // Run on a live state where GF-1 is completed and GF-2 is bye
    const live = generateDoubleElimBracket(participants, {
      bestOfRules: createDefaultCupBestOfRules(3),
      grandFinalMode: "bracket_reset",
    });
    for (let i = 0; i < 10; i++) {
      const r = live.find((m) => m.status === "ready");
      if (!r) break;
      const p = planMatchAdvancement(
        live,
        r.matchKey,
        r.player1Seed! < r.player2Seed! ? r.player1SteamId! : r.player2SteamId!,
      );
      applyUpdates(live, p.updates);
    }
    expect(live.find((m) => m.matchKey === "GF-2")?.status).toBe("bye");

    const affected = findDownstreamAffectedMatches(live, "GF-1");
    expect(affected.map((m) => m.matchKey)).toEqual(["GF-2"]);
    const resetPlan = planDownstreamCascadeReset(live, "GF-1");
    applyUpdates(live, resetPlan.updates);
    expect(live.find((m) => m.matchKey === "GF-2")?.status).toBe("pending");
  });
});
