import { describe, expect, it, vi } from "vitest";
import type { AdminJob, Database } from "@warfork-ranked/db";
import { executeClaimedAdminJob } from "../src/admin/jobRunner.js";
import {
  mergePlayerAccounts,
  resolveCanonicalSteamIds,
} from "../src/admin/mergePlayerAccounts.js";
import { parseWorkerEnv } from "../src/env.js";
import { createR2Uploader } from "../src/storage/r2.js";

const PRIMARY_ID = "76561198346678233";
const ALT_ID = "76561199769178975";
const ALT_ID_2 = "76561198000000042";
const UNLINKED_ID = "76561198000000099";
const OWNER_ID = "76561198000000001";
const MODERATOR_ID = "76561198000000002";

function createMockLinksDb(
  links: ReadonlyArray<{ altSteamId: string; primarySteamId: string }>,
) {
  let hopIndex = 0;
  const linkMap = new Map(links.map((l) => [l.altSteamId, l.primarySteamId]));
  const queriedIds: string[][] = [];

  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => {
            hopIndex += 1;
            if (hopIndex === 1) {
              return Promise.resolve(
                links.filter((l) =>
                  [ALT_ID, ALT_ID_2, UNLINKED_ID].includes(l.altSteamId),
                ),
              );
            }
            if (hopIndex === 2) {
              const next = links.filter((l) =>
                [...linkMap.values()].includes(l.altSteamId),
              );
              return Promise.resolve(next);
            }
            return Promise.resolve([]);
          },
        }),
      }),
    }),
  };

  return { db, queriedIds };
}

describe("resolveCanonicalSteamIds", () => {
  it("resolves direct and transitive alt links while leaving unlinked IDs absent", async () => {
    const { db } = createMockLinksDb([
      { altSteamId: ALT_ID, primarySteamId: PRIMARY_ID },
      { altSteamId: ALT_ID_2, primarySteamId: ALT_ID },
    ]);

    const map = await resolveCanonicalSteamIds(db as unknown as Database, [
      ALT_ID,
      ALT_ID_2,
      UNLINKED_ID,
      null,
      "invalid",
    ]);

    expect(map.get(ALT_ID)).toBe(PRIMARY_ID);
    expect(map.get(ALT_ID_2)).toBe(PRIMARY_ID);
    expect(map.has(UNLINKED_ID)).toBe(false);
    expect(map.size).toBe(2);
  });

  it("returns empty map without querying when no valid SteamIDs are supplied", async () => {
    const selectSpy = vi.fn();
    const map = await resolveCanonicalSteamIds(
      { select: selectSpy } as unknown as Database,
      [null, undefined, "", "not-a-steam-id"],
    );
    expect(map.size).toBe(0);
    expect(selectSpy).not.toHaveBeenCalled();
  });
});

describe("mergePlayerAccounts validation", () => {
  it("rejects merging an account into itself before opening a transaction", async () => {
    const txSpy = vi.fn();
    await expect(
      mergePlayerAccounts(
        { transaction: txSpy } as unknown as Database,
        {
          primarySteamId: PRIMARY_ID,
          altSteamId: PRIMARY_ID,
          requestedBySteamId: OWNER_ID,
        },
      ),
    ).rejects.toThrow(/Primary and alt SteamID64 must be different/);
    expect(txSpy).not.toHaveBeenCalled();
  });
});

describe("executeClaimedAdminJob for player.merge", () => {
  const baseEnv = parseWorkerEnv({
    DATABASE_URL: "postgres://user:pass@localhost:5432/warfork",
    ADMIN_OWNER_STEAM_IDS: OWNER_ID,
  });

  const makeMockDb = (dbUserRow: { role: string; isActive: boolean } | null) => {
    const updatedJobs: Array<Record<string, unknown>> = [];
    const auditLogs: Array<Record<string, unknown>> = [];
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: () => Promise.resolve(dbUserRow ? [dbUserRow] : []),
          }),
        }),
      }),
      update: () => ({
        set: (vals: Record<string, unknown>) => ({
          where: () => {
            updatedJobs.push(vals);
            return Promise.resolve([]);
          },
        }),
      }),
      insert: () => ({
        values: (vals: Record<string, unknown>) => {
          auditLogs.push(vals);
          return Promise.resolve([]);
        },
      }),
    };
    return { db: db as unknown as Database, updatedJobs, auditLogs };
  };

  it("dispatches player.merge when requester has players:moderate (moderator)", async () => {
    const { db, updatedJobs } = makeMockDb({
      role: "moderator",
      isActive: true,
    });
    const mergeSpy = vi.fn().mockResolvedValue({
      primarySteamId: PRIMARY_ID,
      altSteamId: ALT_ID,
      altLastName: "Smurf",
      matchesMoved: 7,
      aliasesMerged: 2,
      clipsMoved: 1,
      cupRegistrationsMoved: 1,
      cupRegistrationsDeduplicated: 0,
      cupMatchesUpdated: 0,
      matchesReplayed: 100,
      overallPlayersRated: 40,
    });

    const job: AdminJob = {
      id: 99,
      type: "player.merge",
      status: "running",
      requestedBySteamId: MODERATOR_ID,
      targetServerId: null,
      paramsJson: {
        primarySteamId: PRIMARY_ID,
        altSteamId: ALT_ID,
        reason: "Confirmed smurf",
        banAlt: false,
      },
      resultJson: null,
      errorText: null,
      createdAt: new Date(),
      startedAt: new Date(),
      workerHeartbeatAt: new Date(),
      finishedAt: null,
    };

    await executeClaimedAdminJob(db, job, {
      env: baseEnv,
      r2Uploader: createR2Uploader(baseEnv),
      sftpAuth: {},
      mergePlayerAccountsFn: mergeSpy,
    });

    expect(mergeSpy).toHaveBeenCalledTimes(1);
    expect(mergeSpy).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        primarySteamId: PRIMARY_ID,
        altSteamId: ALT_ID,
        reason: "Confirmed smurf",
        requestedBySteamId: MODERATOR_ID,
      }),
    );
    expect(
      updatedJobs.some(
        (u) => u.status === "succeeded" && (u.resultJson as Record<string, unknown>)?.matchesMoved === 7,
      ),
    ).toBe(true);
  });

  it("denies player.merge when requester has no active staff role", async () => {
    const { db, updatedJobs, auditLogs } = makeMockDb(null);
    const mergeSpy = vi.fn();

    const job: AdminJob = {
      id: 100,
      type: "player.merge",
      status: "running",
      requestedBySteamId: UNLINKED_ID,
      targetServerId: null,
      paramsJson: {
        primarySteamId: PRIMARY_ID,
        altSteamId: ALT_ID,
      },
      resultJson: null,
      errorText: null,
      createdAt: new Date(),
      startedAt: new Date(),
      workerHeartbeatAt: new Date(),
      finishedAt: null,
    };

    await executeClaimedAdminJob(db, job, {
      env: baseEnv,
      r2Uploader: createR2Uploader(baseEnv),
      sftpAuth: {},
      mergePlayerAccountsFn: mergeSpy,
    });

    expect(mergeSpy).not.toHaveBeenCalled();
    expect(updatedJobs.some((u) => u.status === "failed")).toBe(true);
    expect(auditLogs.some((a) => a.action === "job.denied")).toBe(true);
  });
});
