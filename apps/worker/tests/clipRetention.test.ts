import { describe, expect, it, vi } from "vitest";
import {
  clipExports,
  clipRenderJobs,
  clips,
  type Database,
} from "@warfork-ranked/db";
import {
  expireOldClipExports,
  prunePublicClipsForR2Budget,
  recoverStaleRenderJobs,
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
          where: async () => {
            updates.push({ table, values });
          },
        }),
      }),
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
            orderBy: async () => [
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
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: async () => {
            updatedClipRows.push(values);
          },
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
          where: async () => {
            updates.push({ table, values });
          },
        }),
      }),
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
