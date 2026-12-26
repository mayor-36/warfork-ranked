import { describe, expect, it, vi } from "vitest";
import type { Client } from "discord.js";
import type { Database } from "@warfork-ranked/db";
import { StickyPanelManager } from "../src/services/stickyPanel.js";

function createMockStickyDeps(options: { editDelayMs?: number } = {}) {
  let stickyMessageId: string | null = "msg_initial";
  let editCount = 0;
  let sendCount = 0;
  let deleteCount = 0;
  let concurrentRuns = 0;
  let maxConcurrentRuns = 0;

  const db = {
    select: () => ({
      from: (_tbl: unknown) => ({
        where: () => ({
          limit: async () => [
            {
              channelId: "ch_1",
              discordServerId: "guild_1",
              mode: "pickup",
              queueScope: "global",
              allowedRegions: ["eu-west"],
              lockedMappool: null,
              stickyPanelEnabled: true,
              stickyMessageId,
            },
          ],
          orderBy: async () => [],
        }),
      }),
    }),
    update: () => ({
      set: (vals: { stickyMessageId?: string }) => ({
        where: async () => {
          if (vals.stickyMessageId) {
            stickyMessageId = vals.stickyMessageId;
          }
        },
      }),
    }),
  } as unknown as Database;

  const client = {
    channels: {
      fetch: async () => ({
        send: async () => {
          concurrentRuns += 1;
          maxConcurrentRuns = Math.max(maxConcurrentRuns, concurrentRuns);
          if (options.editDelayMs) {
            await new Promise((r) => setTimeout(r, options.editDelayMs));
          }
          sendCount += 1;
          concurrentRuns -= 1;
          return { id: `msg_sent_${sendCount}` };
        },
        messages: {
          fetch: async () => ({
            edit: async () => {
              concurrentRuns += 1;
              maxConcurrentRuns = Math.max(maxConcurrentRuns, concurrentRuns);
              if (options.editDelayMs) {
                await new Promise((r) => setTimeout(r, options.editDelayMs));
              }
              editCount += 1;
              concurrentRuns -= 1;
            },
            delete: async () => {
              deleteCount += 1;
            },
          }),
        },
      }),
    },
  } as unknown as Client;

  return {
    db,
    client,
    getCounts: () => ({
      editCount,
      sendCount,
      deleteCount,
      maxConcurrentRuns,
    }),
  };
}

describe("StickyPanelManager reliability (M9)", () => {
  it("re-runs dirty updates arriving mid-flight and serializes forceRepost without concurrent sends", async () => {
    const mock = createMockStickyDeps({ editDelayMs: 40 });
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const mgr = new StickyPanelManager(mock.db, mock.client, 20, logger, 100);

    // Start normal refresh, then immediately trigger dirty refresh + forceRepost while in-flight
    const p1 = mgr.refreshChannelPanel("ch_1");
    mgr.scheduleChannelRefresh("ch_1");
    const p2 = mgr.refreshChannelPanel("ch_1", { forceRepost: true });

    await Promise.all([p1, p2]);
    // Allow any trailing dirty microtask to settle
    await new Promise((r) => setTimeout(r, 80));

    const counts = mock.getCounts();
    expect(counts.maxConcurrentRuns).toBe(1);
    expect(counts.editCount).toBeGreaterThanOrEqual(1);
    expect(counts.sendCount).toBe(1);
    mgr.shutdown();
  });

  it("flushes within maxWaitMs under continuous scheduling bursts", async () => {
    const mock = createMockStickyDeps({ editDelayMs: 5 });
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const mgr = new StickyPanelManager(mock.db, mock.client, 60, logger, 90);

    // Reschedule every 30ms (shorter than 60ms debounce) — maxWaitMs (90ms) must still flush
    mgr.scheduleChannelRefresh("ch_1");
    await new Promise((r) => setTimeout(r, 30));
    mgr.scheduleChannelRefresh("ch_1");
    await new Promise((r) => setTimeout(r, 30));
    mgr.scheduleChannelRefresh("ch_1");
    await new Promise((r) => setTimeout(r, 70));

    expect(mock.getCounts().editCount).toBeGreaterThanOrEqual(1);
    mgr.shutdown();
  });
});
