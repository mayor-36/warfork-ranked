import { describe, expect, it, vi } from "vitest";
import type { Server } from "@warfork-ranked/db";
import {
  revokeServerApiToken,
  rotateServerApiToken,
  type ServersDbClient,
} from "../src/cli/servers.js";
import { hashApiToken } from "../src/http/auth.js";

function createMockServersDb(row: Partial<Server> | null) {
  const updateSetSpy = vi.fn();

  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => (row ? [row] : []),
        }),
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        updateSetSpy(values);
        return {
          where: () => ({
            returning: async () => {
              if (!row) {
                return [];
              }
              return [
                {
                  ...row,
                  ...values,
                },
              ];
            },
          }),
        };
      },
    }),
  } as unknown as ServersDbClient;

  return { db, updateSetSpy };
}

describe("P1B-12.2: CLI rotateServerApiToken & revokeServerApiToken hardening", () => {
  it("rejects rotating an API token on an archived server without running an update", async () => {
    const { db, updateSetSpy } = createMockServersDb({
      id: 1,
      slug: "eu-duel-archived",
      isActive: false,
      archivedAt: new Date("2026-08-01T00:00:00Z"),
    });

    await expect(
      rotateServerApiToken(db, "eu-duel-archived"),
    ).rejects.toThrow(/archived server "eu-duel-archived"/i);
    expect(updateSetSpy).not.toHaveBeenCalled();
  });

  it("updates updatedAt alongside apiTokenHash on active servers with no warning", async () => {
    const { db, updateSetSpy } = createMockServersDb({
      id: 2,
      slug: "eu-duel-1",
      isActive: true,
      archivedAt: null,
    });

    const rotated = await rotateServerApiToken(db, "EU-Duel-1");
    expect(rotated.slug).toBe("eu-duel-1");
    expect(rotated.token.startsWith("wfr_")).toBe(true);
    expect(rotated.tokenHash).toBe(hashApiToken(rotated.token));
    expect(rotated.isActive).toBe(true);
    expect(rotated.warning).toBeUndefined();

    expect(updateSetSpy).toHaveBeenCalledTimes(1);
    const setArg = updateSetSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(setArg.apiTokenHash).toBe(rotated.tokenHash);
    expect(setArg.updatedAt).toBeInstanceOf(Date);
  });

  it("rotates token on an inactive non-archived server and returns an inactivity warning", async () => {
    const { db, updateSetSpy } = createMockServersDb({
      id: 3,
      slug: "na-east-2",
      isActive: false,
      archivedAt: null,
    });

    const rotated = await rotateServerApiToken(db, "na-east-2");
    expect(rotated.slug).toBe("na-east-2");
    expect(rotated.isActive).toBe(false);
    expect(rotated.warning).toMatch(/inactive/i);
    expect(updateSetSpy).toHaveBeenCalledTimes(1);
    const setArg = updateSetSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(setArg.updatedAt).toBeInstanceOf(Date);
  });

  it("throws when rotating token for an unknown server slug", async () => {
    const { db, updateSetSpy } = createMockServersDb(null);
    await expect(rotateServerApiToken(db, "missing-srv")).rejects.toThrow(
      /No server found with slug "missing-srv"/,
    );
    expect(updateSetSpy).not.toHaveBeenCalled();
  });

  it("clears apiTokenHash and updates updatedAt in revokeServerApiToken (including archived servers)", async () => {
    const { db, updateSetSpy } = createMockServersDb({
      id: 4,
      slug: "eu-duel-old",
      isActive: false,
      archivedAt: new Date("2026-08-01T00:00:00Z"),
      apiTokenHash: "deadbeef",
    });

    const revoked = await revokeServerApiToken(db, "eu-duel-old");
    expect(revoked.slug).toBe("eu-duel-old");
    expect(revoked.apiTokenHash).toBeNull();
    expect(updateSetSpy).toHaveBeenCalledTimes(1);
    const setArg = updateSetSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(setArg.apiTokenHash).toBeNull();
    expect(setArg.updatedAt).toBeInstanceOf(Date);
  });
});
