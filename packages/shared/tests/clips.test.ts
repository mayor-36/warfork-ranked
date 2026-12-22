import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import {
  buildClipKey,
  clipExportRequestSchema,
  clipPermissionUpsertSchema,
  clipRenderPresetUpsertSchema,
  clipTimingUpdateSchema,
  computeDemoJumpWindow,
  DEFAULT_CLIP_RENDER_PRESET_CFG,
  DEMO_MOD_NAMES,
  frameClipBookmark,
  getDemoWeaponName,
  isSafeHudAssetFilename,
  mergeOverlappingClips,
  parseDemoEvents,
  parseDemoHeader,
  parseDemoUserinfo,
  reclassifyDemoEventsForPov,
  resolveBookmarkDemoSec,
  validateClipRenderPresetCfg,
  type ParsedDemo,
} from "../src/index.js";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-ranked-clips-test-"));

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeTmp(name: string, buf: Buffer): string {
  const filePath = path.join(tmpDir, name);
  fs.writeFileSync(filePath, buf);
  return filePath;
}

function buildChunk(payload: Buffer, opts: { compress?: boolean } = {}): Buffer {
  const body = opts.compress ? zlib.deflateSync(payload) : payload;
  const header = Buffer.alloc(4);
  const rawLen = opts.compress ? (body.length | 0x80000000) >>> 0 : body.length;
  header.writeUInt32LE(rawLen, 0);
  return Buffer.concat([header, body]);
}

function buildDemoInfoChunk(metaObj: Record<string, string | number>): Buffer {
  const pairs: string[] = [];
  for (const [k, v] of Object.entries(metaObj)) {
    pairs.push(k, String(v));
  }
  const metaBuf = Buffer.from(`${pairs.join("\0")}\0`, "latin1");
  const payload = Buffer.alloc(17 + metaBuf.length);
  payload[0] = 0x0d; // svc_demoinfo
  payload.writeUInt32LE(16 + metaBuf.length, 1);
  payload.writeUInt32LE(0, 5);
  payload.writeUInt32LE(metaBuf.length, 9);
  payload.writeUInt32LE(4096, 13);
  metaBuf.copy(payload, 17);
  return buildChunk(payload);
}

function buildFrameChunk(
  serverTime: number,
  strings: readonly string[],
  opts: { directFrame?: boolean; compress?: boolean } = {},
): Buffer {
  const strBuf = Buffer.from(strings.map((s) => `${s}\0`).join(""), "latin1");
  let prefix: Buffer;
  if (opts.directFrame) {
    prefix = Buffer.alloc(7);
    prefix[0] = 0x0c; // svc_frame
    prefix.writeUInt16LE(0, 1);
    prefix.writeUInt32LE(serverTime, 3);
  } else {
    prefix = Buffer.alloc(16);
    prefix[0] = 0x0a; // svc_clcack
    prefix[9] = 0x0c; // svc_frame
    prefix.writeUInt32LE(serverTime, 12);
  }
  return buildChunk(Buffer.concat([prefix, strBuf]), { compress: opts.compress });
}

const EOF_BUF = Buffer.from([0xff, 0xff, 0xff, 0xff]);

describe("Binary .wfdz22/.wfdz23 demo parser", () => {
  it("maps Warfork MOD weapon names and parses Qfusion userinfo strings", () => {
    expect(DEMO_MOD_NAMES[57]).toBe("Rocket Launcher");
    expect(getDemoWeaponName(49)).toBe("Electrobolt");
    expect(getDemoWeaponName(53)).toBe("Lasergun");
    expect(getDemoWeaponName(999)).toBe("MOD_999");

    expect(
      parseDemoUserinfo("\\name\\^6Wiz^2:\\steam_id\\76561198877165369\\hand\\2"),
    ).toEqual({
      name: "^6Wiz^2:",
      steam_id: "76561198877165369",
      hand: "2",
    });
  });

  it("parses svc_demoinfo headers from both Buffer and file path, including gzipped demos", () => {
    const raw = Buffer.concat([
      buildDemoInfoChunk({
        localtime: 1790725724,
        duration: 609,
        mapname: "wfdm5",
        gametype: "duel",
        levelname: "viciious' lair",
        matchname: "36 ^7vs ^6Wiz^2:",
        matchscore: "27 : 5",
        hostname: "^7Warfork Ranked EU Duel #1",
        multipov: 1,
      }),
      EOF_BUF,
    ]);

    const fromBuf = parseDemoHeader(raw, { warn: () => {} });
    expect(fromBuf).toEqual({
      localtime: 1790725724,
      duration: 609,
      mapname: "wfdm5",
      gametype: "duel",
      levelname: "viciious' lair",
      matchname: "36 vs Wiz:",
      matchscore: "27 : 5",
      hostname: "^7Warfork Ranked EU Duel #1",
      multipov: true,
    });

    const gzBuf = zlib.gzipSync(raw);
    const gzPath = writeTmp("header_gz.wfdz22", gzBuf);
    expect(parseDemoHeader(gzBuf, { warn: () => {} })).toEqual(fromBuf);
    expect(parseDemoHeader(gzPath, { warn: () => {} })).toEqual(fromBuf);

    const warnings: string[] = [];
    expect(
      parseDemoHeader(Buffer.alloc(32, 0x01), {
        warn: (m) => warnings.push(m),
      }),
    ).toBeNull();
    expect(warnings.length).toBe(1);
  });

  it("parses multipov chunks, resolves POV by targetSteamId or clientNum fallback, deduplicates commands, and reclassifies POVs", () => {
    const demoBuf = Buffer.concat([
      buildDemoInfoChunk({
        localtime: 1790000000,
        duration: 120,
        mapname: "wfdm1",
        gametype: "duel",
        multipov: 1,
      }),
      buildFrameChunk(10000, [
        'cs 2912 "\\name\\^1Alice\\steam_id\\76561198000000001\\hand\\0"',
        'cs 2913 "\\name\\^4Bob\\steam_id\\76561198000000002\\hand\\0"',
        'cp "FIGHT!"',
      ]),
      // Zlib compressed kill by Alice on Bob at demoSec = 10 + duplicate at 10.5s
      buildFrameChunk(
        20000,
        ["obry 2 1 57", 'aw "^3Air Rocket!"'],
        { compress: true },
      ),
      buildFrameChunk(20500, ["obry 2 1 57", 'aw "^3Air Rocket!"']),
      // Direct svc_frame at demoSec = 20: Bob kills Alice, Alice suicides self & world
      buildFrameChunk(
        30000,
        ["obry 1 2 49", "obry 1 1 57", "obry 1 0 65"],
        { directFrame: true },
      ),
      // Alice reconnects to slot 2 (entNum 3) at demoSec = 30 and kills Bob
      buildFrameChunk(40000, [
        'cs 2912 "\\name\\Spec\\steam_id\\76561198000000099"',
        'cs 2914 "\\name\\^1Alice\\steam_id\\76561198000000001"',
        "obry 2 3 53",
        'pr "^3Final score: ^7Alice vs Bob - 2 : 1\n"',
      ]),
      EOF_BUF,
    ]);

    const parsedAlice = parseDemoEvents(demoBuf, {
      steamId: "76561198000000099",
      targetSteamId: "76561198000000001",
    });
    expect(parsedAlice.userEntNum).toBe(3);
    expect(parsedAlice.fightStartSec).toBe(0);
    expect(parsedAlice.matchEndSec).toBe(30);
    expect(parsedAlice.lastDemoSec).toBe(30);

    const aliceKills = parsedAlice.events.filter((e) => e.type === "user_kill");
    expect(aliceKills).toHaveLength(2);
    expect(aliceKills[0]).toMatchObject({
      demoSec: 10,
      weapon: "Rocket Launcher",
      victim: "Bob",
    });
    expect(aliceKills[1]).toMatchObject({
      demoSec: 30,
      weapon: "Lasergun",
      victim: "Bob",
    });

    expect(parsedAlice.events.filter((e) => e.type === "user_death")).toHaveLength(1);
    expect(parsedAlice.events.filter((e) => e.type === "user_suicide")).toHaveLength(2);
    expect(parsedAlice.events.filter((e) => e.type === "award")).toHaveLength(1);

    // Reclassify same parsed demo for Bob via targetClientNum fallback (slot 1 -> entNum 2)
    const parsedBob = reclassifyDemoEventsForPov(parsedAlice, {
      targetClientNum: 1,
    });
    expect(parsedBob.userEntNum).toBe(2);
    const bobKills = parsedBob.events.filter((e) => e.type === "user_kill");
    expect(bobKills).toHaveLength(1);
    expect(bobKills[0]).toMatchObject({
      demoSec: 20,
      weapon: "Electrobolt",
      victim: "Alice",
    });

    // Also verify file-path mode works identically
    const demoPath = writeTmp("multipov.wfdz22", demoBuf);
    const parsedFromFile = parseDemoEvents(demoPath, {
      targetSteamId: "76561198000000002",
    });
    expect(parsedFromFile.userEntNum).toBe(2);
    expect(parsedFromFile.events.filter((e) => e.type === "user_kill")).toHaveLength(1);
  });
});

function makeParsedDemo(
  events: ParsedDemo["events"],
  opts: { duration?: number; fightStartSec?: number | null } = {},
): ParsedDemo {
  return {
    header: {
      localtime: 1790000000,
      duration: opts.duration ?? 600,
      mapname: "wfdm12",
      gametype: "duel",
      levelname: "courtyard",
      matchname: "Alice vs Bob",
      matchscore: "14 : 9",
      hostname: "EU Duel #1",
      multipov: true,
    },
    players: {},
    userEntNum: 1,
    fightStartSec: opts.fightStartSec === undefined ? 5 : opts.fightStartSec,
    matchEndSec: opts.duration ?? 600,
    lastDemoSec: opts.duration ?? 600,
    events,
  };
}

describe("Multi-press clip framer & overlap merger", () => {
  it("frames killCount=1 strictly to the anchor kill with NO auto-chaining", () => {
    const parsed = makeParsedDemo([
      {
        type: "user_kill",
        demoSec: 97,
        mod: 57,
        weapon: "Rocket Launcher",
        victim: "Bob",
        attacker: "Alice",
        victimEnt: 2,
        attackerEnt: 1,
      },
      {
        type: "user_kill",
        demoSec: 100,
        mod: 49,
        weapon: "Electrobolt",
        victim: "Bob",
        attacker: "Alice",
        victimEnt: 2,
        attackerEnt: 1,
      },
    ]);

    // Marker at 105s, killCount=1 -> only the 100s kill is included (not the 97s kill!)
    const clip = frameClipBookmark({
      matchId: 42,
      creatorSteamId: "76561198000000001",
      povSteamId: "76561198000000001",
      markerSec: 105,
      killCount: 1,
      parsedDemo: parsed,
    });

    expect(clip.source).toBe("demo_kills");
    expect(clip.capturedKills).toHaveLength(1);
    expect(clip.capturedKills[0]?.demoSec).toBe(100);
    expect(clip.primaryWeapon).toBe("Electrobolt");
    expect(clip.startSec).toBe(95); // 100 - 5s pre-roll
    expect(clip.endSec).toBe(103); // min(100 + 3, max(105, 100)) = 103
    expect(clip.clipKey).toBe(buildClipKey(42, "76561198000000001", 105));
    expect(computeDemoJumpWindow(clip.startSec)).toEqual({
      jumpSec: 93,
      actualLeadInSec: 2,
    });
    expect(computeDemoJumpWindow(1.2)).toEqual({
      jumpSec: 0,
      actualLeadInSec: 1.2,
    });
  });

  it("frames killCount=3 across intervening deaths/suicides (NO death-barrier cutoff) while keeping deaths in nearbyEvents", () => {
    const parsed = makeParsedDemo([
      {
        type: "user_kill",
        demoSec: 80,
        mod: 57,
        weapon: "Rocket Launcher",
        victim: "Bob",
        attacker: "Alice",
        victimEnt: 2,
        attackerEnt: 1,
      },
      {
        type: "user_death",
        demoSec: 88,
        mod: 53,
        weapon: "Lasergun",
        victim: "Alice",
        attacker: "Bob",
        victimEnt: 1,
        attackerEnt: 2,
      },
      {
        type: "user_kill",
        demoSec: 95,
        mod: 53,
        weapon: "Lasergun",
        victim: "Bob",
        attacker: "Alice",
        victimEnt: 2,
        attackerEnt: 1,
      },
      {
        type: "user_suicide",
        demoSec: 102,
        mod: 65,
        weapon: "Falling",
        victim: "Alice",
        attacker: "World",
        victimEnt: 1,
        attackerEnt: 0,
      },
      {
        type: "user_kill",
        demoSec: 110,
        mod: 49,
        weapon: "Electrobolt",
        victim: "Bob",
        attacker: "Alice",
        victimEnt: 2,
        attackerEnt: 1,
      },
      {
        type: "award",
        demoSec: 110.1,
        text: "Impressive!",
      },
    ]);

    const clip = frameClipBookmark({
      matchId: 7,
      creatorSteamId: "76561198000000001",
      povSteamId: "76561198000000001",
      markerSec: 111.5,
      killCount: 3,
      parsedDemo: parsed,
    });

    expect(clip.capturedKills.map((k) => k.demoSec)).toEqual([80, 95, 110]);
    expect(clip.startSec).toBe(75); // 80 - 5
    expect(clip.endSec).toBe(111.5); // min(110 + 3, max(111.5, 110)) = 111.5
    expect(clip.nearbyEvents.some((e) => e.type === "user_death")).toBe(true);
    expect(clip.nearbyEvents.some((e) => e.type === "user_suicide")).toBe(true);
    expect(clip.nearbyEvents.some((e) => e.type === "award")).toBe(true);
  });

  it("enforces 60s max duration clamp and drops kills prior to clamped startSec", () => {
    const parsed = makeParsedDemo([
      {
        type: "user_kill",
        demoSec: 30,
        mod: 57,
        weapon: "Rocket Launcher",
        victim: "Bob",
        attacker: "Alice",
        victimEnt: 2,
        attackerEnt: 1,
      },
      {
        type: "user_kill",
        demoSec: 95,
        mod: 53,
        weapon: "Lasergun",
        victim: "Bob",
        attacker: "Alice",
        victimEnt: 2,
        attackerEnt: 1,
      },
      {
        type: "user_kill",
        demoSec: 115,
        mod: 49,
        weapon: "Electrobolt",
        victim: "Bob",
        attacker: "Alice",
        victimEnt: 2,
        attackerEnt: 1,
      },
    ]);

    const clip = frameClipBookmark({
      matchId: 7,
      creatorSteamId: "76561198000000001",
      povSteamId: "76561198000000001",
      markerSec: 120,
      killCount: 3,
      parsedDemo: parsed,
    });

    expect(clip.endSec).toBe(118); // min(115 + 3, 120)
    expect(clip.startSec).toBe(58); // 118 - 60
    expect(clip.endSec - clip.startSec).toBe(60);
    // The 30s kill is before 58s and must be dropped
    expect(clip.capturedKills.map((k) => k.demoSec)).toEqual([95, 115]);
  });

  it("uses extended 90s lookback and timestamp fallback when no recent kill exists, and respects fightStartSec", () => {
    const parsed = makeParsedDemo(
      [
        {
          type: "user_kill",
          demoSec: 50,
          mod: 49,
          weapon: "Electrobolt",
          victim: "Bob",
          attacker: "Alice",
          victimEnt: 2,
          attackerEnt: 1,
        },
      ],
      { fightStartSec: 5, duration: 300 },
    );

    // 70s after kill -> extended lookback
    const extended = frameClipBookmark({
      matchId: 9,
      creatorSteamId: "76561198000000001",
      povSteamId: "76561198000000001",
      markerSec: 120,
      killCount: 1,
      parsedDemo: parsed,
    });
    expect(extended.source).toBe("demo_kills_extended");
    expect(extended.startSec).toBe(45);
    expect(extended.endSec).toBe(53);

    // 150s after kill -> timestamp_fallback (20s pre-roll)
    const fallback = frameClipBookmark({
      matchId: 9,
      creatorSteamId: "76561198000000001",
      povSteamId: "76561198000000001",
      markerSec: 200,
      killCount: 1,
      parsedDemo: parsed,
    });
    expect(fallback.source).toBe("timestamp_fallback");
    expect(fallback.startSec).toBe(180);
    expect(fallback.endSec).toBe(200);
    expect(fallback.capturedKills).toEqual([]);
    expect(fallback.primaryWeapon).toBeNull();

    // Countdown alignment helper
    expect(resolveBookmarkDemoSec(100, 4.85, 609)).toBe(104.85);
    expect(resolveBookmarkDemoSec(620, 4.85, 609)).toBe(609);
  });

  it("merges same-POV clips within 5s (clamped <= 60s) and NEVER merges different POVs", () => {
    const parsed = makeParsedDemo([
      {
        type: "user_kill",
        demoSec: 100,
        mod: 57,
        weapon: "Rocket Launcher",
        victim: "Bob",
        attacker: "Alice",
        victimEnt: 2,
        attackerEnt: 1,
      },
      {
        type: "user_kill",
        demoSec: 112,
        mod: 49,
        weapon: "Electrobolt",
        victim: "Bob",
        attacker: "Alice",
        victimEnt: 2,
        attackerEnt: 1,
      },
    ]);

    const c1 = frameClipBookmark({
      matchId: 10,
      creatorSteamId: "76561198000000001",
      povSteamId: "76561198000000001",
      markerSec: 104, // [95, 103]
      killCount: 1,
      parsedDemo: parsed,
    });
    const c2 = frameClipBookmark({
      matchId: 10,
      creatorSteamId: "76561198000000099", // spectator clipped same POV!
      povSteamId: "76561198000000001",
      markerSec: 116, // [107, 115] -> gap = 4s <= 5s -> merges!
      killCount: 1,
      parsedDemo: parsed,
    });
    const otherPov = frameClipBookmark({
      matchId: 10,
      creatorSteamId: "76561198000000002",
      povSteamId: "76561198000000002",
      markerSec: 105, // overlaps in time, different POV -> must NOT merge
      killCount: 1,
      parsedDemo: parsed,
    });

    const merged = mergeOverlappingClips([c2, otherPov, c1]);
    expect(merged).toHaveLength(2);

    const aliceMerged = merged.find(
      (c) => c.povSteamId === "76561198000000001",
    );
    const bobMerged = merged.find(
      (c) => c.povSteamId === "76561198000000002",
    );
    expect(aliceMerged).toBeDefined();
    expect(bobMerged).toBeDefined();
    expect(aliceMerged!.startSec).toBe(95);
    expect(aliceMerged!.endSec).toBe(115);
    expect(aliceMerged!.markers).toHaveLength(2);
    expect(aliceMerged!.capturedKills).toHaveLength(2);
  });
});

describe("Clip render preset .cfg allowlist validator & clip schemas", () => {
  it("accepts the default preset and valid visual/audio cvars", () => {
    const res = validateClipRenderPresetCfg(DEFAULT_CLIP_RENDER_PRESET_CFG);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.entries.length).toBeGreaterThan(10);
      expect(res.normalizedCfg).toContain('set s_volume "1"');
    }

    const custom = validateClipRenderPresetCfg(`
      // Custom bright preset
      fov 110
      seta cg_clientHUD "default" // trailing comment
      set r_picmip 0
      gl_ext_texture_filter_anisotropic 16
      hud_scale 1
    `);
    expect(custom.ok).toBe(true);
  });

  it("rejects command injection, forbidden commands, disallowed cvars, and control chars", () => {
    const badConfigs = [
      'set fov "105"; quit',
      'exec autoexec.cfg',
      'vstr evil_script',
      'bind f8 "quit"',
      'connect 1.2.3.4',
      'rcon status',
      'set sv_cheats "1"',
      'set fs_game "evil"',
      'set vid_width "3840"',
      'set cg_gun "1" `whoami`',
      'set cg_gun "1" $(id)',
      'set cg_gun "1"\u0000',
      '// comments only\n\n',
    ];

    for (const cfg of badConfigs) {
      const res = validateClipRenderPresetCfg(cfg);
      expect(res.ok, `Expected rejection for: ${cfg}`).toBe(false);
    }
  });

  it("validates clip permission, timing, export, preset, and HUD asset filename schemas", () => {
    expect(
      clipPermissionUpsertSchema.parse({
        steamId: "76561198000000001",
        canIngameClip: true,
        allowedExportTiers: ["1080p60", "1080p60", "2160p60"],
        canExportAnyClip: false,
        dailyExportLimit: 15,
      }).allowedExportTiers,
    ).toEqual(["1080p60", "2160p60"]);

    expect(
      clipTimingUpdateSchema.safeParse({ startSec: 10, endSec: 70 }).success,
    ).toBe(true);
    expect(
      clipTimingUpdateSchema.safeParse({ startSec: 10, endSec: 70.5 }).success,
    ).toBe(false);
    expect(
      clipTimingUpdateSchema.safeParse({ startSec: 10, endSec: 10.5 }).success,
    ).toBe(false);

    expect(
      clipExportRequestSchema.safeParse({ tier: "1440p60" }).success,
    ).toBe(true);
    expect(
      clipExportRequestSchema.safeParse({ tier: "720p60" }).success,
    ).toBe(false);

    expect(
      clipRenderPresetUpsertSchema.safeParse({
        slug: "clean-duel",
        name: "Clean Duel",
        cfgContent: DEFAULT_CLIP_RENDER_PRESET_CFG,
      }).success,
    ).toBe(true);
    expect(
      clipRenderPresetUpsertSchema.safeParse({
        slug: "bad-preset",
        name: "Bad",
        cfgContent: "exec evil.cfg",
      }).success,
    ).toBe(false);

    expect(isSafeHudAssetFilename("pro_hud_v2.pk3")).toBe(true);
    expect(isSafeHudAssetFilename("minimal.hud")).toBe(true);
    expect(isSafeHudAssetFilename("../evil.pk3")).toBe(false);
    expect(isSafeHudAssetFilename(".hidden.hud")).toBe(false);
    expect(isSafeHudAssetFilename("-leading-dash.pk3")).toBe(false);
    expect(isSafeHudAssetFilename("trailing_newline.pk3\n")).toBe(false);
    expect(isSafeHudAssetFilename("shell.sh")).toBe(false);
  });

  it("blocks bare CR injection, denylisted cvars, and normalizes preset cfgContent in schema", () => {
    expect(validateClipRenderPresetCfg('set fov "105\rquit"').ok).toBe(false);
    expect(validateClipRenderPresetCfg('set gl_driver "evil.so"').ok).toBe(false);
    expect(validateClipRenderPresetCfg('set r_multithreading "1"').ok).toBe(false);
    expect(validateClipRenderPresetCfg('set cg_autoaction_demo "1"').ok).toBe(false);
    expect(validateClipRenderPresetCfg('set cg_clientHUD "../evil"').ok).toBe(false);
    expect(validateClipRenderPresetCfg('set s_volume "99"').ok).toBe(false);

    const parsed = clipRenderPresetUpsertSchema.parse({
      slug: "clean-duel",
      name: "Clean Duel",
      cfgContent: "// comment ; quit\nseta fov 105\n",
    });
    expect(parsed.cfgContent).toBe('set fov "105"');
  });

  it("handles duration=0 fallback, warmup kill exclusion, NaN killCount, and extended nearbyEvents", () => {
    const parsed: ParsedDemo = {
      header: {
        localtime: 1,
        duration: 0,
        mapname: "wfdm2",
        gametype: "duel_ranked",
        levelname: "wfdm2",
        matchname: "",
        matchscore: "",
        hostname: "",
        multipov: true,
      },
      players: {},
      userEntNum: 1,
      fightStartSec: 20,
      matchEndSec: null,
      lastDemoSec: 180,
      events: [
        // Warmup kill before fightStartSec=20 must be excluded
        {
          type: "user_kill",
          demoSec: 10,
          mod: 49,
          weapon: "Electrobolt",
          victim: "Bob",
          attacker: "Alice",
          victimEnt: 2,
          attackerEnt: 1,
        },
        {
          type: "user_kill",
          demoSec: 50,
          mod: 49,
          weapon: "Electrobolt",
          victim: "Bob",
          attacker: "Alice",
          victimEnt: 2,
          attackerEnt: 1,
        },
        {
          type: "award",
          demoSec: 140,
          text: "Impressive!",
        },
      ],
    };

    // Marker at 25s should NOT pick warmup kill at 10s
    const warmupMarker = frameClipBookmark({
      matchId: 9,
      creatorSteamId: "76561198000000001",
      povSteamId: "76561198000000001",
      markerSec: 25,
      killCount: Number.NaN,
      parsedDemo: parsed,
    });
    expect(warmupMarker.source).toBe("timestamp_fallback");
    expect(warmupMarker.killCount).toBe(1);
    expect(warmupMarker.endSec - warmupMarker.startSec).toBeGreaterThanOrEqual(1);

    // Extended lookback at 120s anchors on 50s kill and still captures 140s award (within marker+60)
    const ext = frameClipBookmark({
      matchId: 9,
      creatorSteamId: "76561198000000001",
      povSteamId: "76561198000000001",
      markerSec: 120,
      killCount: 1,
      parsedDemo: parsed,
    });
    expect(ext.source).toBe("demo_kills_extended");
    expect(ext.nearbyEvents.some((e) => e.type === "award" && e.demoSec === 140)).toBe(true);
  });

  it("reclassifies events across mid-match slot reconnection using attackerSteamId/victimSteamId", () => {
    const parsed: ParsedDemo = {
      header: null,
      players: {
        3: { slot: 2, entNum: 3, rawName: "Alice", cleanName: "Alice", steamId: "76561198000000001" },
        2: { slot: 1, entNum: 2, rawName: "Bob", cleanName: "Bob", steamId: "76561198000000002" },
      },
      userEntNum: null,
      fightStartSec: 5,
      matchEndSec: null,
      lastDemoSec: 60,
      events: [
        // Pre-reconnect kill when Alice was entNum 1
        {
          type: "other_kill",
          demoSec: 15,
          mod: 49,
          weapon: "Electrobolt",
          victim: "Bob",
          attacker: "Alice",
          victimEnt: 2,
          attackerEnt: 1,
          victimSteamId: "76561198000000002",
          attackerSteamId: "76561198000000001",
        },
        // Post-reconnect kill when Alice is entNum 3
        {
          type: "other_kill",
          demoSec: 45,
          mod: 49,
          weapon: "Electrobolt",
          victim: "Bob",
          attacker: "Alice",
          victimEnt: 2,
          attackerEnt: 3,
          victimSteamId: "76561198000000002",
          attackerSteamId: "76561198000000001",
        },
      ],
    };

    const re = reclassifyDemoEventsForPov(parsed, {
      targetSteamId: "76561198000000001",
    });
    expect(re.events.filter((e) => e.type === "user_kill")).toHaveLength(2);
  });
});
