import { describe, expect, it } from "vitest";
import {
  ADMIN_JOB_TYPES,
  ADMIN_PERMISSIONS,
  getPermissionsForRole,
  getRequiredPermissionForJob,
  hasPermission,
  manualMatchEntrySchema,
  mapUpsertSchema,
  matchModerationSchema,
  parseOwnerSteamIds,
  playerAccountMergeSchema,
  playerAccountUnlinkSchema,
  rconCommandSchema,
  resolveEffectiveRole,
  serverEntrySchema,
  synthesizeManualMatchLog,
} from "../src/index.js";

describe("Admin RBAC & permissions", () => {
  it("enforces strict role hierarchy across moderator, operator, and owner", () => {
    expect(hasPermission("moderator", "admin:read")).toBe(true);
    expect(hasPermission("moderator", "matches:moderate")).toBe(true);
    expect(hasPermission("moderator", "players:moderate")).toBe(true);
    expect(hasPermission("moderator", "clips:manage")).toBe(true);
    expect(hasPermission("moderator", "ratings:recalculate")).toBe(true);
    expect(hasPermission("moderator", "moderation:slurs")).toBe(false);
    expect(hasPermission("moderator", "maps:write")).toBe(false);
    expect(hasPermission("moderator", "matches:import")).toBe(false);
    expect(hasPermission("moderator", "servers:test")).toBe(false);
    expect(hasPermission("moderator", "servers:rcon_basic")).toBe(false);
    expect(hasPermission("moderator", "servers:manage")).toBe(false);

    expect(hasPermission("operator", "players:moderate")).toBe(true);
    expect(hasPermission("operator", "moderation:slurs")).toBe(true);
    expect(hasPermission("operator", "maps:write")).toBe(true);
    expect(hasPermission("operator", "matches:import")).toBe(true);
    expect(hasPermission("operator", "servers:test")).toBe(true);
    expect(hasPermission("operator", "servers:rcon_basic")).toBe(true);
    expect(hasPermission("operator", "servers:manage")).toBe(false);
    expect(hasPermission("operator", "servers:deploy")).toBe(false);
    expect(hasPermission("operator", "servers:rcon_restart")).toBe(false);
    expect(hasPermission("operator", "admin:users")).toBe(false);
    expect(hasPermission("operator", "admin:audit_read")).toBe(false);

    for (const perm of ADMIN_PERMISSIONS) {
      expect(hasPermission("owner", perm)).toBe(true);
    }
    expect(getPermissionsForRole(null)).toEqual([]);
  });

  it("grants competitions:manage to moderator, operator, and owner", () => {
    for (const role of ["moderator", "operator", "owner"] as const) {
      expect(hasPermission(role, "competitions:manage")).toBe(true);
    }
    expect(hasPermission(null, "competitions:manage")).toBe(false);
  });

  it("gates clip asset management to operator/owner and clip moderation to all staff", () => {
    for (const role of ["moderator", "operator", "owner"] as const) {
      expect(hasPermission(role, "clips:manage")).toBe(true);
    }
    expect(hasPermission("moderator", "clips:assets")).toBe(false);
    expect(hasPermission("operator", "clips:assets")).toBe(true);
    expect(hasPermission("owner", "clips:assets")).toBe(true);
    expect(getRequiredPermissionForJob("asset.upload_hud")).toBe("clips:assets");
  });

  it("parses ADMIN_OWNER_STEAM_IDS and protects owners from demotion/deactivation", () => {
    const owners = parseOwnerSteamIds(
      "76561198139745024, invalid_id , 76561198000000001",
    );
    expect([...owners]).toEqual(["76561198139745024", "76561198000000001"]);

    // Even if DB row says inactive moderator, env owner always resolves to owner
    expect(
      resolveEffectiveRole(
        "76561198139745024",
        { role: "moderator", isActive: false },
        owners,
      ),
    ).toBe("owner");

    // Non-owner active DB user uses DB role
    expect(
      resolveEffectiveRole(
        "76561198000000099",
        { role: "operator", isActive: true },
        owners,
      ),
    ).toBe("operator");

    // Deactivated DB user resolves to null
    expect(
      resolveEffectiveRole(
        "76561198000000099",
        { role: "operator", isActive: false },
        owners,
      ),
    ).toBeNull();
  });

  it("maps admin_jobs types and RCON subcommands to required permissions", () => {
    expect(getRequiredPermissionForJob("asset.upload_map")).toBe("maps:write");
    expect(getRequiredPermissionForJob("asset.sync_maps_r2")).toBe("maps:write");
    expect(getRequiredPermissionForJob("rating.recalculate")).toBe(
      "ratings:recalculate",
    );
    expect(ADMIN_JOB_TYPES).toContain("player.merge");
    expect(getRequiredPermissionForJob("player.merge")).toBe(
      "players:moderate",
    );
    expect(getRequiredPermissionForJob("match.ingest_manual")).toBe(
      "matches:import",
    );
    expect(getRequiredPermissionForJob("server.test")).toBe("servers:test");
    expect(getRequiredPermissionForJob("server.deploy")).toBe("servers:deploy");
    expect(getRequiredPermissionForJob("server.rcon_secret")).toBe(
      "servers:manage",
    );
    expect(
      getRequiredPermissionForJob("server.rcon", { command: "status" }),
    ).toBe("servers:rcon_basic");
    expect(
      getRequiredPermissionForJob("server.rcon", { command: "map" }),
    ).toBe("servers:rcon_basic");
    expect(
      getRequiredPermissionForJob("server.rcon", {
        command: "competition_mappool",
      }),
    ).toBe("servers:rcon_basic");
    expect(
      getRequiredPermissionForJob("server.rcon", { command: "quit" }),
    ).toBe("servers:rcon_restart");
    expect(
      getRequiredPermissionForJob("server.rcon", { command: "ssh_restart" }),
    ).toBe("servers:rcon_restart");
    expect(
      getRequiredPermissionForJob("server.rcon", { command: "exec" }),
    ).toBeNull();
  });
});

describe("Admin schemas", () => {
  it("validates map metadata and rejects unsafe slugs", () => {
    const parsed = mapUpsertSchema.parse({
      slug: " WFDM12 ",
      displayName: "Courtyard",
      author: "Zax",
      gametypes: ["duel"],
      isStock: true,
      isActive: true,
      notes: "",
    });
    expect(parsed.slug).toBe("wfdm12");
    expect(parsed.displayName).toBe("courtyard");
    expect(parsed.notes).toBeNull();

    expect(
      mapUpsertSchema.safeParse({
        slug: "../evil",
        displayName: "evil",
      }).success,
    ).toBe(false);
  });

  it("validates player account merge and unlink schemas", () => {
    const valid = playerAccountMergeSchema.parse({
      primarySteamId: "76561198346678233",
      altSteamId: "76561199769178975",
      reason: "  Smurf account  ",
    });
    expect(valid.primarySteamId).toBe("76561198346678233");
    expect(valid.altSteamId).toBe("76561199769178975");
    expect(valid.reason).toBe("Smurf account");
    expect(valid.banAlt).toBe(false);

    const withBan = playerAccountMergeSchema.parse({
      primarySteamId: "76561198346678233",
      altSteamId: "76561199769178975",
      reason: "",
      banAlt: true,
    });
    expect(withBan.reason).toBeNull();
    expect(withBan.banAlt).toBe(true);

    // Rejects self-merge
    expect(
      playerAccountMergeSchema.safeParse({
        primarySteamId: "76561198346678233",
        altSteamId: "76561198346678233",
      }).success,
    ).toBe(false);

    // Rejects invalid SteamID64
    expect(
      playerAccountMergeSchema.safeParse({
        primarySteamId: "not-a-steam-id",
        altSteamId: "76561199769178975",
      }).success,
    ).toBe(false);

    expect(
      playerAccountUnlinkSchema.parse({
        altSteamId: "76561199769178975",
      }).altSteamId,
    ).toBe("76561199769178975");

    expect(
      playerAccountUnlinkSchema.safeParse({
        altSteamId: "12345",
      }).success,
    ).toBe(false);
  });

  it("synthesizes a schema-v1 admin_manual match log", () => {
    const input = manualMatchEntrySchema.parse({
      serverSlug: "eu-duel-1",
      map: "wfdm12",
      startedAt: "2026-12-01T18:00:00Z",
      endedAt: "2026-12-01T18:10:00Z",
      forfeit: false,
      forfeitWinnerTeam: null,
      p0SteamId: "76561198000000001",
      p0Name: "^1Player1",
      p0Score: 12,
      p0Frags: 12,
      p0Deaths: 7,
      p1SteamId: "76561198000000002",
      p1Name: "^4Player2",
      p1Score: 7,
      p1Frags: 7,
      p1Deaths: 12,
    });

    const log = synthesizeManualMatchLog(input, "deadbeef");
    expect(log.schemaVersion).toBe(1);
    expect(log.gametype).toBe("duel");
    expect(log.gametypeVariant).toBe("admin_manual");
    expect(log.durationSeconds).toBe(600);
    expect(log.matchUuid).toMatch(/^manual_\d+_wfdm12_deadbeef$/);
    expect(log.teams[0]?.players[0]?.steamId).toBe("76561198000000001");
  });

  it("rejects injection characters in RCON commands", () => {
    expect(
      rconCommandSchema.safeParse({ command: "say", message: "gl hf!" }).success,
    ).toBe(true);
    expect(
      rconCommandSchema.safeParse({ command: "say", message: "hi; quit" })
        .success,
    ).toBe(false);
    expect(
      rconCommandSchema.safeParse({ command: "say", message: "hi\nquit" })
        .success,
    ).toBe(false);
    expect(
      rconCommandSchema.safeParse({ command: "say", message: 'hi "test"' })
        .success,
    ).toBe(false);
    expect(
      rconCommandSchema.safeParse({ command: "map", mapSlug: "wfdm12;quit" })
        .success,
    ).toBe(false);
    expect(
      rconCommandSchema.safeParse({ command: "kick", clientId: -1 }).success,
    ).toBe(false);
    expect(
      rconCommandSchema.parse({
        command: "competition_mappool",
        poolSlug: " Winter-Cup_2026 ",
      }),
    ).toEqual({
      command: "competition_mappool",
      poolSlug: "winter-cup_2026",
    });
    expect(
      rconCommandSchema.safeParse({
        command: "competition_mappool",
        poolSlug: "bad;quit",
      }).success,
    ).toBe(false);
    expect(
      rconCommandSchema.safeParse({
        command: "competition_mappool",
        poolSlug: "-leading-hyphen",
      }).success,
    ).toBe(false);
    expect(
      rconCommandSchema.safeParse({
        command: "competition_mappool",
        poolSlug: "a".repeat(49),
      }).success,
    ).toBe(false);
  });

  it("preserves undefined adminNote when omitted in matchModerationSchema", () => {
    const omitted = matchModerationSchema.parse({ action: "void" });
    expect(omitted.adminNote).toBeUndefined();

    const cleared = matchModerationSchema.parse({
      action: "void",
      adminNote: "",
    });
    expect(cleared.adminNote).toBeNull();

    const setNote = matchModerationSchema.parse({
      action: "void",
      adminNote: "  cheating  ",
    });
    expect(setNote.adminNote).toBe("cheating");
  });

  it("validates uncompressed and compressed IPv6 rconHost addresses while rejecting invalid port syntax", () => {
    const base = {
      slug: "eu-duel-1",
      name: "EU Duel 1",
      host: "198.51.100.10",
      udpPort: 44400,
      region: "eu-west",
    };

    expect(
      serverEntrySchema.safeParse({
        ...base,
        rconHost: "fd12:3456:789a:bcde:1:2:3:4",
      }).success,
    ).toBe(true);
    expect(
      serverEntrySchema.safeParse({ ...base, rconHost: "fd00::1" }).success,
    ).toBe(true);
    expect(
      serverEntrySchema.safeParse({ ...base, rconHost: "::1" }).success,
    ).toBe(true);

    expect(
      serverEntrySchema.safeParse({ ...base, rconHost: "127.0.0.1::44400" })
        .success,
    ).toBe(false);
    expect(
      serverEntrySchema.safeParse({ ...base, rconHost: "host:44400" }).success,
    ).toBe(false);
    expect(
      serverEntrySchema.safeParse({ ...base, rconHost: "1:2:3" }).success,
    ).toBe(false);
    expect(
      serverEntrySchema.safeParse({ ...base, rconHost: "1::2::3" }).success,
    ).toBe(false);
  });
});
