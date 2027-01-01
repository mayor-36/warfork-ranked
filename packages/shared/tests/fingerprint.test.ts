import { describe, expect, it } from "vitest";
import {
  clientSettingsSnapshotSchema,
  computeFingerprintHash,
  extractDiscordIdCvar,
  findSuspiciousFingerprintMatches,
  internalClientSettingsBatchSchema,
  normalizeClientCvars,
  normalizeCvarValue,
  scoreClientFingerprintMatch,
} from "../src/index.js";

describe("clientSettingsSnapshotSchema & internalClientSettingsBatchSchema", () => {
  it("validates valid snapshot batches and rejects invalid SteamIDs or oversized batches", () => {
    const valid = internalClientSettingsBatchSchema.parse({
      snapshots: [
        {
          steamId: "76561198000000001",
          playerNameRaw: "^1Player",
          playerNameClean: "Player",
          cvars: {
            sensitivity: "2.4000",
            fov: "110",
            discord_id: "123456789012345678",
          },
          collectedAt: "2027-01-01T19:50:00Z",
        },
      ],
    });
    expect(valid.snapshots).toHaveLength(1);

    expect(() =>
      clientSettingsSnapshotSchema.parse({
        steamId: "not-a-steam-id",
        playerNameRaw: "Player",
        playerNameClean: "Player",
        cvars: {},
        collectedAt: 1798833000,
      }),
    ).toThrow();

    const tooMany = Array.from({ length: 26 }, (_, i) => ({
      steamId: `765611980000000${String(i).padStart(2, "0")}`,
      playerNameRaw: "P",
      playerNameClean: "P",
      cvars: {},
      collectedAt: 1798833000,
    }));
    expect(() =>
      internalClientSettingsBatchSchema.parse({ snapshots: tooMany }),
    ).toThrow();
  });
});

describe("cvar normalization, discord_id extraction & fingerprint hash", () => {
  it("canonicalizes floats, ignores uninformative values, and produces deterministic SHA-256 hashes", () => {
    expect(normalizeCvarValue("sensitivity", "2.4000")).toBe("2.4");
    expect(normalizeCvarValue("m_accel", "-0.0")).toBe("0");
    expect(normalizeCvarValue("fov", "not found")).toBeNull();
    expect(normalizeCvarValue("cg_clientHUD", "  My_HUD  ")).toBe("my_hud");

    expect(extractDiscordIdCvar({ discord_id: "0" })).toBeNull();
    expect(extractDiscordIdCvar({ discord_id: "-1" })).toBeNull();
    expect(extractDiscordIdCvar({ discord_id: "none" })).toBeNull();
    expect(extractDiscordIdCvar({ discord_id: "123456789012345678" })).toBe(
      "123456789012345678",
    );

    const hashA = computeFingerprintHash({
      sensitivity: "2.4000",
      fov: "110",
      m_accelStyle: "2",
      cg_clientHUD: "CustomHud",
      r_fullbright: "not found",
    });
    const hashB = computeFingerprintHash({
      cg_clienthud: "customhud",
      m_accelstyle: "2.0",
      fov: "110.00",
      sensitivity: "2.4",
    });
    expect(hashA).toBe(hashB);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);

    const norm = normalizeClientCvars({
      M_Yaw: "0.0220",
      fov: "not found",
    });
    expect(norm).toEqual({ m_yaw: "0.022" });
  });
});

describe("scoreClientFingerprintMatch & findSuspiciousFingerprintMatches", () => {
  const stockConfig = {
    sensitivity: "3",
    m_accel: "0",
    m_accelStyle: "0",
    m_accelOffset: "0",
    m_yaw: "0.022",
    m_pitch: "0.022",
    fov: "100",
    zoomfov: "30",
    cg_gun: "1",
    r_picmip: "0",
    r_gamma: "1",
    cg_crosshair: "1",
    cg_crosshair_size: "24",
    cg_crosshair_color: "255 255 255",
    cg_clientHUD: "default",
    s_volume: "0.8",
    cg_hitsound: "1",
  };

  const customConfig = {
    sensitivity: "1.875",
    m_accel: "0.08",
    m_accelStyle: "2",
    m_accelOffset: "3.5",
    m_yaw: "0.018",
    m_pitch: "0.022",
    fov: "112",
    zoomfov: "45",
    vid_width: "1920",
    vid_height: "1080",
    r_picmip: "5",
    r_gamma: "1.4",
    cg_crosshair: "7",
    cg_crosshair_size: "18",
    cg_crosshair_color: "0 255 128",
    cg_clientHUD: "pro_hud_v2",
    s_volume: "0.35",
    cg_hitsound: "2",
  };

  it("downweights universal stock defaults so stock configs do not score high", () => {
    const score = scoreClientFingerprintMatch(stockConfig, { ...stockConfig });
    expect(score.similarityPct).toBeLessThan(40);
    expect(score.informativeMatches).toBe(0);
    expect(score.isHighConfidence).toBe(false);
    expect(score.discordMatch).toBe(false);

    const full25Stock = {
      ...stockConfig,
      m_filter: "0",
      r_mode: "-1",
      vid_width: "1920",
      vid_height: "1080",
      r_fullbright: "0",
      cg_showFPS: "0",
      cg_showSpeed: "0",
      s_musicvolume: "0.5",
    };
    const fullStockScore = scoreClientFingerprintMatch(full25Stock, {
      ...full25Stock,
    });
    expect(fullStockScore.similarityPct).toBeLessThan(40);
    expect(fullStockScore.isHighConfidence).toBe(false);
  });

  it("catches partial-custom smurfs (10 custom + 15 stock defaults) with high confidence", () => {
    const partialCustom = {
      // 10 customized non-default settings
      sensitivity: "2.15",
      m_accel: "0.05",
      m_accelOffset: "2.0",
      fov: "110",
      zoomfov: "40",
      cg_crosshair: "5",
      cg_crosshair_size: "16",
      cg_crosshair_color: "0 255 0",
      cg_clientHUD: "clean_hud",
      s_volume: "0.25",
      // 15 stock default settings
      m_accelStyle: "0",
      m_yaw: "0.022",
      m_pitch: "0.022",
      m_filter: "0",
      cg_gun: "1",
      r_mode: "-1",
      vid_width: "1920",
      vid_height: "1080",
      r_picmip: "0",
      r_gamma: "1",
      r_fullbright: "0",
      cg_showFPS: "0",
      cg_showSpeed: "0",
      s_musicvolume: "0.5",
      cg_hitsound: "1",
    };
    const score = scoreClientFingerprintMatch(partialCustom, {
      ...partialCustom,
    });
    expect(score.similarityPct).toBeGreaterThanOrEqual(75);
    expect(score.informativeMatches).toBeGreaterThanOrEqual(10);
    expect(score.isHighConfidence).toBe(true);

    const matches = findSuspiciousFingerprintMatches([
      {
        steamId: "76561198000000099",
        playerNameRaw: "BannedPartial",
        playerNameClean: "BannedPartial",
        cvars: partialCustom,
        collectedAt: "2027-01-01T10:00:00Z",
        isBanned: true,
      },
      {
        steamId: "76561198000000077",
        playerNameRaw: "SmurfPartial",
        playerNameClean: "SmurfPartial",
        cvars: partialCustom,
        collectedAt: "2027-01-01T12:00:00Z",
      },
    ]);
    expect(matches).toHaveLength(1);
    expect(matches[0]!.isBanEvasion).toBe(true);
    expect(matches[0]!.similarityPct).toBeGreaterThanOrEqual(75);
  });

  it("scores customized alt configs with high confidence and tolerates float formatting", () => {
    const altConfig = {
      ...customConfig,
      sensitivity: "1.87500",
      m_accel: "0.0800",
      r_gamma: "1.40",
      s_volume: "0.40", // slightly changed audio volume
    };
    const score = scoreClientFingerprintMatch(customConfig, altConfig);
    expect(score.similarityPct).toBeGreaterThanOrEqual(85);
    expect(score.informativeMatches).toBeGreaterThanOrEqual(10);
    expect(score.isHighConfidence).toBe(true);
  });

  it("flags exact discord_id matches even when config cvars differ", () => {
    const score = scoreClientFingerprintMatch(
      { ...stockConfig, discord_id: "987654321098765432" },
      { ...customConfig, discord_id: "987654321098765432" },
    );
    expect(score.discordMatch).toBe(true);
    expect(score.discordIdValue).toBe("987654321098765432");
    expect(score.isHighConfidence).toBe(true);
  });

  it("prioritizes ban evasion and exact discord_id matches in findSuspiciousFingerprintMatches", () => {
    const bannedId = "76561198000000099";
    const evaderId = "76561198000000088";
    const smurfA = "76561198000000011";
    const smurfB = "76561198000000012";
    const stockA = "76561198000000021";
    const stockB = "76561198000000022";

    const results = findSuspiciousFingerprintMatches(
      [
        {
          steamId: stockA,
          playerNameRaw: "StockA",
          playerNameClean: "StockA",
          cvars: stockConfig,
          collectedAt: "2027-01-01T10:00:00Z",
        },
        {
          steamId: stockB,
          playerNameRaw: "StockB",
          playerNameClean: "StockB",
          cvars: stockConfig,
          collectedAt: "2027-01-01T10:05:00Z",
        },
        {
          steamId: smurfA,
          playerNameRaw: "SmurfA",
          playerNameClean: "SmurfA",
          cvars: { ...customConfig, discord_id: "555555555555555555" },
          collectedAt: "2027-01-01T10:10:00Z",
        },
        {
          steamId: smurfB,
          playerNameRaw: "SmurfB",
          playerNameClean: "SmurfB",
          cvars: { ...customConfig, discord_id: "555555555555555555" },
          collectedAt: "2027-01-01T10:15:00Z",
        },
        {
          steamId: bannedId,
          playerNameRaw: "BannedAccount",
          playerNameClean: "BannedAccount",
          cvars: { ...customConfig, sensitivity: "2.11" },
          collectedAt: "2027-01-01T09:00:00Z",
        },
        {
          steamId: evaderId,
          playerNameRaw: "EvaderAccount",
          playerNameClean: "EvaderAccount",
          cvars: { ...customConfig, sensitivity: "2.11" },
          collectedAt: "2027-01-01T11:00:00Z",
        },
      ],
      {
        bannedSteamIds: new Set([bannedId]),
      },
    );

    // Stock pair must NOT appear; ban evasion pair must be first!
    expect(
      results.some(
        (r) =>
          (r.steamIdA === stockA && r.steamIdB === stockB) ||
          (r.steamIdA === stockB && r.steamIdB === stockA),
      ),
    ).toBe(false);

    expect(results.length).toBeGreaterThanOrEqual(2);
    expect(results[0]!.isBanEvasion).toBe(true);
    expect(results[0]!.steamIdA).toBe(evaderId);
    expect(results[0]!.steamIdB).toBe(bannedId);
    expect(results[0]!.isBannedA).toBe(false);
    expect(results[0]!.isBannedB).toBe(true);

    const discordPair = results.find(
      (r) =>
        (r.steamIdA === smurfA && r.steamIdB === smurfB) ||
        (r.steamIdA === smurfB && r.steamIdB === smurfA),
    );
    expect(discordPair).toBeDefined();
    expect(discordPair?.discordMatch).toBe(true);
  });
});
