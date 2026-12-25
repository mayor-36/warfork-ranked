import { describe, expect, it } from "vitest";
import { matchLogSchema, type MatchLogInput } from "../src/index.js";

function createValidDuelPayload(): MatchLogInput {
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
    demoFilename:
      "2026-08-27_17-10_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9417.wfdz22",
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
            weapons: {
              gb: { shots: 12, hits: 4, damage: 120 },
              mg: { shots: 140, hits: 52, damage: 416 },
              rg: { shots: 48, hits: 19, damage: 142 },
              gl: { shots: 22, hits: 5, damage: 310 },
              rl: { shots: 39, hits: 16, damage: 890 },
              pg: { shots: 95, hits: 28, damage: 392 },
              lg: { shots: 210, hits: 81, damage: 486 },
              eb: { shots: 14, hits: 6, damage: 450 },
            },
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
            weapons: {
              rl: { shots: 31, hits: 11, damage: 620 },
              lg: { shots: 180, hits: 60, damage: 360 },
              eb: { shots: 12, hits: 5, damage: 375 },
            },
          },
        ],
      },
    ],
  };
}

describe("matchLogSchema", () => {
  it("accepts a valid schema v1 Duel payload", () => {
    const payload = createValidDuelPayload();
    const result = matchLogSchema.safeParse(payload);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.schemaVersion).toBe(1);
      expect(result.data.teams).toHaveLength(2);
      expect(result.data.teams[0]?.players[0]?.steamId).toBe("76561198000000001");
      expect(result.data.teams[1]?.players[0]?.weapons.eb?.damage).toBe(375);
      expect(result.data.clips).toEqual([]);
    }
  });

  it("accepts a fallback payload with null steamId and null demoFilename", () => {
    const payload = createValidDuelPayload();
    payload.demoFilename = null;
    payload.teams[0]!.players[0]!.steamId = null;

    const result = matchLogSchema.safeParse(payload);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.demoFilename).toBeNull();
      expect(result.data.teams[0]?.players[0]?.steamId).toBeNull();
    }
  });

  it("accepts negative scores/frags from early suicides and clip bookmarks", () => {
    const payload = createValidDuelPayload();
    payload.teams[1]!.score = -1;
    payload.teams[1]!.players[0]!.score = -1;
    payload.teams[1]!.players[0]!.frags = -1;
    payload.clips = [
      {
        timestampSeconds: 142.5,
        steamId: "76561198000000001",
        clientNum: 0,
        label: "Mid-air direct EB",
      },
    ];

    const result = matchLogSchema.safeParse(payload);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.clips[0]?.killCount).toBe(1);
    }
  });

  it("validates Phase 5 clip bookmarks with targetSteamId, targetClientNum, and killCount 1..5", () => {
    const payload = createValidDuelPayload();
    payload.clips = [
      {
        timestampSeconds: 142.5,
        steamId: "76561198000000099",
        clientNum: 2,
        targetSteamId: "76561198000000001",
        targetClientNum: 0,
        killCount: 3,
      },
    ];

    const ok = matchLogSchema.safeParse(payload);
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.clips[0]).toEqual({
        timestampSeconds: 142.5,
        steamId: "76561198000000099",
        clientNum: 2,
        targetSteamId: "76561198000000001",
        targetClientNum: 0,
        killCount: 3,
      });
    }

    const badLow = createValidDuelPayload();
    badLow.clips = [{ timestampSeconds: 10, killCount: 0 }];
    expect(matchLogSchema.safeParse(badLow).success).toBe(false);

    const badHigh = createValidDuelPayload();
    badHigh.clips = [{ timestampSeconds: 10, killCount: 6 }];
    expect(matchLogSchema.safeParse(badHigh).success).toBe(false);
  });

  it("accepts optional player highlights telemetry", () => {
    const payload = createValidDuelPayload();
    payload.teams[0]!.players[0]!.highlights = {
      midairKills: 2,
      gunbladeMeleeKills: 1,
      telefrags: 0,
      maxDeficit: 5,
      buzzerBeater: true,
      firstBlood: true,
      maxKillstreak: 7,
      speedKills: 3,
      maxKillSpeed: 810,
      lowHpKills: 1,
      regulationDamageDiff: 60,
    };

    const result = matchLogSchema.safeParse(payload);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.teams[0]?.players[0]?.highlights?.midairKills).toBe(2);
      expect(result.data.teams[0]?.players[0]?.highlights?.buzzerBeater).toBe(true);
    }
  });

  it("rejects an invalid schemaVersion", () => {
    const payload = {
      ...createValidDuelPayload(),
      schemaVersion: 2,
    };

    const result = matchLogSchema.safeParse(payload);
    expect(result.success).toBe(false);
  });

  it("rejects malformed or out-of-range SteamID64 values while accepting full 32-bit accountId range (7656119..7656120)", () => {
    const validBoundaryIds = [
      "76561197960265729", // min individual SteamID64 (accountId = 1)
      "76561200000000000", // newer accountId >= 2,039,734,272 crossing into 7656120*
      "76561202255233023", // max individual SteamID64 (accountId = 0xFFFFFFFF)
    ];

    for (const goodId of validBoundaryIds) {
      const payload = createValidDuelPayload();
      payload.teams[0]!.players[0]!.steamId = goodId;
      expect(matchLogSchema.safeParse(payload).success).toBe(true);
    }

    const malformedIds = [
      "7656119800000001", // 16 digits
      "765611980000000001", // 18 digits
      "12345678901234567", // wrong SteamID64 individual prefix
      "76561197960265728", // below min individual SteamID64 (accountId = 0)
      "76561190000000000", // invalid low 7656119* ID
      "76561202255233024", // above max individual SteamID64
      "STEAM_0:1:1234567", // legacy SteamID
      "7656119800000000a", // non-digit
      "",
    ];

    for (const badId of malformedIds) {
      const payload = createValidDuelPayload();
      payload.teams[0]!.players[0]!.steamId = badId;
      const result = matchLogSchema.safeParse(payload);
      expect(result.success).toBe(false);
    }
  });

  it("rejects payloads missing required fields", () => {
    const missingUuid: Record<string, unknown> = { ...createValidDuelPayload() };
    delete missingUuid["matchUuid"];
    expect(matchLogSchema.safeParse(missingUuid).success).toBe(false);

    const missingTeams: Record<string, unknown> = { ...createValidDuelPayload() };
    delete missingTeams["teams"];
    expect(matchLogSchema.safeParse(missingTeams).success).toBe(false);

    const emptyTeams = { ...createValidDuelPayload(), teams: [] };
    expect(matchLogSchema.safeParse(emptyTeams).success).toBe(false);
  });

  it("rejects unexpected extra top-level or weapon keys under strict mode", () => {
    const extraField = {
      ...createValidDuelPayload(),
      unexpectedField: true,
    };
    expect(matchLogSchema.safeParse(extraField).success).toBe(false);

    const payload = createValidDuelPayload();
    const weaponsWithUnknown = {
      ...payload.teams[0]!.players[0]!.weapons,
      bfg: { shots: 1, hits: 1, damage: 1000 },
    };
    const withUnknownWeapon = {
      ...payload,
      teams: [
        {
          ...payload.teams[0]!,
          players: [
            {
              ...payload.teams[0]!.players[0]!,
              weapons: weaponsWithUnknown,
            },
          ],
        },
        payload.teams[1]!,
      ],
    };
    expect(matchLogSchema.safeParse(withUnknownWeapon).success).toBe(false);
  });

  it("parses and validates raw JSON matching ranked_logger.as serialization with escaped names, color codes, overtime, and null steamId", () => {
    // Mirrors the exact compact JSON format produced by
    // gametypes/warfork_ranked/progs/gametypes/ranked/ranked_logger.as
    const rawFromAngelScript =
      '{"schemaVersion":1' +
      ',"matchUuid":"1787850600_duel_wfdm12_a4f9c2"' +
      ',"serverSlug":"eu-duel-1"' +
      ',"gametype":"duel"' +
      ',"gametypeVariant":"duel_ranked"' +
      ',"map":"wfdm12"' +
      ',"startedAt":"2026-08-27T17:10:00Z"' +
      ',"endedAt":"2026-08-27T17:22:00Z"' +
      ',"durationSeconds":720' +
      ',"timeLimitSeconds":600' +
      ',"overtimeSeconds":120' +
      ',"forfeit":false' +
      ',"forfeitWinnerTeam":null' +
      ',"demoFilename":null' +
      ',"clips":[]' +
      ',"teams":[' +
      '{"teamIndex":0,"score":15,"players":[{' +
      '"steamId":"76561198000000001"' +
      ',"clientNum":0' +
      ',"rawName":"^1ESCAPE^7 \\"twinks\\" \\\\ ^3tab\\tctrl\\u0007"' +
      ',"isBot":false' +
      ',"score":15,"frags":16,"deaths":11,"suicides":1' +
      ',"damageGiven":3120,"damageTaken":2450,"healthTaken":900,"armorTaken":1275' +
      ',"items":{"megaHealth":7,"redArmor":9,"yellowArmor":10,"greenArmor":4,"armorShards":23}' +
      ',"weapons":{' +
      '"gb":{"shots":10,"hits":3,"damage":90}' +
      ',"mg":{"shots":120,"hits":44,"damage":352}' +
      ',"rg":{"shots":36,"hits":15,"damage":120}' +
      ',"gl":{"shots":18,"hits":4,"damage":240}' +
      ',"rl":{"shots":42,"hits":19,"damage":1050}' +
      ',"pg":{"shots":88,"hits":25,"damage":350}' +
      ',"lg":{"shots":220,"hits":88,"damage":528}' +
      ',"eb":{"shots":14,"hits":6,"damage":390}' +
      '}}]}' +
      ',{"teamIndex":1,"score":11,"players":[{' +
      '"steamId":null' +
      ',"clientNum":1' +
      ',"rawName":"^0Dark^9\\\\^2\\"Quote\\"^7"' +
      ',"isBot":false' +
      ',"score":11,"frags":11,"deaths":16,"suicides":0' +
      ',"damageGiven":2450,"damageTaken":3120,"healthTaken":725,"armorTaken":950' +
      ',"items":{"megaHealth":4,"redArmor":5,"yellowArmor":8,"greenArmor":6,"armorShards":14}' +
      ',"weapons":{"rl":{"shots":33,"hits":12,"damage":680},"eb":{"shots":11,"hits":5,"damage":375}}' +
      '}]}' +
      ']}\n';

    const parsed: unknown = JSON.parse(rawFromAngelScript);
    const result = matchLogSchema.safeParse(parsed);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.gametype).toBe("duel");
      expect(result.data.gametypeVariant).toBe("duel_ranked");
      expect(result.data.overtimeSeconds).toBe(120);
      expect(result.data.demoFilename).toBeNull();
      expect(result.data.teams[0]?.players[0]?.rawName).toBe(
        '^1ESCAPE^7 "twinks" \\ ^3tab\tctrl\u0007',
      );
      expect(result.data.teams[1]?.players[0]?.steamId).toBeNull();
      expect(result.data.teams[1]?.players[0]?.rawName).toBe(
        '^0Dark^9\\^2"Quote"^7',
      );
    }
  });

  it("rejects path traversal in demoFilename/matchUuid, oversized rawName, and endedAt < startedAt", () => {
    const traversalDemo = createValidDuelPayload();
    traversalDemo.demoFilename = "../etc/passwd";
    expect(matchLogSchema.safeParse(traversalDemo).success).toBe(false);

    const slashUuid = createValidDuelPayload();
    slashUuid.matchUuid = "../../evil";
    expect(matchLogSchema.safeParse(slashUuid).success).toBe(false);

    const longName = createValidDuelPayload();
    longName.teams[0]!.players[0]!.rawName = "A".repeat(129);
    expect(matchLogSchema.safeParse(longName).success).toBe(false);

    const invertedTimes = createValidDuelPayload();
    invertedTimes.startedAt = "2026-08-27T17:20:00Z";
    invertedTimes.endedAt = "2026-08-27T17:10:00Z";
    expect(matchLogSchema.safeParse(invertedTimes).success).toBe(false);
  });

  it("rejects numeric fields overflowing PostgreSQL int4 bounds (M4)", () => {
    const hugeDamage = createValidDuelPayload();
    hugeDamage.teams[0]!.players[0]!.damageGiven = 2_147_483_648;
    expect(matchLogSchema.safeParse(hugeDamage).success).toBe(false);

    const hugeScore = createValidDuelPayload();
    hugeScore.teams[0]!.score = 2_147_483_648;
    expect(matchLogSchema.safeParse(hugeScore).success).toBe(false);

    const underflowScore = createValidDuelPayload();
    underflowScore.teams[0]!.players[0]!.score = -2_147_483_649;
    expect(matchLogSchema.safeParse(underflowScore).success).toBe(false);

    const hugeWeaponShots = createValidDuelPayload();
    hugeWeaponShots.teams[0]!.players[0]!.weapons.rl = {
      shots: 2_147_483_648,
      hits: 1,
      damage: 100,
    };
    expect(matchLogSchema.safeParse(hugeWeaponShots).success).toBe(false);
  });

  it("rejects duplicate teamIndex values and invalid forfeitWinnerTeam combinations (M7)", () => {
    const duplicateTeamIdx = createValidDuelPayload();
    duplicateTeamIdx.teams[1]!.teamIndex = 0;
    expect(matchLogSchema.safeParse(duplicateTeamIdx).success).toBe(false);

    const bogusForfeitWinner = createValidDuelPayload();
    bogusForfeitWinner.forfeit = true;
    bogusForfeitWinner.forfeitWinnerTeam = 5;
    expect(matchLogSchema.safeParse(bogusForfeitWinner).success).toBe(false);

    const nonForfeitWithWinner = createValidDuelPayload();
    nonForfeitWithWinner.forfeit = false;
    nonForfeitWithWinner.forfeitWinnerTeam = 0;
    expect(matchLogSchema.safeParse(nonForfeitWithWinner).success).toBe(false);

    const validForfeit = createValidDuelPayload();
    validForfeit.forfeit = true;
    validForfeit.forfeitWinnerTeam = 1;
    expect(matchLogSchema.safeParse(validForfeit).success).toBe(true);
  });

  it("cross-checks durationSeconds against endedAt - startedAt while allowing timeout pauses", () => {
    // 10-minute match with 2 minutes of timeout pauses: wall clock 720s, play duration 600s -> valid
    const withTimeouts = createValidDuelPayload();
    withTimeouts.startedAt = "2026-08-27T17:10:00Z";
    withTimeouts.endedAt = "2026-08-27T17:22:00Z";
    withTimeouts.durationSeconds = 600;
    expect(matchLogSchema.safeParse(withTimeouts).success).toBe(true);

    // Slight clock jitter (<= 60s) -> valid
    const smallJitter = createValidDuelPayload();
    smallJitter.startedAt = "2026-08-27T17:10:00Z";
    smallJitter.endedAt = "2026-08-27T17:20:00Z";
    smallJitter.durationSeconds = 650;
    expect(matchLogSchema.safeParse(smallJitter).success).toBe(true);

    // Forged durationSeconds far exceeding wall-clock span -> rejected
    const forgedDuration = createValidDuelPayload();
    forgedDuration.startedAt = "2026-08-27T17:10:00Z";
    forgedDuration.endedAt = "2026-08-27T17:10:30Z";
    forgedDuration.durationSeconds = 600;
    expect(matchLogSchema.safeParse(forgedDuration).success).toBe(false);
  });
});
