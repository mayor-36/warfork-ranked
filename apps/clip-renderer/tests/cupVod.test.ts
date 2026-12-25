import { describe, expect, it, vi } from "vitest";
import type { ParsedDemo } from "@warfork-ranked/shared";
import {
  clipRenderPresets,
  competitions,
  cupMatches,
  cupMatchGames,
  cupVods,
  matches,
  playerModeration,
  playerProfiles,
  players,
  type Database,
} from "@warfork-ranked/db";
import {
  claimNextCupVodJob,
  claimNextWorkItem,
  completeCupVodJob,
  computeCupVodExpiresAt,
  computeCupVodWatchdogTimeoutMs,
  CUP_VOD_HEARTBEAT_INTERVAL_MS,
  CUP_VOD_TTL_MS,
  CUP_VOD_WATCHDOG_MAX_MS,
  CUP_VOD_WATCHDOG_PER_MATCH_MS,
  failCupVodJob,
  MAX_CONCURRENT_CUP_VODS_GLOBAL,
  MAX_CONCURRENT_CUP_VODS_PER_COMPETITION,
  type ClaimedCupVodJob,
} from "../src/cupVodQueue.js";
import {
  buildCupVodChapters,
  buildCupVodSegmentEncodeArgs,
  buildFfmetadataContent,
  buildTitleCardFfmpegArgs,
  buildVodConcatCommandArgs,
  CUP_VOD_CHUNK_DURATION_SEC,
  CUP_VOD_H264_CRF,
  CUP_VOD_HEVC_CRF,
  CUP_VOD_TITLE_CARD_DURATION_SEC,
  escapeDrawtextValue,
  formatYoutubeTimestamp,
  resolveCupVodPov,
  resolveDemoPlaybackWindow,
  sliceTimeRangeIntoChunks,
} from "../src/cupVodRenderer.js";
import type { ClaimedRenderJob } from "../src/queue.js";
import { buildCupVodR2Key } from "../src/r2.js";

function makeFakeClipJob(id = 10): ClaimedRenderJob {
  return {
    id,
    jobKind: "public_preview",
    clipId: 1,
    exportId: null,
    presetId: null,
    tier: "720p60",
    codec: "h264",
    targetMaxBytes: 19_922_944,
    startSec: 10,
    endSec: 25,
    priority: 100,
    attempts: 1,
    clip: {
      id: 1,
      matchId: 50,
      povSteamId: "76561198000000001",
      povNameClean: "Alpha",
      mapName: "wfdm2",
      takeNumber: 0,
      markerSec: 20,
      capturedKills: [],
    },
    match: {
      id: 50,
      demoR2Key: "demos/duel/2026/12/a.wfdz22",
      demoFilename: "a.wfdz22",
    },
    presetCfg: "",
  };
}

function makeFakeCupVodJob(id = 55): ClaimedCupVodJob {
  return {
    id,
    competitionId: 7,
    cupMatchId: 19,
    requestedBySteamId: "76561198000000001",
    povMode: "player1",
    povSteamId: "76561198000000001",
    tier: "720p60",
    codec: "h264",
    presetId: null,
    includeTitleCards: true,
    sourceMatchIds: [101, 102],
    attempts: 1,
    competition: { id: 7, slug: "winter-cup-1", title: "Winter Cup #1" },
    cupMatch: {
      id: 19,
      matchKey: "GF-1",
      stageLabel: "Grand Final",
      bestOf: 3,
      player1SteamId: "76561198000000001",
      player2SteamId: "76561198000000002",
      player1Wins: 2,
      player2Wins: 0,
      player1Name: "Alpha",
      player2Name: "Bravo",
    },
    sourceMatches: [
      {
        id: 101,
        demoR2Key: "demos/duel/2026/12/m101.wfdz22",
        demoFilename: "m101.wfdz22",
        mapName: "wfdm2",
        gameNumber: 1,
        player1Score: 14,
        player2Score: 9,
      },
      {
        id: 102,
        demoR2Key: "demos/duel/2026/12/m102.wfdz22",
        demoFilename: "m102.wfdz22",
        mapName: "wfdm12",
        gameNumber: 2,
        player1Score: 16,
        player2Score: 11,
      },
    ],
    presetCfg: "",
  };
}

describe("cupVodQueue priority, concurrency caps, expiry & watchdog", () => {
  it("computes 7-day VOD expiry, canonical R2 key, and watchdog timeout", () => {
    const completedAt = new Date("2026-12-25T18:00:00Z");
    const expiresAt = computeCupVodExpiresAt(completedAt);
    expect(expiresAt.getTime() - completedAt.getTime()).toBe(CUP_VOD_TTL_MS);
    expect(expiresAt.toISOString()).toBe("2027-01-01T18:00:00.000Z");

    expect(buildCupVodR2Key(7, 19, 55, completedAt)).toBe(
      "competitions/vods/2026/12/comp_7_match_19_vod_55.mp4",
    );

    expect(MAX_CONCURRENT_CUP_VODS_PER_COMPETITION).toBe(1);
    expect(MAX_CONCURRENT_CUP_VODS_GLOBAL).toBe(2);
    expect(CUP_VOD_HEARTBEAT_INTERVAL_MS).toBe(15_000);

    expect(computeCupVodWatchdogTimeoutMs(1)).toBe(CUP_VOD_WATCHDOG_PER_MATCH_MS);
    expect(computeCupVodWatchdogTimeoutMs(3)).toBe(3 * CUP_VOD_WATCHDOG_PER_MATCH_MS);
    expect(computeCupVodWatchdogTimeoutMs(5)).toBe(5 * CUP_VOD_WATCHDOG_PER_MATCH_MS);
    expect(computeCupVodWatchdogTimeoutMs(6)).toBe(CUP_VOD_WATCHDOG_MAX_MS);
    expect(computeCupVodWatchdogTimeoutMs(10)).toBe(CUP_VOD_WATCHDOG_MAX_MS);
  });

  it("always claims clip_render_jobs before cup_vods", async () => {
    const db = {} as Database;
    const fakeClip = makeFakeClipJob(11);
    const fakeVod = makeFakeCupVodJob(55);

    const claimClipWhenQueued = vi.fn(async () => fakeClip);
    const claimVodWhenQueued = vi.fn(async () => fakeVod);
    const first = await claimNextWorkItem(db, new Date("2026-12-25T18:00:00Z"), {
      claimClipJob: claimClipWhenQueued,
      claimVodJob: claimVodWhenQueued,
    });
    expect(first).toEqual({ kind: "clip", job: fakeClip });
    expect(claimClipWhenQueued).toHaveBeenCalledTimes(1);
    expect(claimVodWhenQueued).not.toHaveBeenCalled();

    const claimClipEmpty = vi.fn(async () => null);
    const second = await claimNextWorkItem(db, new Date("2026-12-25T18:00:00Z"), {
      claimClipJob: claimClipEmpty,
      claimVodJob: claimVodWhenQueued,
    });
    expect(second).toEqual({ kind: "cup_vod", vod: fakeVod });
    expect(claimClipEmpty).toHaveBeenCalledTimes(1);
    expect(claimVodWhenQueued).toHaveBeenCalledTimes(1);

    const claimVodEmpty = vi.fn(async () => null);
    const third = await claimNextWorkItem(db, new Date("2026-12-25T18:00:00Z"), {
      claimClipJob: claimClipEmpty,
      claimVodJob: claimVodEmpty,
    });
    expect(third).toBeNull();
  });

  it("enforces clip_render_jobs priority, concurrency caps, FOR UPDATE SKIP LOCKED, and minimal column hydration", async () => {
    const executedQueries: string[] = [];
    const selectedFields: Array<{ table: unknown; fields: string[] }> = [];
    let executeCall = 0;

    const tx = {
      execute: vi.fn(async (query: unknown) => {
        executedQueries.push(JSON.stringify(query));
        executeCall += 1;
        if (executeCall === 1) {
          return { rows: [] };
        }
        return { rows: [{ id: 55 }] };
      }),
      update: (table: unknown) => ({
        set: () => ({
          where: () => ({
            returning: async () => {
              if (table === cupVods) {
                return [
                  {
                    id: 55,
                    competitionId: 7,
                    cupMatchId: 19,
                    requestedBySteamId: "76561198000000001",
                    povMode: "player2",
                    povSteamId: "76561198000000002",
                    tier: "1080p60",
                    codec: "hevc",
                    presetId: 3,
                    includeTitleCards: true,
                    sourceMatchIds: [101, 102],
                    attempts: 1,
                  },
                ];
              }
              return [];
            },
          }),
        }),
      }),
    };

    const makeRowsForTable = (table: unknown) => {
      if (table === competitions) {
        return [{ id: 7, slug: "winter-cup-1", title: "Winter Cup #1" }];
      }
      if (table === cupMatches) {
        return [
          {
            id: 19,
            matchKey: "GF-1",
            stageLabel: "Grand Final",
            bestOf: 3,
            player1SteamId: "76561198000000001",
            player2SteamId: "76561198000000002",
            player1Wins: 2,
            player2Wins: 0,
          },
        ];
      }
      if (table === cupMatchGames) {
        return [
          {
            matchId: 102,
            gameNumber: 2,
            mapName: "wfdm12",
            player1Score: 16,
            player2Score: 11,
          },
          {
            matchId: 101,
            gameNumber: 1,
            mapName: "wfdm2",
            player1Score: 14,
            player2Score: 9,
          },
        ];
      }
      if (table === matches) {
        return [
          { id: 102, demoR2Key: "demos/m102.wfdz22", demoFilename: "m102.wfdz22" },
          { id: 101, demoR2Key: "demos/m101.wfdz22", demoFilename: "m101.wfdz22" },
        ];
      }
      if (table === clipRenderPresets) {
        return [{ cfgContent: 'set fov "105"' }];
      }
      if (table === players) {
        return [
          {
            steamId: "76561198000000001",
            latestName: "RawAlpha",
            latestNameRaw: "^1RawAlpha",
          },
          {
            steamId: "76561198000000002",
            latestName: "RawBravo",
            latestNameRaw: "^2RawBravo",
          },
        ];
      }
      if (table === playerProfiles) {
        return [
          {
            steamId: "76561198000000001",
            preferredNameClean: "PreferredAlpha",
            preferredNameRaw: "^5PreferredAlpha",
          },
        ];
      }
      if (table === playerModeration) {
        return [
          {
            steamId: "76561198000000002",
            obscureName: true,
            displayNameOverride: "MaskedBravo",
          },
        ];
      }
      return [];
    };

    const db = {
      transaction: async <T>(fn: (t: typeof tx) => Promise<T>) => fn(tx),
      select: (fields: Record<string, unknown>) => ({
        from: (table: unknown) => {
          selectedFields.push({ table, fields: Object.keys(fields) });
          return {
            where: () => {
              const rows = makeRowsForTable(table);
              const p = Promise.resolve(rows) as Promise<typeof rows> & {
                limit: () => Promise<typeof rows>;
                orderBy: () => Promise<typeof rows>;
              };
              p.limit = async () => rows;
              p.orderBy = async () => rows;
              return p;
            },
          };
        },
      }),
    } as unknown as Database;

    const claimed = await claimNextCupVodJob(db, new Date("2026-12-25T18:00:00Z"));
    expect(executedQueries[0]).toContain("pg_advisory_xact_lock");
    const claimSql = executedQueries[1] ?? "";
    expect(claimSql).toContain("clip_render_jobs");
    expect(claimSql).toContain("active_all.status = 'rendering'");
    expect(claimSql).toContain("active_comp.competition_id = v.competition_id");
    expect(claimSql).toContain("ORDER BY v.created_at ASC");
    expect(claimSql).toContain("FOR UPDATE OF v SKIP LOCKED");

    // Strictly verify column-level SELECT alignment with ensureClipRendererRole.ts
    expect(selectedFields.find((s) => s.table === matches)?.fields).toEqual([
      "id",
      "demoR2Key",
      "demoFilename",
    ]);
    expect(selectedFields.find((s) => s.table === players)?.fields).toEqual([
      "steamId",
      "latestName",
      "latestNameRaw",
    ]);
    expect(selectedFields.find((s) => s.table === playerProfiles)?.fields).toEqual([
      "steamId",
      "preferredNameClean",
      "preferredNameRaw",
    ]);
    expect(selectedFields.find((s) => s.table === playerModeration)?.fields).toEqual([
      "steamId",
      "obscureName",
      "displayNameOverride",
    ]);

    expect(claimed).not.toBeNull();
    expect(claimed?.sourceMatches.map((m) => m.id)).toEqual([101, 102]);
    expect(claimed?.cupMatch.player1Name).toBe("PreferredAlpha");
    expect(claimed?.cupMatch.player2Name).toBe("MaskedBravo");
    expect(claimed?.presetCfg).toBe('set fov "105"');
  });

  it("sets 7-day expiresAt on completion and guards cancelled rows", async () => {
    const updates: Array<{ values: Record<string, unknown> }> = [];
    let returnRows: Array<{ id: number }> = [{ id: 55 }];
    const db = {
      update: () => ({
        set: (values: Record<string, unknown>) => {
          updates.push({ values });
          return {
            where: () => ({
              returning: async () => returnRows,
            }),
          };
        },
      }),
    } as unknown as Database;

    const now = new Date("2026-12-25T18:00:00Z");
    const chapters = buildCupVodChapters([
      { title: "Map 1: wfdm2", startSec: 0 },
      { title: "Map 2: wfdm12", startSec: 615 },
    ]);
    const ok = await completeCupVodJob(
      db,
      55,
      {
        r2Key: "competitions/vods/2026/12/comp_7_match_19_vod_55.mp4",
        fileSizeBytes: 123_456_789,
        durationSec: 1210.5,
        chapters,
      },
      now,
    );
    expect(ok).toBe(true);
    expect(updates[0]?.values).toMatchObject({
      status: "ready",
      progressPct: 100,
      expiresAt: computeCupVodExpiresAt(now),
      r2Key: "competitions/vods/2026/12/comp_7_match_19_vod_55.mp4",
      fileSizeBytes: 123_456_789,
      durationSec: 1210.5,
      chaptersJson: chapters,
    });

    returnRows = [];
    expect(await failCupVodJob(db, 55, "cancelled mid-run", now)).toBe(false);
  });
});

describe("cupVodRenderer chunk slicing & POV resolution", () => {
  it("slices [fightStartSec, demoDurationSec] into 120s chunks and merges tiny trailing slivers", () => {
    expect(CUP_VOD_CHUNK_DURATION_SEC).toBe(120);
    expect(sliceTimeRangeIntoChunks(10, 10)).toEqual([]);
    expect(sliceTimeRangeIntoChunks(10, 10.3)).toEqual([]);

    expect(sliceTimeRangeIntoChunks(15, 255)).toEqual([
      { index: 0, startSec: 15, endSec: 135, durationSec: 120 },
      { index: 1, startSec: 135, endSec: 255, durationSec: 120 },
    ]);

    expect(sliceTimeRangeIntoChunks(12.5, 290)).toEqual([
      { index: 0, startSec: 12.5, endSec: 132.5, durationSec: 120 },
      { index: 1, startSec: 132.5, endSec: 252.5, durationSec: 120 },
      { index: 2, startSec: 252.5, endSec: 290, durationSec: 37.5 },
    ]);

    // Sliver < 2s merges into preceding chunk so Warfork demoavi never gets a tiny tail
    expect(sliceTimeRangeIntoChunks(0, 121.4)).toEqual([
      { index: 0, startSec: 0, endSec: 121.4, durationSec: 121.4 },
    ]);
  });

  it("resolves playback window from parsed demo header and fightStartSec", () => {
    const baseDemo: ParsedDemo = {
      header: {
        localtime: 0,
        duration: 602,
        mapname: "wfdm2",
        gametype: "duel",
        levelname: "wfdm2",
        matchname: "",
        matchscore: "",
        hostname: "",
        multipov: true,
      },
      players: {},
      userEntNum: null,
      fightStartSec: 14.2,
      matchEndSec: 600,
      lastDemoSec: 602.4,
      events: [],
    };
    expect(resolveDemoPlaybackWindow(baseDemo)).toEqual({
      fightStartSec: 14.2,
      demoDurationSec: 602.4,
    });
    expect(
      resolveDemoPlaybackWindow({ ...baseDemo, fightStartSec: 999 }),
    ).toEqual({
      fightStartSec: 0,
      demoDurationSec: 602.4,
    });
  });

  it("resolves player1, player2 (excluding spectators from povStepOffset), and auto_chase", () => {
    const demo: ParsedDemo = {
      header: null,
      players: {
        1: { slot: 0, entNum: 1, rawName: "Spec", cleanName: "Spec", steamId: "76561198000000099" },
        2: { slot: 1, entNum: 2, rawName: "Alpha", cleanName: "Alpha", steamId: "76561198000000001" },
        3: { slot: 2, entNum: 3, rawName: "Bravo", cleanName: "Bravo", steamId: "76561198000000002" },
      },
      userEntNum: null,
      fightStartSec: 10,
      matchEndSec: 600,
      lastDemoSec: 600,
      events: [
        {
          type: "other_kill",
          demoSec: 25,
          mod: 44,
          weapon: "Rocket Launcher",
          victim: "Bravo",
          attacker: "Alpha",
          victimEnt: 3,
          attackerEnt: 2,
        },
      ],
    };

    expect(
      resolveCupVodPov(demo, {
        povMode: "player1",
        povSteamId: "76561198000000001",
        player1SteamId: "76561198000000001",
        player2SteamId: "76561198000000002",
        player1Name: "Alpha",
        player2Name: "Bravo",
      }),
    ).toMatchObject({ povStepOffset: 0, mode: "player1", matched: true });

    expect(
      resolveCupVodPov(demo, {
        povMode: "player2",
        povSteamId: "76561198000000002",
        player1SteamId: "76561198000000001",
        player2SteamId: "76561198000000002",
        player1Name: "Alpha",
        player2Name: "Bravo",
      }),
    ).toMatchObject({ povStepOffset: 1, mode: "player2", matched: true });

    expect(
      resolveCupVodPov(demo, {
        povMode: "auto_chase",
        povSteamId: null,
        player1SteamId: "76561198000000001",
        player2SteamId: "76561198000000002",
        player1Name: "Alpha",
        player2Name: "Bravo",
      }),
    ).toEqual({
      povCleanName: "auto_chase",
      povStepOffset: 0,
      mode: "auto_chase",
      matched: true,
    });
  });
});

describe("title-card, segment, concat FFmpeg args & chapters", () => {
  it("builds 3s lavfi/drawtext title card args for 720p60 H.264 CRF 22 with escaped text", () => {
    expect(CUP_VOD_TITLE_CARD_DURATION_SEC).toBe(3);
    expect(escapeDrawtextValue("^2Pro: [EU]'s 100%,Cup;1\\2")).toBe(
      "Pro\\: \\[EU\\]'\\''s 100%\\,Cup\\;1\\\\2",
    );

    const args = buildTitleCardFfmpegArgs({
      competitionTitle: "Winter Cup: #1",
      stageLabel: "Grand Final",
      gameNumber: 2,
      bestOf: 5,
      mapName: "wfdm12",
      player1Name: "Alpha",
      player2Name: "Bravo's Alt",
      tier: "720p60",
      codec: "h264",
      fontFile: "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
      outputPath: "/tmp/card.mp4",
    });

    expect(args).toContain("lavfi");
    expect(args.some((a) => a.startsWith("color=c=#0b1220:s=1280x720:r=60:d=3"))).toBe(true);
    expect(args.some((a) => a.startsWith("anullsrc=channel_layout=stereo:sample_rate=48000"))).toBe(true);

    const vf = args[args.indexOf("-vf") + 1] ?? "";
    expect(vf).toContain("drawtext=");
    expect(vf).toContain("expansion=none");
    expect(vf).toContain("Winter Cup\\: #1");
    expect(vf).toContain("Grand Final - Game 2 of Bo5");
    expect(vf).toContain("Map\\: wfdm12");
    expect(vf).toContain("Alpha vs Bravo'\\''s Alt");
    expect(vf).toContain("format=yuv420p");

    expect(args[args.indexOf("-c:v") + 1]).toBe("libx264");
    expect(args[args.indexOf("-crf") + 1]).toBe(String(CUP_VOD_H264_CRF));
    expect(args[args.indexOf("-ar") + 1]).toBe("48000");
    expect(args[args.indexOf("-ac") + 1]).toBe("2");
    expect(args[args.indexOf("-c:a") + 1]).toBe("aac");
  });

  it("builds 1080p60 HEVC hvc1 CRF 21 uniform segment and concat args", () => {
    const segArgs = buildCupVodSegmentEncodeArgs({
      videoInputPattern: "/tmp/avi/%06d.jpg",
      inputFps: 62.5,
      startNumber: 1,
      audioPath: "/tmp/audio.wav",
      actualLeadInSec: 2,
      audioLeadInSec: 2,
      segmentDurationSec: 120,
      tier: "1080p60",
      codec: "hevc",
      outputPath: "/tmp/seg.mp4",
    });

    expect(segArgs[segArgs.indexOf("-framerate") + 1]).toBe("62.5");
    expect(segArgs[segArgs.indexOf("-c:v") + 1]).toBe("libx265");
    expect(segArgs[segArgs.indexOf("-crf") + 1]).toBe(String(CUP_VOD_HEVC_CRF));
    expect(segArgs[segArgs.indexOf("-tag:v") + 1]).toBe("hvc1");
    expect(segArgs[segArgs.indexOf("-r") + 1]).toBe("60");
    expect(segArgs[segArgs.indexOf("-pix_fmt") + 1]).toBe("yuv420p");
    expect(segArgs[segArgs.indexOf("-ar") + 1]).toBe("48000");
    expect(segArgs[segArgs.indexOf("-ac") + 1]).toBe("2");
    expect(segArgs[segArgs.indexOf("-x265-params") + 1]).toContain("repeat-headers=1");

    const concatArgs = buildVodConcatCommandArgs({
      concatListPath: "/tmp/concat.txt",
      metadataPath: "/tmp/ffmetadata.txt",
      codec: "hevc",
      audioBitrateKbps: 192,
      audioFilter: "volume=3.5dB,aresample=192000,alimiter=limit=0.8414:attack=5:release=50:level=false,aresample=48000",
      outputPath: "/tmp/out.mp4",
    });

    expect(concatArgs).toContain("concat");
    expect(concatArgs[concatArgs.indexOf("-c:v") + 1]).toBe("copy");
    expect(concatArgs[concatArgs.indexOf("-tag:v") + 1]).toBe("hvc1");
    expect(concatArgs[concatArgs.indexOf("-map_metadata") + 1]).toBe("1");
    expect(concatArgs[concatArgs.indexOf("-map_chapters") + 1]).toBe("1");
    expect(concatArgs[concatArgs.indexOf("-af") + 1]).toContain("volume=3.5dB");
    expect(concatArgs).toContain("+faststart");
  });

  it("formats YouTube timestamps and generates valid FFMETADATA1 chapter markers", () => {
    expect(formatYoutubeTimestamp(0)).toBe("00:00");
    expect(formatYoutubeTimestamp(65.9)).toBe("01:05");
    expect(formatYoutubeTimestamp(3599)).toBe("59:59");
    expect(formatYoutubeTimestamp(3600)).toBe("1:00:00");
    expect(formatYoutubeTimestamp(3909)).toBe("1:05:09");
    expect(formatYoutubeTimestamp(-12)).toBe("00:00");

    const chapters = buildCupVodChapters([
      { title: "Map 1: wfdm2", startSec: 0 },
      { title: "Map 2: wfdm12 (Semi=Final #1; Best\\Bo3)", startSec: 605.4 },
      { title: "Map 3: 36dm22", startSec: 3665 },
    ]);

    expect(chapters).toEqual([
      { title: "Map 1: wfdm2", startSec: 0, timestamp: "00:00" },
      {
        title: "Map 2: wfdm12 (Semi=Final #1; Best\\Bo3)",
        startSec: 605.4,
        timestamp: "10:05",
      },
      { title: "Map 3: 36dm22", startSec: 3665, timestamp: "1:01:05" },
    ]);

    const meta = buildFfmetadataContent(
      {
        title: "Winter Cup #1 — Grand Final",
        artist: "Warfork Ranked",
        comment: "Match GF-1",
      },
      chapters,
      4300,
    );

    expect(meta.startsWith(";FFMETADATA1\n")).toBe(true);
    expect(meta).toContain("title=Winter Cup \\#1 — Grand Final");
    expect(meta).toContain("artist=Warfork Ranked");
    expect(meta).toContain("[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=605400\ntitle=Map 1: wfdm2");
    expect(meta).toContain(
      "START=605400\nEND=3665000\ntitle=Map 2: wfdm12 (Semi\\=Final \\#1\\; Best\\\\Bo3)",
    );
    expect(meta).toContain("START=3665000\nEND=4300000\ntitle=Map 3: 36dm22");
  });
});
