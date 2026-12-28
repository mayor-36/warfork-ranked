import { describe, expect, it, vi } from "vitest";
import {
  clipExports,
  clipRenderJobs,
  clips,
  cupVods,
  type Database,
} from "@warfork-ranked/db";
import {
  categorizeR2Key,
  DEFAULT_CUP_VOD_STALE_JOB_TIMEOUT_MS,
  expireOldClipExports,
  expireOldCupVods,
  prunePublicClipsForR2Budget,
  recoverStaleCupVodJobs,
  recoverStaleRenderJobs,
  sweepOrphanClipObjects,
} from "../src/clips/retention.js";
import type { Logger } from "../src/logger.js";
import type { R2ObjectSummary } from "../src/storage/r2.js";

function createTestLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

describe("expireOldClipExports", () => {
  it("deletes expired HEVC exports from R2 and marks rows expired", async () => {
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const deletedKeys: string[] = [];

    const db = {
      select: () => ({
        from: () => ({
          where: async () => [
            {
              id: 11,
              r2Key: "clips/exports/2026/12/export_11_1080p60.mp4",
              fileSizeBytes: 55_000_000,
            },
            {
              id: 12,
              r2Key: "clips/exports/2026/12/export_12_2160p60.mp4",
              fileSizeBytes: 180_000_000,
            },
          ],
        }),
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: () => {
            updates.push({ table, values });
            const rows = [{ id: updates.length }];
            const promise = Promise.resolve(rows) as Promise<typeof rows> & {
              returning: () => Promise<typeof rows>;
            };
            promise.returning = async () => rows;
            return promise;
          },
        }),
      }),
      transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> =>
        fn(db),
    } as unknown as Database;

    const r2Uploader = {
      enabled: true,
      deleteObject: vi.fn(async (key: string) => {
        deletedKeys.push(key);
      }),
    };

    const result = await expireOldClipExports(db, {
      r2Uploader,
      now: () => new Date("2026-12-22T00:00:00Z"),
      logger: createTestLogger(),
    });

    expect(result).toEqual({
      expiredCount: 2,
      deletedBytes: 235_000_000,
      errors: 0,
    });
    expect(deletedKeys).toEqual([
      "clips/exports/2026/12/export_11_1080p60.mp4",
      "clips/exports/2026/12/export_12_2160p60.mp4",
    ]);
    expect(updates).toHaveLength(2);
    expect(updates[0]).toEqual({
      table: clipExports,
      values: { status: "expired", r2Key: null, fileSizeBytes: null },
    });
  });
});

describe("prunePublicClipsForR2Budget", () => {
  it("does nothing when total R2 bucket usage is at or below soft limit", async () => {
    const deleteObject = vi.fn(async () => {});
    const db = {} as unknown as Database;

    const result = await prunePublicClipsForR2Budget(db, {
      r2Uploader: {
        enabled: true,
        listObjects: async () => [
          { key: "demos/duel/2026/12/d1.wfdz22", size: 2_000_000_000 },
          { key: "clips/public/2026/12/clip_1_v1.mp4", size: 15_000_000 },
        ],
        deleteObject,
      },
      softLimitBytes: 9_000_000_000,
      targetBytes: 8_500_000_000,
      logger: createTestLogger(),
    });

    expect(result.prunedCount).toBe(0);
    expect(result.totalBytesBefore).toBe(2_015_000_000);
    expect(deleteObject).not.toHaveBeenCalled();
  });

  it("prunes oldest public 720p60 MP4s until usage drops to targetBytes while retaining thumbnails", async () => {
    const deletedKeys: string[] = [];
    const updatedClipRows: Array<Record<string, unknown>> = [];

    const bucketObjects: R2ObjectSummary[] = [
      { key: "basewf/map_custom.pk3", size: 8_200_000_000 },
      { key: "clips/public/2026/12/clip_1_v1.mp4", size: 400_000_000 },
      { key: "clips/thumbs/2026/12/clip_1_v1.webp", size: 100_000 },
      { key: "clips/public/2026/12/clip_2_v1.mp4", size: 350_000_000 },
      { key: "clips/thumbs/2026/12/clip_2_v1.webp", size: 100_000 },
      { key: "clips/public/2026/12/clip_3_v1.mp4", size: 300_000_000 },
    ];
    // Total = 9,250,200,000 (> 9.0 GB)
    // Deleting clip_1 (400MB) -> 8,850,200,000 (still > 8.5 GB)
    // Deleting clip_2 (350MB) -> 8,500,200,000 (still > 8.5 GB)
    // Deleting clip_3 (300MB) -> 8,200,200,000 (<= 8.5 GB -> stop)

    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: async () => [
                {
                  id: 1,
                  previewR2Key: "clips/public/2026/12/clip_1_v1.mp4",
                  previewSizeBytes: 400_000_000,
                },
                {
                  id: 2,
                  previewR2Key: "clips/public/2026/12/clip_2_v1.mp4",
                  previewSizeBytes: 350_000_000,
                },
                {
                  id: 3,
                  previewR2Key: "clips/public/2026/12/clip_3_v1.mp4",
                  previewSizeBytes: 300_000_000,
                },
              ],
            }),
          }),
        }),
      }),
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: () => ({
            returning: async () => {
              updatedClipRows.push(values);
              return [{ id: updatedClipRows.length }];
            },
          }),
        }),
      }),
    } as unknown as Database;

    const result = await prunePublicClipsForR2Budget(db, {
      r2Uploader: {
        enabled: true,
        listObjects: async () => bucketObjects,
        deleteObject: async (key: string) => {
          deletedKeys.push(key);
        },
      },
      softLimitBytes: 9_000_000_000,
      targetBytes: 8_500_000_000,
      now: () => new Date("2026-12-22T01:00:00Z"),
      logger: createTestLogger(),
    });

    expect(result.prunedCount).toBe(3);
    expect(result.reclaimedBytes).toBe(1_050_000_000);
    expect(result.totalBytesAfter).toBe(8_200_200_000);
    // Thumbnails are NEVER deleted
    expect(deletedKeys).toEqual([
      "clips/public/2026/12/clip_1_v1.mp4",
      "clips/public/2026/12/clip_2_v1.mp4",
      "clips/public/2026/12/clip_3_v1.mp4",
    ]);
    expect(updatedClipRows).toHaveLength(3);
    expect(updatedClipRows[0]).toMatchObject({
      previewStatus: "pruned",
      previewR2Key: null,
      previewSizeBytes: null,
    });
  });
});

describe("recoverStaleRenderJobs", () => {
  it("requeues stale jobs with attempts < 2 and marks jobs with attempts >= 2 as failed", async () => {
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];

    const db = {
      select: () => ({
        from: () => ({
          where: async () => [
            {
              id: 1,
              jobKind: "public_preview",
              clipId: 10,
              exportId: null,
              attempts: 1,
            },
            {
              id: 2,
              jobKind: "high_quality_export",
              clipId: 11,
              exportId: 20,
              attempts: 2,
            },
          ],
        }),
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: () => {
            updates.push({ table, values });
            const rows = [{ id: updates.length }];
            const promise = Promise.resolve(rows) as Promise<typeof rows> & {
              returning: () => Promise<typeof rows>;
            };
            promise.returning = async () => rows;
            return promise;
          },
        }),
      }),
      transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> =>
        fn(db),
    } as unknown as Database;

    const res = await recoverStaleRenderJobs(db, {
      staleTimeoutMs: 300_000,
      maxAttempts: 2,
      now: () => new Date("2026-12-22T02:00:00Z"),
      logger: createTestLogger(),
    });

    expect(res).toEqual({ requeuedCount: 1, failedCount: 1 });
    expect(updates).toContainEqual({
      table: clipRenderJobs,
      values: expect.objectContaining({ status: "queued", progressPct: 0 }),
    });
    expect(updates).toContainEqual({
      table: clips,
      values: expect.objectContaining({ previewStatus: "queued" }),
    });
    expect(updates).toContainEqual({
      table: clipRenderJobs,
      values: expect.objectContaining({ status: "failed" }),
    });
    expect(updates).toContainEqual({
      table: clipExports,
      values: expect.objectContaining({ status: "failed" }),
    });
  });
});

describe("categorizeR2Key & usage breakdown", () => {
  it("categorizes R2 keys by prefix", () => {
    expect(categorizeR2Key("demos/duel/2026/12/a.wfdz22")).toBe("demos");
    expect(categorizeR2Key("basewf/map.pk3")).toBe("maps");
    expect(categorizeR2Key("maps/thumbnails/wfdm1.webp")).toBe("map_images");
    expect(categorizeR2Key("clips/public/2026/12/clip_1_v1.mp4")).toBe(
      "public_clips",
    );
    expect(categorizeR2Key("clips/thumbs/2026/12/clip_1_v1.webp")).toBe(
      "clip_thumbnails",
    );
    expect(categorizeR2Key("clips/exports/2026/12/export_1_1080p60.mp4")).toBe(
      "exports",
    );
    expect(
      categorizeR2Key("competitions/vods/2026/12/comp_1_match_2_vod_3.mp4"),
    ).toBe("competition_vods");
    expect(categorizeR2Key("assets/huds/x.pk3")).toBe("huds");
    expect(categorizeR2Key("misc/file.bin")).toBe("other");
  });

  it("returns object count and per-category breakdown", async () => {
    const result = await prunePublicClipsForR2Budget({} as unknown as Database, {
      r2Uploader: {
        enabled: true,
        listObjects: async () => [
          { key: "demos/duel/a.wfdz22", size: 1000 },
          { key: "demos/duel/b.wfdz22", size: 500 },
          { key: "clips/public/2026/12/clip_1_v1.mp4", size: 200 },
        ],
        deleteObject: async () => {},
      },
      softLimitBytes: 9_000_000_000,
      logger: createTestLogger(),
    });
    expect(result.objectCount).toBe(3);
    expect(result.breakdownBytes).toEqual({ demos: 1500, public_clips: 200 });
  });
});

describe("sweepOrphanClipObjects", () => {
  it("deletes only unreferenced objects older than minAge", async () => {
    const now = new Date("2026-12-22T12:00:00Z");
    const old = new Date("2026-12-22T09:00:00Z");
    const young = new Date("2026-12-22T11:45:00Z");
    const deleted: string[] = [];
    let call = 0;
    const db = {
      select: () => ({
        from: () => {
          call += 1;
          if (call === 1) {
            return Promise.resolve([
              {
                previewR2Key: "clips/public/2026/12/clip_1_v2.mp4",
                thumbnailR2Key: "clips/thumbs/2026/12/clip_1_v2.webp",
              },
            ]);
          }
          if (call === 2) {
            return {
              where: async () => [
                { r2Key: "clips/exports/2026/12/export_5_1080p60.mp4" },
              ],
            };
          }
          return {
            where: async () => [
              {
                r2Key: "competitions/vods/2026/12/comp_1_match_2_vod_9.mp4",
              },
            ],
          };
        },
      }),
    } as unknown as Database;

    const objectsByPrefix: Record<string, R2ObjectSummary[]> = {
      "clips/public/": [
        {
          key: "clips/public/2026/12/clip_1_v1.mp4",
          size: 100,
          lastModified: old,
        },
        {
          key: "clips/public/2026/12/clip_1_v2.mp4",
          size: 100,
          lastModified: old,
        },
        {
          key: "clips/public/2026/12/clip_9_v1.mp4",
          size: 50,
          lastModified: young,
        },
      ],
      "clips/thumbs/": [
        {
          key: "clips/thumbs/2026/12/clip_1_v2.webp",
          size: 10,
          lastModified: old,
        },
      ],
      "clips/exports/": [
        {
          key: "clips/exports/2026/12/export_5_1080p60.mp4",
          size: 900,
          lastModified: old,
        },
        { key: "clips/exports/2026/12/nolm.mp4", size: 900 },
      ],
      "competitions/vods/": [
        {
          key: "competitions/vods/2026/12/comp_1_match_2_vod_9.mp4",
          size: 500,
          lastModified: old,
        },
        {
          key: "competitions/vods/2026/12/comp_1_match_2_vod_orphan.mp4",
          size: 250,
          lastModified: old,
        },
        {
          key: "competitions/vods/2026/12/comp_1_match_2_vod_young.mp4",
          size: 250,
          lastModified: young,
        },
      ],
    };

    const result = await sweepOrphanClipObjects(db, {
      r2Uploader: {
        enabled: true,
        listObjects: async (prefix: string) => objectsByPrefix[prefix] ?? [],
        deleteObject: async (key: string) => {
          deleted.push(key);
        },
      },
      now: () => now,
      logger: createTestLogger(),
    });

    expect(deleted).toEqual([
      "clips/public/2026/12/clip_1_v1.mp4",
      "competitions/vods/2026/12/comp_1_match_2_vod_orphan.mp4",
    ]);
    expect(result).toMatchObject({ deletedCount: 2, deletedBytes: 350, errors: 0 });
  });
});

describe("expireOldCupVods", () => {
  it("deletes expired competition VODs from R2, ignores NoSuchKey, rejects bad prefixes, and marks rows expired", async () => {
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const deletedKeys: string[] = [];

    const db = {
      select: () => ({
        from: () => ({
          where: async () => [
            {
              id: 21,
              r2Key: "competitions/vods/2026/12/comp_1_match_2_vod_21.mp4",
              fileSizeBytes: 250_000_000,
            },
            {
              id: 22,
              r2Key: "competitions/vods/2026/12/comp_1_match_2_vod_22.mp4",
              fileSizeBytes: 120_000_000,
            },
            {
              id: 23,
              r2Key: "clips/public/wrong_prefix.mp4",
              fileSizeBytes: 50_000_000,
            },
          ],
        }),
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: async () => {
            updates.push({ table, values });
            return [{ id: updates.length }];
          },
        }),
      }),
    } as unknown as Database;

    const r2Uploader = {
      enabled: true,
      deleteObject: vi.fn(async (key: string) => {
        deletedKeys.push(key);
        if (key.includes("vod_22")) {
          const err = new Error("Not found") as Error & { name: string };
          err.name = "NoSuchKey";
          throw err;
        }
      }),
    };

    const result = await expireOldCupVods(db, {
      r2Uploader,
      now: () => new Date("2026-12-25T18:00:00Z"),
      logger: createTestLogger(),
    });

    expect(result).toEqual({
      expiredCount: 2,
      deletedBytes: 370_000_000,
      errors: 1,
    });
    expect(deletedKeys).toEqual([
      "competitions/vods/2026/12/comp_1_match_2_vod_21.mp4",
      "competitions/vods/2026/12/comp_1_match_2_vod_22.mp4",
    ]);
    expect(updates).toEqual([
      {
        table: cupVods,
        values: { status: "expired", r2Key: null, fileSizeBytes: null },
      },
      {
        table: cupVods,
        values: { status: "expired", r2Key: null, fileSizeBytes: null },
      },
    ]);
  });
});

describe("recoverStaleCupVodJobs", () => {
  it("uses 10m default timeout, requeues attempts < 2, and marks attempts >= 2 failed", async () => {
    expect(DEFAULT_CUP_VOD_STALE_JOB_TIMEOUT_MS).toBe(600_000);
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const now = new Date("2026-12-25T18:30:00Z");

    const db = {
      select: () => ({
        from: () => ({
          where: async () => [
            { id: 101, attempts: 1 },
            { id: 102, attempts: 2 },
          ],
        }),
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: () => ({
            returning: async () => {
              updates.push({ table, values });
              return [{ id: updates.length }];
            },
          }),
        }),
      }),
    } as unknown as Database;

    const res = await recoverStaleCupVodJobs(db, {
      now: () => now,
      logger: createTestLogger(),
    });

    expect(res).toEqual({ requeuedCount: 1, failedCount: 1 });
    expect(updates).toContainEqual({
      table: cupVods,
      values: expect.objectContaining({
        status: "queued",
        workerHeartbeatAt: null,
        startedAt: null,
        progressPct: 0,
      }),
    });
    expect(updates).toContainEqual({
      table: cupVods,
      values: expect.objectContaining({
        status: "failed",
        completedAt: now,
      }),
    });
  });
});
