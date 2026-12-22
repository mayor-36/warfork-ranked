import { describe, expect, it, vi } from "vitest";
import { clipExports, clipRenderJobs, clips, type Database } from "@warfork-ranked/db";
import {
  claimNextRenderJob,
  completeRenderJob,
  computeExportExpiresAt,
  EXPORT_TTL_MS,
} from "../src/queue.js";
import {
  buildClipExportR2Key,
  buildClipThumbnailR2Key,
  buildPublicClipR2Key,
} from "../src/r2.js";

describe("queue & R2 key helpers", () => {
  it("computes 7-day export expiry and canonical R2 keys", () => {
    const completedAt = new Date("2026-12-22T02:00:00Z");
    const expiresAt = computeExportExpiresAt(completedAt);
    expect(expiresAt.getTime() - completedAt.getTime()).toBe(EXPORT_TTL_MS);
    expect(expiresAt.toISOString()).toBe("2026-12-29T02:00:00.000Z");

    expect(buildPublicClipR2Key(42, 2, completedAt)).toBe(
      "clips/public/2026/12/clip_42_v2.mp4",
    );
    expect(buildClipThumbnailR2Key(42, 2, completedAt)).toBe(
      "clips/thumbs/2026/12/clip_42_v2.webp",
    );
    expect(buildClipExportR2Key(9, "1440p60", completedAt)).toBe(
      "clips/exports/2026/12/export_9_1440p60.mp4",
    );
  });

  it("claims highest-priority queued job with FOR UPDATE SKIP LOCKED and hydrates clip + match", async () => {
    let executedSql = "";
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];

    const tx = {
      execute: vi.fn(async (query: { queryChunks?: unknown[] }) => {
        executedSql = JSON.stringify(query);
        return { rows: [{ id: 77 }] };
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: () => {
            updates.push({ table, values });
            return {
              returning: async () => [
                {
                  id: 77,
                  jobKind: "public_preview",
                  clipId: 5,
                  exportId: null,
                  presetId: null,
                  tier: "720p60",
                  codec: "h264",
                  targetMaxBytes: 19_922_944,
                  startSec: 12,
                  endSec: 28,
                  priority: 100,
                  attempts: 1,
                },
              ],
            };
          },
        }),
      }),
    };

    const db = {
      transaction: async <T>(fn: (t: typeof tx) => Promise<T>) => fn(tx),
      select: () => ({
        from: (table: unknown) => ({
          where: () => ({
            limit: async () => {
              if (table === clips) {
                return [
                  {
                    id: 5,
                    matchId: 99,
                    povSteamId: "76561198000000001",
                    povNameClean: "Alpha",
                    mapName: "wfdm12",
                    takeNumber: 0,
                    markerSec: 27,
                    capturedKillsJson: [{ demoSec: 25 }],
                  },
                ];
              }
              return [
                {
                  id: 99,
                  demoR2Key: "demos/duel/2026/12/match.wfdz22",
                  demoFilename: "match.wfdz22",
                },
              ];
            },
          }),
        }),
      }),
    } as unknown as Database;

    const claimed = await claimNextRenderJob(db, new Date("2026-12-22T02:00:00Z"));
    expect(executedSql).toContain("FOR UPDATE SKIP LOCKED");
    expect(executedSql).toContain("ORDER BY priority DESC, created_at ASC");
    expect(claimed).not.toBeNull();
    expect(claimed?.id).toBe(77);
    expect(claimed?.clip.povNameClean).toBe("Alpha");
    expect(claimed?.match.demoR2Key).toBe("demos/duel/2026/12/match.wfdz22");
    expect(updates.some((u) => u.table === clipRenderJobs)).toBe(true);
    expect(updates.some((u) => u.table === clips)).toBe(true);
  });

  it("marks high_quality_export ready with 7-day expiresAt on completion", async () => {
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const tx = {
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: () => {
            updates.push({ table, values });
            const result = [{ id: 88 }];
            const promise = Promise.resolve(result) as Promise<typeof result> & {
              returning: () => Promise<typeof result>;
            };
            promise.returning = async () => result;
            return promise;
          },
        }),
      }),
    };
    const db = {
      transaction: async <T>(fn: (t: typeof tx) => Promise<T>) => fn(tx),
    } as unknown as Database;

    const now = new Date("2026-12-22T02:00:00Z");
    const completed = await completeRenderJob(
      db,
      { id: 88, jobKind: "high_quality_export", clipId: 5, exportId: 12 },
      {
        videoR2Key: "clips/exports/2026/12/export_12_1080p60.mp4",
        videoSizeBytes: 42_000_000,
      },
      now,
    );

    expect(completed).toBe(true);
    const exportUpdate = updates.find((u) => u.table === clipExports);
    expect(exportUpdate?.values).toMatchObject({
      status: "ready",
      r2Key: "clips/exports/2026/12/export_12_1080p60.mp4",
      fileSizeBytes: 42_000_000,
      expiresAt: computeExportExpiresAt(now),
    });
  });

  it("does not overwrite parent clip/export if job is no longer running (cancelled)", async () => {
    const updates: Array<{ table: unknown }> = [];
    const tx = {
      update: (table: unknown) => ({
        set: () => ({
          where: () => {
            updates.push({ table });
            const empty: Array<{ id: number }> = [];
            const promise = Promise.resolve(empty) as Promise<typeof empty> & {
              returning: () => Promise<typeof empty>;
            };
            promise.returning = async () => empty;
            return promise;
          },
        }),
      }),
    };
    const db = {
      transaction: async <T>(fn: (t: typeof tx) => Promise<T>) => fn(tx),
    } as unknown as Database;

    const completed = await completeRenderJob(
      db,
      { id: 99, jobKind: "high_quality_export", clipId: 5, exportId: 12 },
      {
        videoR2Key: "clips/exports/2026/12/export_12_1080p60.mp4",
        videoSizeBytes: 42_000_000,
      },
    );
    expect(completed).toBe(false);
    expect(updates.some((u) => u.table === clipExports)).toBe(false);
  });
});
