import { describe, expect, it, vi } from "vitest";
import {
  CLIP_JOB_PRIORITIES,
  CLIP_PUBLIC_PREVIEW_MAX_BYTES,
} from "@warfork-ranked/shared";
import {
  clipRenderJobs,
  clipRenderPresets,
  clips,
  matches,
  matchParticipants,
  type Database,
} from "@warfork-ranked/db";
import {
  ingestClipsForMatch,
  type MatchClipIngestRecord,
} from "../src/clips/clipIngestor.js";
import type { Logger } from "../src/logger.js";

function createTestLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function buildDemoChunk(payload: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(payload.length, 0);
  return Buffer.concat([lenBuf, payload]);
}

function buildDemoInfoPayload(meta: Record<string, string>): Buffer {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(meta)) {
    parts.push(k, v);
  }
  const metaBuf = Buffer.from(parts.join("\0") + "\0", "latin1");
  const header = Buffer.alloc(17);
  header[0] = 0x0d; // svc_demoinfo
  header.writeUInt32LE(0, 5); // metaOfs
  header.writeUInt32LE(metaBuf.length, 9); // metaRealsize
  return Buffer.concat([header, metaBuf]);
}

function buildFrameChunk(serverTimeMs: number, commands: string[]): Buffer {
  const frameHeader = Buffer.alloc(7);
  frameHeader[0] = 0x0c; // svc_frame
  frameHeader.writeUInt32LE(serverTimeMs, 3);
  const cmdBuf = Buffer.from(commands.map((c) => `${c}\0`).join(""), "latin1");
  return buildDemoChunk(Buffer.concat([frameHeader, cmdBuf]));
}

function buildSyntheticMultipovDemo(): Buffer {
  const eof = Buffer.alloc(4);
  eof.writeUInt32LE(0xffffffff, 0);

  return Buffer.concat([
    buildDemoChunk(
      buildDemoInfoPayload({
        localtime: "1787850600",
        duration: "120",
        mapname: "wfdm12",
        gametype: "duel",
        matchname: "Alpha vs Beta",
        matchscore: "10-5",
        multipov: "1",
      }),
    ),
    buildFrameChunk(10_000, [
      'cs 2912 "\\name\\^1Alpha\\steam_id\\76561198000000001"',
      'cs 2913 "\\name\\^4Beta\\steam_id\\76561198000000002"',
    ]),
    buildFrameChunk(15_000, ['cp "FIGHT!"']),
    // Kill 1 by Alpha (ent 1) on Beta (ent 2) with Rocket Launcher (mod 44) at demoSec = 30s
    buildFrameChunk(40_000, ["obry 2 1 44"]),
    // Kill 2 by Alpha on Beta with Electrobolt (mod 48) at demoSec = 42s
    buildFrameChunk(52_000, ["obry 2 1 48"]),
    // Kill 3 by Beta on Alpha at demoSec = 80s
    buildFrameChunk(90_000, ["obry 1 2 48"]),
    buildFrameChunk(130_000, ['pr "Final score"']),
    eof,
  ]);
}

interface FakeClipDbState {
  participants: Array<{
    steamId: string | null;
    teamIndex: number;
    nameRaw: string;
    nameClean: string;
    isBot: boolean;
  }>;
  presetId: number | null;
  insertedClips: Array<Record<string, unknown>>;
  insertedJobs: Array<Record<string, unknown>>;
  existingClipKeys: Set<string>;
  processedMatches: Map<number, Date>;
}

function createFakeClipDb(state: FakeClipDbState): Database {
  let nextClipId = 100;

  const makeTx = () => ({
    insert(table: unknown) {
      return {
        values(val: Record<string, unknown>) {
          if (table === clips) {
            return {
              onConflictDoNothing() {
                return {
                  returning: async () => {
                    const key = String(val.clipKey);
                    if (state.existingClipKeys.has(key)) {
                      return [];
                    }
                    state.existingClipKeys.add(key);
                    const id = ++nextClipId;
                    state.insertedClips.push({ id, ...val });
                    return [{ id }];
                  },
                };
              },
            };
          }
          if (table === clipRenderJobs) {
            state.insertedJobs.push(val);
            return Promise.resolve();
          }
          return Promise.resolve();
        },
      };
    },
    update(table: unknown) {
      return {
        set(val: Record<string, unknown>) {
          return {
            where: async () => {
              if (table === matches && val.clipsProcessedAt instanceof Date) {
                state.processedMatches.set(1, val.clipsProcessedAt);
              }
            },
          };
        },
      };
    },
  });

  const db = {
    select() {
      return {
        from(table: unknown) {
          if (table === matchParticipants) {
            return {
              where: async () => state.participants,
            };
          }
          if (table === clipRenderPresets) {
            return {
              where() {
                return {
                  orderBy() {
                    return {
                      limit: async () =>
                        state.presetId !== null ? [{ id: state.presetId }] : [],
                    };
                  },
                };
              },
            };
          }
          return {
            where: async () => [],
          };
        },
      };
    },
    update(table: unknown) {
      return makeTx().update(table);
    },
    transaction: async <T>(fn: (tx: ReturnType<typeof makeTx>) => Promise<T>) =>
      fn(makeTx()),
  };

  return db as unknown as Database;
}

describe("ingestClipsForMatch", () => {
  it("parses multipov demo, frames multi-press bookmarks, enqueues priority-100 720p60 jobs, and is idempotent", async () => {
    const demoBuffer = buildSyntheticMultipovDemo();
    const state: FakeClipDbState = {
      participants: [
        {
          steamId: "76561198000000001",
          teamIndex: 0,
          nameRaw: "^1Alpha",
          nameClean: "Alpha",
          isBot: false,
        },
        {
          steamId: "76561198000000002",
          teamIndex: 1,
          nameRaw: "^4Beta",
          nameClean: "Beta",
          isBot: false,
        },
      ],
      presetId: 7,
      insertedClips: [],
      insertedJobs: [],
      existingClipKeys: new Set(),
      processedMatches: new Map(),
    };

    const db = createFakeClipDb(state);
    const fixedNow = new Date("2026-12-22T02:00:00Z");

    const matchRecord: MatchClipIngestRecord = {
      id: 42,
      mapName: "wfdm12",
      region: "eu-west",
      gametype: "duel",
      demoR2Key: "demos/duel/2026/12/sample.wfdz22",
      clipsProcessedAt: null,
      clips: [
        // fightStartSec = 5s; timestampSeconds = 38 => markerSec = 43s (1s after kill 2 at 42s)
        // killCount = 2 => captures kill 1 (30s) and kill 2 (42s): startSec = 25, endSec = 43
        {
          timestampSeconds: 38,
          steamId: "76561198000000001",
          targetSteamId: "76561198000000001",
          clientNum: 0,
          targetClientNum: 0,
          killCount: 2,
        },
      ],
    };

    const first = await ingestClipsForMatch(db, matchRecord, {
      demoBuffer,
      logger: createTestLogger(),
      now: () => fixedNow,
    });

    expect(first).toEqual({
      matchId: 42,
      status: "processed",
      bookmarksTotal: 1,
      clipsFramed: 1,
      clipsInserted: 1,
      jobsEnqueued: 1,
    });

    expect(state.insertedClips).toHaveLength(1);
    expect(state.insertedClips[0]).toMatchObject({
      matchId: 42,
      clipKey: "42:76561198000000001:43",
      creatorSteamId: "76561198000000001",
      povSteamId: "76561198000000001",
      povNameRaw: "^1Alpha",
      povNameClean: "Alpha",
      opponentNameRaw: "^4Beta",
      opponentNameClean: "Beta",
      startSec: 25,
      endSec: 43,
      killCount: 2,
      primaryWeapon: "Electrobolt",
      previewStatus: "queued",
    });

    expect(state.insertedJobs).toHaveLength(1);
    expect(state.insertedJobs[0]).toMatchObject({
      jobKind: "public_preview",
      clipId: 101,
      exportId: null,
      presetId: 7,
      tier: "720p60",
      codec: "h264",
      targetMaxBytes: CLIP_PUBLIC_PREVIEW_MAX_BYTES,
      startSec: 25,
      endSec: 43,
      priority: CLIP_JOB_PRIORITIES.publicPreview,
      status: "queued",
    });

    // Re-running on same match (e.g. crash before clipsProcessedAt update) must NOT insert duplicate clip or job
    const second = await ingestClipsForMatch(db, matchRecord, {
      demoBuffer,
      logger: createTestLogger(),
      now: () => fixedNow,
    });

    expect(second.clipsInserted).toBe(0);
    expect(second.jobsEnqueued).toBe(0);
    expect(state.insertedJobs).toHaveLength(1);
  });

  it("skips without stamping when neither demoBuffer nor R2 is available", async () => {
    const state: FakeClipDbState = {
      participants: [],
      presetId: null,
      insertedClips: [],
      insertedJobs: [],
      existingClipKeys: new Set(),
      processedMatches: new Map(),
    };
    const db = createFakeClipDb(state);

    const res = await ingestClipsForMatch(
      db,
      {
        id: 55,
        mapName: "wfdm12",
        region: "eu-west",
        gametype: "duel",
        demoR2Key: null,
        clipsProcessedAt: null,
        clips: [
          {
            timestampSeconds: 20,
            steamId: "76561198000000001",
            killCount: 1,
          },
        ],
      },
      { logger: createTestLogger() },
    );

    expect(res.status).toBe("skipped_no_demo");
    expect(state.processedMatches.size).toBe(0);
  });
});
