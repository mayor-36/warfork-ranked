import { describe, expect, it } from "vitest";
import type { MatchLog } from "@warfork-ranked/shared";
import {
  isDemoFileStable,
  matchDemoFile,
  normalizeNameForDemoMatch,
  parseDemoFilename,
  type DemoFileCandidate,
} from "../src/sftp/demoMatcher.js";

function createSampleMatch(overrides: Partial<MatchLog> = {}): MatchLog {
  return {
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
    ...overrides,
  };
}

describe("parseDemoFilename", () => {
  it("parses the verified Warfork .wfdz22 filename format", () => {
    const filename =
      "2026-08-27_17-10_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9417.wfdz22";
    const parsed = parseDemoFilename(filename);

    expect(parsed).toEqual({
      filename,
      timestampMs: Date.UTC(2026, 7, 27, 17, 10, 0, 0),
      gametype: "duel",
      map: "wfdm12",
      rest: "ESCAPE_twinks_vs_TETO_Maine_auto9417",
    });
  });

  it("parses .wfdz22 filenames using the duel_ranked gametype token", () => {
    const filename =
      "2026-12-12_16-37_duel_ranked_wfdm1_36vsBOT_Maggie_auto2120.wfdz22";
    const parsed = parseDemoFilename(filename);

    expect(parsed).toEqual({
      filename,
      timestampMs: Date.UTC(2026, 11, 12, 16, 37, 0, 0),
      gametype: "duel_ranked",
      map: "wfdm1",
      rest: "36vsBOT_Maggie_auto2120",
    });
  });

  it("returns null for invalid extensions or malformed timestamps", () => {
    expect(parseDemoFilename("random_file.txt")).toBeNull();
    expect(
      parseDemoFilename("2026-02-31_17-10_duel_wfdm12_a_vs_b.wfdz22"),
    ).toBeNull();
    expect(
      parseDemoFilename("2026-08-27_25-10_duel_wfdm12_a_vs_b.wfdz22"),
    ).toBeNull();
  });
});

describe("normalizeNameForDemoMatch", () => {
  it("strips Warfork color codes and normalizes symbols and spaces", () => {
    expect(normalizeNameForDemoMatch("^1ESCAPE^7 twinks")).toBe(
      "escape_twinks",
    );
    expect(normalizeNameForDemoMatch("^5Kaze^7 [wf]")).toBe("kaze_wf");
    expect(normalizeNameForDemoMatch("^3ESC^7 twinks^1!")).toBe("esc_twinks");
  });
});

describe("matchDemoFile", () => {
  const exactDemo: DemoFileCandidate = {
    filename:
      "2026-08-27_17-10_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9417.wfdz22",
    sizeBytes: 184320,
    mtimeMs: Date.UTC(2026, 7, 27, 17, 20, 5),
  };

  it("returns direct match when match.demoFilename exists in candidate list", () => {
    const match = createSampleMatch({
      demoFilename: exactDemo.filename,
    });
    const candidates: DemoFileCandidate[] = [
      {
        filename:
          "2026-08-27_17-11_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9999.wfdz22",
        sizeBytes: 99999,
      },
      exactDemo,
    ];

    const matched = matchDemoFile(match, candidates);
    expect(matched).toEqual(exactDemo);
  });

  it("matches by fallback timestamp and color-stripped player names when demoFilename is null", () => {
    const match = createSampleMatch({
      demoFilename: null,
      map: "WFDM12",
    });
    const candidates: DemoFileCandidate[] = [
      {
        filename:
          "2026-08-27_17-12_DUEL_wfdm12_TETO_Maine_vs_ESCAPE_twinks_auto9418.wfdz22",
        sizeBytes: 150000,
      },
    ];

    const matched = matchDemoFile(match, candidates);
    expect(matched).toEqual(candidates[0]);
  });

  it("matches duel_ranked demo filenames against duel match logs regardless of gametypeVariant or casing", () => {
    const duelRankedDemo: DemoFileCandidate = {
      filename:
        "2026-12-12_16-37_duel_ranked_wfdm1_36vsBOT_Maggie_auto2120.wfdz22",
      sizeBytes: 98304,
    };
    const uppercaseDuelRankedDemo: DemoFileCandidate = {
      filename:
        "2026-12-12_16-37_DUEL_RANKED_wfdm1_36vsBOT_Maggie_auto2121.wfdz22",
      sizeBytes: 98304,
    };

    const baseMatch = createSampleMatch({
      demoFilename: null,
      gametype: "duel",
      gametypeVariant: "duel",
      map: "wfdm1",
      startedAt: "2026-12-12T16:37:15Z",
      endedAt: "2026-12-12T16:40:15Z",
      teams: [
        {
          teamIndex: 0,
          score: 5,
          players: [
            {
              ...createSampleMatch().teams[0]!.players[0]!,
              rawName: "^736",
            },
          ],
        },
        {
          teamIndex: 1,
          score: 1,
          players: [
            {
              ...createSampleMatch().teams[1]!.players[0]!,
              steamId: null,
              isBot: true,
              rawName: "BOT Maggie",
            },
          ],
        },
      ],
    });

    expect(matchDemoFile(baseMatch, [duelRankedDemo])).toEqual(duelRankedDemo);
    expect(
      matchDemoFile(
        { ...baseMatch, gametypeVariant: "duel_ranked" },
        [duelRankedDemo],
      ),
    ).toEqual(duelRankedDemo);
    expect(matchDemoFile(baseMatch, [uppercaseDuelRankedDemo])).toEqual(
      uppercaseDuelRankedDemo,
    );
  });

  it("selects the closest timestamp when multiple candidates match within +/- 5 minutes", () => {
    const match = createSampleMatch({ demoFilename: null });
    const farther: DemoFileCandidate = {
      filename:
        "2026-08-27_17-14_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9420.wfdz22",
      sizeBytes: 1000,
    };
    const closer: DemoFileCandidate = {
      filename:
        "2026-08-27_17-09_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9416.wfdz22",
      sizeBytes: 2000,
    };

    const matched = matchDemoFile(match, [farther, closer]);
    expect(matched).toEqual(closer);
  });

  it("accepts exact +/- 5 minute boundary and rejects outside +/- 5 minutes", () => {
    const match = createSampleMatch({
      demoFilename: null,
      startedAt: "2026-08-27T17:10:00Z",
    });

    const atPlus5Min: DemoFileCandidate = {
      filename:
        "2026-08-27_17-15_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto1.wfdz22",
    };
    const atMinus5Min: DemoFileCandidate = {
      filename:
        "2026-08-27_17-05_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto2.wfdz22",
    };
    const atPlus6Min: DemoFileCandidate = {
      filename:
        "2026-08-27_17-16_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto3.wfdz22",
    };
    const atMinus6Min: DemoFileCandidate = {
      filename:
        "2026-08-27_17-04_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto4.wfdz22",
    };

    expect(matchDemoFile(match, [atPlus5Min])).toEqual(atPlus5Min);
    expect(matchDemoFile(match, [atMinus5Min])).toEqual(atMinus5Min);
    expect(matchDemoFile(match, [atPlus6Min])).toBeNull();
    expect(matchDemoFile(match, [atMinus6Min])).toBeNull();
  });

  it("rejects wrong map and map prefix collisions", () => {
    const matchWfdm1 = createSampleMatch({ demoFilename: null, map: "wfdm1" });
    const matchWfdm12 = createSampleMatch({
      demoFilename: null,
      map: "wfdm12",
    });

    const wfdm12Demo: DemoFileCandidate = {
      filename:
        "2026-08-27_17-10_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9417.wfdz22",
    };
    const wfdm5Demo: DemoFileCandidate = {
      filename:
        "2026-08-27_17-10_duel_wfdm5_ESCAPE_twinks_vs_TETO_Maine_auto9417.wfdz22",
    };

    expect(matchDemoFile(matchWfdm1, [wfdm12Demo])).toBeNull();
    expect(matchDemoFile(matchWfdm12, [wfdm5Demo])).toBeNull();
  });

  it("rejects wrong gametype", () => {
    const match = createSampleMatch({ demoFilename: null });
    const caDemo: DemoFileCandidate = {
      filename:
        "2026-08-27_17-10_ca_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9417.wfdz22",
    };
    const tdmDemo: DemoFileCandidate = {
      filename:
        "2026-08-27_17-10_tdm_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9417.wfdz22",
    };

    expect(matchDemoFile(match, [caDemo, tdmDemo])).toBeNull();
  });

  it("returns null cleanly when player names do not match confidently", () => {
    const match = createSampleMatch({ demoFilename: null });
    const wrongOpponent: DemoFileCandidate = {
      filename:
        "2026-08-27_17-10_duel_wfdm12_ESCAPE_twinks_vs_SomeoneElse_auto9417.wfdz22",
    };

    expect(matchDemoFile(match, [wrongOpponent])).toBeNull();
    expect(matchDemoFile(match, [])).toBeNull();
  });

  it("pairs non-ASCII / symbol-only player names structurally around _vs_ without cross-match mis-pairing", () => {
    const base = createSampleMatch({ demoFilename: null });

    // Both players non-ASCII
    const bothCyrillic = createSampleMatch({
      demoFilename: null,
      teams: [
        {
          teamIndex: 0,
          score: 10,
          players: [{ ...base.teams[0]!.players[0]!, rawName: "Иван" }],
        },
        {
          teamIndex: 1,
          score: 8,
          players: [{ ...base.teams[1]!.players[0]!, rawName: "Петр" }],
        },
      ],
    });
    const emptyVsDemo: DemoFileCandidate = {
      filename: "2026-08-27_17-10_duel_wfdm12__vs__auto9417.wfdz22",
    };
    const otherAsciiDemo: DemoFileCandidate = {
      filename: "2026-08-27_17-10_duel_wfdm12_vortex_vs_kaze_auto9418.wfdz22",
    };
    expect(matchDemoFile(bothCyrillic, [otherAsciiDemo, emptyVsDemo])).toEqual(
      emptyVsDemo,
    );
    expect(matchDemoFile(bothCyrillic, [otherAsciiDemo])).toBeNull();

    // One ASCII player + one non-ASCII player must NOT mis-pair against vortex_vs_kaze
    const mixedNames = createSampleMatch({
      demoFilename: null,
      teams: [
        {
          teamIndex: 0,
          score: 10,
          players: [{ ...base.teams[0]!.players[0]!, rawName: "vortex" }],
        },
        {
          teamIndex: 1,
          score: 8,
          players: [{ ...base.teams[1]!.players[0]!, rawName: "Иван" }],
        },
      ],
    });
    const mixedDemo: DemoFileCandidate = {
      filename: "2026-08-27_17-10_duel_wfdm12_vortex_vs__auto9419.wfdz22",
    };
    expect(matchDemoFile(mixedNames, [otherAsciiDemo])).toBeNull();
    expect(matchDemoFile(mixedNames, [otherAsciiDemo, mixedDemo])).toEqual(
      mixedDemo,
    );
  });
});

describe("isDemoFileStable", () => {
  it("enforces the default 15,000ms stability threshold", () => {
    const nowMs = 1_700_000_020_000;

    expect(isDemoFileStable(nowMs - 14_999, nowMs)).toBe(false);
    expect(isDemoFileStable(nowMs - 15_000, nowMs)).toBe(true);
    expect(isDemoFileStable(nowMs - 30_000, nowMs)).toBe(true);
    expect(isDemoFileStable(nowMs + 1_000, nowMs)).toBe(false);
  });

  it("respects custom minAgeMs and rejects non-finite inputs", () => {
    const nowMs = 1_700_000_020_000;

    expect(isDemoFileStable(nowMs - 4_999, nowMs, 5_000)).toBe(false);
    expect(isDemoFileStable(nowMs - 5_000, nowMs, 5_000)).toBe(true);
    expect(isDemoFileStable(Number.NaN, nowMs)).toBe(false);
    expect(isDemoFileStable(nowMs - 20_000, Number.POSITIVE_INFINITY)).toBe(
      false,
    );
  });
});
