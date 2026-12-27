import { describe, expect, it } from "vitest";
import {
  applyVetoAction,
  botInternalCeremonialDmProvisionSchema,
  botInternalCompetitionProvisionSchema,
  buildVetoSequence,
  ceremonialDmManualResultSchema,
  COMPETITION_STATUSES,
  computeCeremonialDmSeeds,
  createCupCompetitionSchema,
  createDefaultCupBestOfRules,
  CUP_BEST_OF_VALUES,
  CUP_CEREMONIAL_DM_STATUSES,
  CUP_GRAND_FINAL_MODES,
  CUP_STOCK_WFDM_MAPS,
  CUP_VETO_MODES,
  CUP_VETO_RECORDED_VENUES,
  CUP_VETO_STATUSES,
  CUP_VETO_VENUES,
  cupBestOfRulesSchema,
  cupManualResultSchema,
  generateDoubleElimBracket,
  getCurrentVetoTurn,
  getMaxMapsForMatch,
  initializeVetoState,
  internalServerMapsSyncSchema,
  internalVetoEventSchema,
  isStockWfdmMap,
  isVetoComplete,
  maxRequiredMapsForCup,
  planMatchAdvancement,
  rconCommandSchema,
  shouldTriggerCeremonialDm,
  updateCupCompetitionSchema,
  type ActiveCupVetoMode,
  type BracketParticipant,
  type CeremonialDmResultRow,
  type CupRatingSnapshotRow,
} from "../src/index.js";

function makeParticipants(count: number): BracketParticipant[] {
  return Array.from({ length: count }, (_, i) => ({
    steamId: String(76561198400000001n + BigInt(i)),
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

function formatSequence(
  mode: ActiveCupVetoMode,
  poolSize: number,
  maxMaps: number,
): string {
  return buildVetoSequence(mode, poolSize, maxMaps)
    .map((s) => `${s.action === "ban" ? "B" : "P"}(${s.actor})`)
    .join(" ");
}

describe("Phase 6B constants & Bo7 / 1-map advantage helpers", () => {
  it("exposes all Phase 6B constants in expected order", () => {
    expect(COMPETITION_STATUSES).toEqual([
      "draft",
      "registration",
      "check_in",
      "check_in_closed",
      "ceremonial_dm",
      "in_progress",
      "completed",
      "cancelled",
    ]);
    expect(CUP_BEST_OF_VALUES).toEqual([1, 3, 5, 7]);
    expect(CUP_GRAND_FINAL_MODES).toEqual(["bracket_reset", "upper_advantage"]);
    expect(CUP_VETO_MODES).toEqual(["none", "ban_first", "pick_first"]);
    expect(CUP_VETO_VENUES).toEqual(["either", "discord_only", "ingame_only"]);
    expect(CUP_CEREMONIAL_DM_STATUSES).toEqual([
      "pending",
      "provisioned",
      "in_progress",
      "completed",
      "skipped",
    ]);
    expect(CUP_VETO_STATUSES).toEqual(["pending", "in_progress", "completed"]);
    expect(CUP_VETO_RECORDED_VENUES).toEqual(["discord", "ingame", "manual"]);
  });

  it("exposes all 20 stock wfdm1-wfdm20 maps in natural order and validates via isStockWfdmMap", () => {
    const slugs = CUP_STOCK_WFDM_MAPS.map((m) => m.slug);
    expect(slugs).toEqual(Array.from({ length: 20 }, (_, i) => `wfdm${i + 1}`));
    expect(new Set(slugs).size).toBe(20);
    for (const m of CUP_STOCK_WFDM_MAPS) {
      expect(m.displayName.trim().length).toBeGreaterThan(0);
    }
    expect(isStockWfdmMap("wfdm17")).toBe(true);
    expect(isStockWfdmMap("WFDM20")).toBe(true);
    expect(isStockWfdmMap(" wfdm4 ")).toBe(true);
    expect(isStockWfdmMap("wfdm21")).toBe(false);
    expect(isStockWfdmMap("wfdm0")).toBe(false);
    expect(isStockWfdmMap("wfca1")).toBe(false);
    expect(isStockWfdmMap("wfdm3beta")).toBe(false);
  });

  it("computes getMaxMapsForMatch and maxRequiredMapsForCup accurately", () => {
    expect(getMaxMapsForMatch(1, 0)).toBe(1);
    expect(getMaxMapsForMatch(1, 1)).toBe(1);
    expect(getMaxMapsForMatch(3, 0)).toBe(3);
    expect(getMaxMapsForMatch(3, 1)).toBe(2);
    expect(getMaxMapsForMatch(5, 0)).toBe(5);
    expect(getMaxMapsForMatch(5, 1)).toBe(4);
    expect(getMaxMapsForMatch(7, 0)).toBe(7);
    expect(getMaxMapsForMatch(7, 1)).toBe(6);

    const bo3WithBo5Gf = cupBestOfRulesSchema.parse({
      defaultBestOf: 3,
      grandFinal: 5,
    });
    expect(
      maxRequiredMapsForCup("double_elim", "bracket_reset", bo3WithBo5Gf),
    ).toBe(5);
    expect(
      maxRequiredMapsForCup("double_elim", "upper_advantage", bo3WithBo5Gf),
    ).toBe(4);

    const bo5WithBo7Gf = cupBestOfRulesSchema.parse({
      defaultBestOf: 5,
      grandFinal: 7,
    });
    expect(
      maxRequiredMapsForCup("double_elim", "upper_advantage", bo5WithBo7Gf),
    ).toBe(6);
    expect(
      maxRequiredMapsForCup("double_elim", "bracket_reset", bo5WithBo7Gf),
    ).toBe(7);
    expect(
      maxRequiredMapsForCup("single_elim", "bracket_reset", bo5WithBo7Gf),
    ).toBe(7);
  });
});

describe("Phase 6B schemas & super-refinements", () => {
  const baseCup = {
    slug: "phase6b-cup-1",
    title: "Phase 6B Test Cup",
    format: "double_elim" as const,
    superRegion: "eu" as const,
    regions: ["eu-west" as const],
    mappoolSlugs: ["wfdm1", "wfdm2", "wfdm3", "wfdm4", "wfdm5", "wfdm6", "wfdm7"],
    startsAt: "2027-02-01T18:00:00Z",
  };

  it("enforces upper_advantage requires Grand Final bestOf >= 3", () => {
    expect(
      createCupCompetitionSchema.safeParse({
        ...baseCup,
        grandFinalMode: "upper_advantage",
        bestOfRules: { defaultBestOf: 1 },
      }).success,
    ).toBe(false);

    expect(
      createCupCompetitionSchema.safeParse({
        ...baseCup,
        grandFinalMode: "upper_advantage",
        bestOfRules: { defaultBestOf: 1, grandFinal: 3 },
      }).success,
    ).toBe(true);

    expect(
      createCupCompetitionSchema.safeParse({
        ...baseCup,
        grandFinalMode: "upper_advantage",
        bestOfRules: { defaultBestOf: 5, grandFinal: 7 },
      }).success,
    ).toBe(true);
  });

  it("enforces ceremonialDmDeterminesSeeding requires ceremonialDmEnabled", () => {
    expect(
      createCupCompetitionSchema.safeParse({
        ...baseCup,
        ceremonialDmEnabled: false,
        ceremonialDmDeterminesSeeding: true,
      }).success,
    ).toBe(false);

    const valid = createCupCompetitionSchema.parse({
      ...baseCup,
      ceremonialDmEnabled: true,
      ceremonialDmDeterminesSeeding: true,
      ceremonialDmMap: "WFDM2",
      ceremonialDmTimeLimitMin: 12,
    });
    expect(valid.ceremonialDmMap).toBe("wfdm2");
    expect(valid.ceremonialDmTimeLimitMin).toBe(12);

    expect(
      createCupCompetitionSchema.safeParse({
        ...baseCup,
        ceremonialDmEnabled: true,
        ceremonialDmTimeLimitMin: 2,
      }).success,
    ).toBe(false);

    expect(
      createCupCompetitionSchema.safeParse({
        ...baseCup,
        ceremonialDmEnabled: true,
        ceremonialDmTimeLimitMin: 31,
      }).success,
    ).toBe(false);
  });

  it("validates ceremonialDmMinPlayersGt threshold and evaluates shouldTriggerCeremonialDm", () => {
    const defaultParsed = createCupCompetitionSchema.parse(baseCup);
    expect(defaultParsed.ceremonialDmMinPlayersGt).toBeNull();

    expect(
      createCupCompetitionSchema.safeParse({
        ...baseCup,
        ceremonialDmEnabled: false,
        ceremonialDmMinPlayersGt: 8,
      }).success,
    ).toBe(false);

    expect(
      createCupCompetitionSchema.safeParse({
        ...baseCup,
        maxPlayers: 8,
        ceremonialDmEnabled: true,
        ceremonialDmMinPlayersGt: 8,
      }).success,
    ).toBe(false);

    expect(
      createCupCompetitionSchema.safeParse({
        ...baseCup,
        ceremonialDmEnabled: true,
        ceremonialDmMinPlayersGt: 0,
      }).success,
    ).toBe(false);

    const valid = createCupCompetitionSchema.parse({
      ...baseCup,
      maxPlayers: 16,
      ceremonialDmEnabled: true,
      ceremonialDmMinPlayersGt: 8,
    });
    expect(valid.ceremonialDmMinPlayersGt).toBe(8);

    expect(
      updateCupCompetitionSchema.safeParse({
        ceremonialDmEnabled: false,
        ceremonialDmMinPlayersGt: 8,
      }).success,
    ).toBe(false);

    expect(
      updateCupCompetitionSchema.safeParse({
        maxPlayers: 8,
        ceremonialDmMinPlayersGt: 8,
      }).success,
    ).toBe(false);

    expect(
      updateCupCompetitionSchema.parse({ ceremonialDmMinPlayersGt: null })
        .ceremonialDmMinPlayersGt,
    ).toBeNull();

    expect(shouldTriggerCeremonialDm(false, null, 16)).toBe(false);
    expect(shouldTriggerCeremonialDm(true, null, 2)).toBe(true);
    expect(shouldTriggerCeremonialDm(true, 8, 8)).toBe(false);
    expect(shouldTriggerCeremonialDm(true, 8, 9)).toBe(true);
  });

  it("validates and normalizes internalServerMapsSyncSchema", () => {
    const parsed = internalServerMapsSyncSchema.parse({
      maps: ["WFDM17", "wfdm2", "wfdm17", "big_ffa-1"],
    });
    expect(parsed.maps).toEqual(["big_ffa-1", "wfdm17", "wfdm2"]);

    expect(
      internalServerMapsSyncSchema.safeParse({
        maps: ["../etc/passwd"],
      }).success,
    ).toBe(false);
  });

  it("enforces vetoMode !== 'none' requires sufficient unique maps in mappoolSlugs", () => {
    // Bo5 GF with upper_advantage requires 4 maps; 3 fails, 4 succeeds
    expect(
      createCupCompetitionSchema.safeParse({
        ...baseCup,
        grandFinalMode: "upper_advantage",
        bestOfRules: { defaultBestOf: 3, grandFinal: 5 },
        vetoMode: "ban_first",
        vetoVenue: "either",
        mappoolSlugs: ["wfdm1", "wfdm2", "wfdm3"],
      }).success,
    ).toBe(false);

    expect(
      createCupCompetitionSchema.safeParse({
        ...baseCup,
        grandFinalMode: "upper_advantage",
        bestOfRules: { defaultBestOf: 3, grandFinal: 5 },
        vetoMode: "pick_first",
        vetoVenue: "discord_only",
        mappoolSlugs: ["wfdm1", "wfdm2", "wfdm3", "wfdm4"],
      }).success,
    ).toBe(true);

    // Bo7 GF with bracket_reset requires 7 maps; 6 fails, 7 succeeds
    expect(
      createCupCompetitionSchema.safeParse({
        ...baseCup,
        grandFinalMode: "bracket_reset",
        bestOfRules: { defaultBestOf: 3, grandFinal: 7 },
        vetoMode: "ban_first",
        mappoolSlugs: ["wfdm1", "wfdm2", "wfdm3", "wfdm4", "wfdm5", "wfdm6"],
      }).success,
    ).toBe(false);

    expect(
      createCupCompetitionSchema.safeParse({
        ...baseCup,
        grandFinalMode: "bracket_reset",
        bestOfRules: { defaultBestOf: 3, grandFinal: 7 },
        vetoMode: "ban_first",
        mappoolSlugs: [
          "wfdm1",
          "wfdm2",
          "wfdm3",
          "wfdm4",
          "wfdm5",
          "wfdm6",
          "wfdm7",
        ],
      }).success,
    ).toBe(true);

    // updateCupCompetitionSchema preserves undefined ceremonialDmMap and validates refinements
    const partial = updateCupCompetitionSchema.parse({ title: "Updated Title" });
    expect(partial.ceremonialDmMap).toBeUndefined();
    expect(
      updateCupCompetitionSchema.safeParse({
        ceremonialDmEnabled: false,
        ceremonialDmDeterminesSeeding: true,
      }).success,
    ).toBe(false);
  });

  it("supports up to 7 manual games for Bo7 in cupManualResultSchema", () => {
    const games7 = Array.from({ length: 7 }, (_, i) => ({
      gameNumber: i + 1,
      mapName: `wfdm${i + 1}`,
      player1Score: 15,
      player2Score: 10,
      winnerSlot: (i % 2 === 0 ? 1 : 2) as 1 | 2,
    }));
    expect(
      cupManualResultSchema.safeParse({
        mode: "manual_score",
        cupMatchId: 42,
        games: games7,
      }).success,
    ).toBe(true);

    expect(
      cupManualResultSchema.safeParse({
        mode: "manual_score",
        cupMatchId: 42,
        games: [...games7, { gameNumber: 8, winnerSlot: 1 }],
      }).success,
    ).toBe(false);
  });

  it("validates new provision, veto event, ceremonial DM manual result, and RCON schemas", () => {
    expect(
      botInternalCompetitionProvisionSchema.parse({
        competitionId: 10,
        cupMatchId: 20,
        poolSlug: "winter-cup-1",
        regions: ["eu-west"],
        mappoolSlugs: ["wfdm1", "wfdm2", "wfdm3"],
        playerNames: ["Alpha", "Beta"],
        initialMapSlug: "WFDM2",
        bestOf: 7,
        player1MapAdvantage: 1,
        vetoMode: "pick_first",
        vetoVenue: "either",
      }),
    ).toMatchObject({
      initialMapSlug: "wfdm2",
      bestOf: 7,
      player1MapAdvantage: 1,
      vetoMode: "pick_first",
      vetoVenue: "either",
    });

    expect(
      botInternalCeremonialDmProvisionSchema.parse({
        competitionId: 10,
        regions: ["na-east", "na-central"],
        mapSlug: "WFDM12",
        timeLimitMin: 10,
        competitionTitle: "NA Weekend Cup",
      }),
    ).toMatchObject({
      mapSlug: "wfdm12",
      timeLimitMin: 10,
      reservedServerIds: [],
    });

    expect(
      botInternalCeremonialDmProvisionSchema.safeParse({
        competitionId: 10,
        regions: ["na-east", "eu-west"],
        mapSlug: "wfdm12",
        competitionTitle: "Cross Region",
      }).success,
    ).toBe(false);

    const p1 = "76561198400000001";
    const p2 = "76561198400000002";
    const p3 = "76561198400000003";

    expect(
      internalVetoEventSchema.safeParse({
        eventType: "veto_started",
        cupMatchId: 5,
        coinTossWinnerSteamId: p1,
        firstActorSteamId: p1,
        secondActorSteamId: p2,
        occurredAt: 1735160000,
      }).success,
    ).toBe(true);

    expect(
      internalVetoEventSchema.safeParse({
        eventType: "veto_started",
        cupMatchId: 5,
        coinTossWinnerSteamId: p3,
        firstActorSteamId: p1,
        secondActorSteamId: p2,
      }).success,
    ).toBe(false);

    expect(
      internalVetoEventSchema.safeParse({
        eventType: "veto_completed",
        cupMatchId: 5,
        coinTossWinnerSteamId: p2,
        firstActorSteamId: p2,
        secondActorSteamId: p1,
        steps: [
          { stepIndex: 0, action: "ban", actor: "A", actorSteamId: p2, mapSlug: "wfdm1" },
          { stepIndex: 1, action: "ban", actor: "B", actorSteamId: p1, mapSlug: "wfdm2" },
          { stepIndex: 2, action: "decider", actor: "auto", actorSteamId: null, mapSlug: "wfdm3" },
        ],
        pickedMaps: ["wfdm3"],
        bannedMaps: ["wfdm1", "wfdm2"],
      }).success,
    ).toBe(true);

    expect(
      ceremonialDmManualResultSchema.safeParse({
        mode: "manual_score",
        entries: [
          { steamId: p1, score: 25, deaths: 5, damageGiven: 4200 },
          { steamId: p2, score: 20, deaths: 8, damageGiven: 3800 },
        ],
      }).success,
    ).toBe(true);

    // Reject duplicate steamId in manual DM standings
    expect(
      ceremonialDmManualResultSchema.safeParse({
        mode: "manual_score",
        entries: [
          { steamId: p1, score: 25 },
          { steamId: p1, score: 20 },
        ],
      }).success,
    ).toBe(false);

    expect(
      ceremonialDmManualResultSchema.safeParse({
        mode: "link_match",
        matchId: 123,
      }).success,
    ).toBe(true);

    expect(
      ceremonialDmManualResultSchema.safeParse({
        mode: "skip",
        adminNote: "Skipped due to late start",
      }).success,
    ).toBe(true);

    // Hardened RCON commands
    expect(
      rconCommandSchema.parse({
        command: "competition_assign_refresh",
        cupMatchId: 99,
      }),
    ).toEqual({ command: "competition_assign_refresh", cupMatchId: 99 });

    expect(
      rconCommandSchema.parse({
        command: "competition_dm_start",
        mapSlug: "WFDM2",
        timeLimitMin: 10,
      }),
    ).toEqual({ command: "competition_dm_start", mapSlug: "wfdm2", timeLimitMin: 10 });

    expect(
      rconCommandSchema.safeParse({
        command: "competition_dm_start",
        mapSlug: "wfdm2; quit",
        timeLimitMin: 10,
      }).success,
    ).toBe(false);

    expect(
      rconCommandSchema.parse({
        command: "competition_dm_timelimit",
        timeLimitMin: 15,
      }),
    ).toEqual({ command: "competition_dm_timelimit", timeLimitMin: 15 });

    expect(
      rconCommandSchema.parse({ command: "competition_dm_return" }),
    ).toEqual({ command: "competition_dm_return", gametype: "duel_ranked" });

    expect(
      rconCommandSchema.parse({ command: "competition_dm_gametype" }),
    ).toEqual({ command: "competition_dm_gametype", gametype: "dm_ranked" });
  });
});

describe("Double Elimination upper_advantage & Bo7 bracket generation", () => {
  it("throws when upper_advantage GF-1 has bestOf < 3", () => {
    const participants = makeParticipants(4);
    expect(() =>
      generateDoubleElimBracket(participants, {
        bestOfRules: createDefaultCupBestOfRules(1),
        grandFinalMode: "upper_advantage",
      }),
    ).toThrow(/bestOf >= 3/);
  });

  it("generates GF-1 with 1-0 advantage, Bo7, no GF-2, and completes on either winner", () => {
    const participants = makeParticipants(4);
    const rules = cupBestOfRulesSchema.parse({
      defaultBestOf: 3,
      grandFinal: 7,
    });

    const bracket = generateDoubleElimBracket(participants, {
      bestOfRules: rules,
      grandFinalMode: "upper_advantage",
    });
    expect(bracket.some((m) => m.matchKey === "GF-2")).toBe(false);
    const gf1 = bracket.find((m) => m.matchKey === "GF-1")!;
    expect(gf1.bestOf).toBe(7);
    expect(gf1.player1MapAdvantage).toBe(1);
    expect(gf1.player1Wins).toBe(1);
    expect(gf1.player2Wins).toBe(0);

    for (const m of bracket) {
      if (m.matchKey !== "GF-1") {
        expect(m.player1MapAdvantage).toBe(0);
      }
    }

    // Set up GF-1 as ready with known players and test both winners completing immediately
    const readyBracket = bracket.map((m) => {
      if (m.matchKey === "L2-1") {
        return {
          ...m,
          status: "completed" as const,
          loserSteamId: participants[2]!.steamId,
        };
      }
      if (m.matchKey === "GF-1") {
        return {
          ...m,
          status: "ready" as const,
          player1SteamId: participants[0]!.steamId,
          player1Seed: 1,
          player2SteamId: participants[1]!.steamId,
          player2Seed: 2,
        };
      }
      return { ...m };
    });

    const ubWin = planMatchAdvancement(
      readyBracket,
      "GF-1",
      participants[0]!.steamId,
      { grandFinalMode: "upper_advantage" },
    );
    expect(ubWin.competitionCompleted).toBe(true);
    expect(ubWin.activatedResetMatchKey).toBeNull();
    expect(ubWin.podium).toEqual({
      winnerSteamId: participants[0]!.steamId,
      runnerUpSteamId: participants[1]!.steamId,
      thirdPlaceSteamId: participants[2]!.steamId,
    });

    const lbWin = planMatchAdvancement(
      readyBracket,
      "GF-1",
      participants[1]!.steamId,
      { grandFinalMode: "upper_advantage" },
    );
    expect(lbWin.competitionCompleted).toBe(true);
    expect(lbWin.activatedResetMatchKey).toBeNull();
    expect(lbWin.podium).toEqual({
      winnerSteamId: participants[1]!.steamId,
      runnerUpSteamId: participants[0]!.steamId,
      thirdPlaceSteamId: participants[2]!.steamId,
    });
  });
});

describe("Ceremonial DM seeding (computeCeremonialDmSeeds)", () => {
  it("sorts DM finishers by score DESC, damageGiven DESC, deaths ASC, ordinal DESC, displayRating DESC, then appends DM no-shows via OpenSkill", () => {
    const [p1, p2, p3, p4, p5, p6, p7, p8, p9] = makeParticipants(9).map(
      (p) => p.steamId,
    ) as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    const outsider = "76561198499999999";

    const dmResults: CeremonialDmResultRow[] = [
      // p1: highest score
      { steamId: p1, score: 30, damageGiven: 4000, deaths: 10 },
      // p2 & p3: tied score 25; p2 has higher damageGiven
      { steamId: p2, score: 25, damageGiven: 4500, deaths: 12 },
      { steamId: p3, score: 25, damageGiven: 4100, deaths: 5 },
      // p4 & p5: tied score 20 & damageGiven 3000; p4 has fewer deaths
      { steamId: p4, score: 20, damageGiven: 3000, deaths: 7 },
      { steamId: p5, score: 20, damageGiven: 3000, deaths: 9 },
      // p6 & p7: tied score 15, damageGiven 2000, deaths 10; p6 is rated, p7 is unrated
      { steamId: p6, score: 15, damageGiven: 2000, deaths: 10 },
      { steamId: p7, score: 15, damageGiven: 2000, deaths: 10 },
      // Unregistered player who joined DM server — must be ignored
      { steamId: outsider, score: 99, damageGiven: 99999, deaths: 0 },
    ];

    const ratings = new Map<string, CupRatingSnapshotRow[]>([
      [
        p6,
        [
          {
            steamId: p6,
            region: "eu-west",
            mu: 30,
            sigma: 4,
            displayRating: 1700,
            matchesPlayed: 15,
          },
        ],
      ],
      // p8 (no-show) has higher OpenSkill than p6, yet MUST seed below all DM finishers!
      [
        p8,
        [
          {
            steamId: p8,
            region: "eu-east",
            mu: 45,
            sigma: 2,
            displayRating: 2400,
            matchesPlayed: 60,
          },
        ],
      ],
      // p9 (no-show, unrated) -> seeds last below p8
      [p9, []],
    ]);

    const seeded = computeCeremonialDmSeeds(
      [p9, p7, p5, p3, p1, p8, p6, p4, p2].map((steamId) => ({ steamId })),
      dmResults,
      ratings,
      ["eu-west", "eu-east"],
      makeSeededRng(7),
    );

    expect(seeded.map((s) => s.steamId)).toEqual([
      p1,
      p2,
      p3,
      p4,
      p5,
      p6,
      p7,
      p8,
      p9,
    ]);
    expect(seeded.map((s) => s.seed)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    // OpenSkill snapshots preserved on both DM finishers and no-shows
    expect(seeded[5]).toMatchObject({
      steamId: p6,
      seed: 6,
      seedOrdinalSnapshot: 18,
      seedRatingSnapshot: 1700,
      seedRegionSnapshot: "eu-west",
    });
    expect(seeded[7]).toMatchObject({
      steamId: p8,
      seed: 8,
      seedOrdinalSnapshot: 39,
      seedRatingSnapshot: 2400,
      seedRegionSnapshot: "eu-east",
    });
    expect(seeded[8]).toMatchObject({
      steamId: p9,
      seed: 9,
      seedOrdinalSnapshot: null,
      seedRatingSnapshot: null,
      seedRegionSnapshot: null,
    });
  });
});

describe("Deterministic coin-toss map veto engine (veto.ts)", () => {
  it("matches every sequence in the Phase 6B Section 4.5 specification table", () => {
    // Bo1, P=5, M=1
    expect(formatSequence("ban_first", 5, 1)).toBe("B(A) B(B) B(A) B(B)");
    expect(formatSequence("pick_first", 5, 1)).toBe("B(A) B(B) B(A) B(B)");

    // Bo1, P=7, M=1
    expect(formatSequence("ban_first", 7, 1)).toBe(
      "B(A) B(B) B(A) B(B) B(A) B(B)",
    );
    expect(formatSequence("pick_first", 7, 1)).toBe(
      "B(A) B(B) B(A) B(B) B(A) B(B)",
    );

    // Bo3, P=5, M=3
    expect(formatSequence("ban_first", 5, 3)).toBe("B(A) B(B) P(A) P(B)");
    expect(formatSequence("pick_first", 5, 3)).toBe("P(A) P(B) B(A) B(B)");

    // Bo3, P=7, M=3
    expect(formatSequence("ban_first", 7, 3)).toBe(
      "B(A) B(B) B(A) B(B) P(A) P(B)",
    );
    expect(formatSequence("pick_first", 7, 3)).toBe(
      "P(A) P(B) B(A) B(B) B(A) B(B)",
    );

    // Bo5, P=7, M=5
    expect(formatSequence("ban_first", 7, 5)).toBe(
      "B(A) B(B) P(A) P(B) P(A) P(B)",
    );
    expect(formatSequence("pick_first", 7, 5)).toBe(
      "P(A) P(B) P(A) P(B) B(A) B(B)",
    );

    // Bo5 (1-0 UB Adv), P=7, M=4
    expect(formatSequence("ban_first", 7, 4)).toBe(
      "B(A) B(B) B(A) P(B) P(A) P(B)",
    );
    expect(formatSequence("pick_first", 7, 4)).toBe(
      "P(A) P(B) P(A) B(B) B(A) B(B)",
    );

    // Bo7, P=7, M=7
    expect(formatSequence("ban_first", 7, 7)).toBe(
      "P(A) P(B) P(A) P(B) P(A) P(B)",
    );
    expect(formatSequence("pick_first", 7, 7)).toBe(
      "P(A) P(B) P(A) P(B) P(A) P(B)",
    );

    // Bo7 (1-0 UB Adv), P=7, M=6
    expect(formatSequence("ban_first", 7, 6)).toBe(
      "B(A) P(B) P(A) P(B) P(A) P(B)",
    );
    expect(formatSequence("pick_first", 7, 6)).toBe(
      "P(A) P(B) P(A) P(B) P(A) B(B)",
    );

    // Bo7 (1-0 UB Adv), P=9, M=6
    expect(formatSequence("ban_first", 9, 6)).toBe(
      "B(A) B(B) B(A) P(B) P(A) P(B) P(A) P(B)",
    );
    expect(formatSequence("pick_first", 9, 6)).toBe(
      "P(A) P(B) P(A) P(B) P(A) B(B) B(A) B(B)",
    );
  });

  it("executes a full Bo5 (1-0 UB Adv) ban_first veto with auto-decider and rejects invalid turns/maps", () => {
    const p1 = "76561198400000001";
    const p2 = "76561198400000002";
    const pool = ["wfdm1", "wfdm2", "wfdm3", "wfdm4", "wfdm5", "wfdm6", "wfdm7"];

    let state = initializeVetoState({
      mode: "ban_first",
      poolMaps: pool,
      maxMaps: getMaxMapsForMatch(5, 1), // 4
      player1SteamId: p1,
      player2SteamId: p2,
      coinTossRoll: 1, // p2 wins coin toss -> Actor A = p2, Actor B = p1
    });

    expect(state.coinTossWinnerSteamId).toBe(p2);
    expect(state.firstActorSteamId).toBe(p2);
    expect(state.secondActorSteamId).toBe(p1);
    expect(isVetoComplete(state)).toBe(false);

    // Out-of-turn player rejected
    expect(() =>
      applyVetoAction(state, { actorSteamId: p1, mapSlug: "wfdm1" }),
    ).toThrow(/turn/i);

    // Unknown map rejected
    expect(() =>
      applyVetoAction(state, { actorSteamId: p2, mapSlug: "nonexistent" }),
    ).toThrow(/not available/i);

    // Step 0: B(A=p2)
    expect(getCurrentVetoTurn(state)).toMatchObject({
      stepIndex: 0,
      action: "ban",
      actor: "A",
      actorSteamId: p2,
    });
    state = applyVetoAction(state, { actorSteamId: p2, mapSlug: "wfdm1" });

    // Re-selecting already banned map rejected
    expect(() =>
      applyVetoAction(state, { actorSteamId: p1, mapSlug: "wfdm1" }),
    ).toThrow(/not available/i);

    // Step 1: B(B=p1)
    state = applyVetoAction(state, { actorSteamId: p1, mapSlug: "wfdm2" });
    // Step 2: B(A=p2)
    state = applyVetoAction(state, { actorSteamId: p2, mapSlug: "wfdm3" });
    // Step 3: P(B=p1)
    expect(getCurrentVetoTurn(state)).toMatchObject({
      stepIndex: 3,
      action: "pick",
      actor: "B",
      actorSteamId: p1,
    });
    state = applyVetoAction(state, { actorSteamId: p1, mapSlug: "wfdm4" });
    // Step 4: P(A=p2)
    state = applyVetoAction(state, { actorSteamId: p2, mapSlug: "wfdm5" });
    // Step 5: P(B=p1) -> leaves wfdm7 as automatic Decider
    state = applyVetoAction(state, { actorSteamId: p1, mapSlug: "wfdm6" });

    expect(isVetoComplete(state)).toBe(true);
    expect(getCurrentVetoTurn(state)).toBeNull();
    expect(state.bannedMaps).toEqual(["wfdm1", "wfdm2", "wfdm3"]);
    expect(state.pickedMaps).toEqual(["wfdm4", "wfdm5", "wfdm6", "wfdm7"]);
    expect(state.remainingMaps).toEqual([]);
    expect(state.steps).toHaveLength(7);
    expect(state.steps[6]).toMatchObject({
      stepIndex: 6,
      action: "decider",
      actor: "auto",
      actorSteamId: null,
      mapSlug: "wfdm7",
    });

    // Actions after completion rejected
    expect(() =>
      applyVetoAction(state, { actorSteamId: p2, mapSlug: "wfdm7" }),
    ).toThrow(/completed/i);
  });

  it("handles pick_first Bo3 and 1-map pool auto-decider edge case", () => {
    const p1 = "76561198400000001";
    const p2 = "76561198400000002";

    let state = initializeVetoState({
      mode: "pick_first",
      poolMaps: ["wfdm1", "wfdm2", "wfdm3", "wfdm4", "wfdm5"],
      maxMaps: 3,
      player1SteamId: p1,
      player2SteamId: p2,
      coinTossWinnerSteamId: p1,
    });

    // P(A=p1), P(B=p2), B(A=p1), B(B=p2) -> Decider
    state = applyVetoAction(state, { actorSteamId: p1, mapSlug: "wfdm3" });
    state = applyVetoAction(state, { actorSteamId: p2, mapSlug: "wfdm1" });
    state = applyVetoAction(state, { actorSteamId: p1, mapSlug: "wfdm5" });
    state = applyVetoAction(state, { actorSteamId: p2, mapSlug: "wfdm2" });

    expect(isVetoComplete(state)).toBe(true);
    expect(state.pickedMaps).toEqual(["wfdm3", "wfdm1", "wfdm4"]);
    expect(state.bannedMaps).toEqual(["wfdm5", "wfdm2"]);

    // 1-map pool auto-completes immediately
    const singleMap = initializeVetoState({
      mode: "ban_first",
      poolMaps: ["wfdm1"],
      maxMaps: 1,
      player1SteamId: p1,
      player2SteamId: p2,
      coinTossRoll: 0,
    });
    expect(isVetoComplete(singleMap)).toBe(true);
    expect(singleMap.pickedMaps).toEqual(["wfdm1"]);
    expect(getCurrentVetoTurn(singleMap)).toBeNull();

    // poolSize < maxMaps throws
    expect(() => buildVetoSequence("ban_first", 3, 5)).toThrow(/must be >= maxMaps/);
  });
});
