import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDb,
  createPool,
  matches,
  runMigrations,
  seedDatabase,
  servers,
  type Database,
} from "@warfork-ranked/db";
import { loadWorkspaceEnv } from "../src/env.js";
import {
  listServers,
  parseServersCliArgs,
  serversConfigSchema,
  setServerActive,
  syncServers,
  upsertServer,
} from "../src/cli/servers.js";

function buildDatabaseUrlForDb(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

describe("serversConfigSchema & parseServersCliArgs", () => {
  it("validates a multi-region servers config and normalizes region aliases", () => {
    const parsed = serversConfigSchema.parse({
      servers: [
        {
          slug: "EU-West-1",
          name: "Warfork Ranked EU-West #1",
          host: "203.0.113.10",
          region: "EU",
          sftpPort: 2222,
          sftpUsername: "warfork",
          sftpBasePath: "/home/warfork/.local/share/warfork-2.1/basewf",
        },
        {
          slug: "na-east-1",
          name: "Warfork Ranked NA-East #1",
          host: "203.0.113.20",
          region: "na_east",
        },
      ],
    });

    expect(parsed.servers[0]).toMatchObject({
      slug: "eu-west-1",
      region: "eu-west",
      udpPort: 44400,
      sftpEnabled: true,
      sftpPort: 2222,
      sftpUsername: "warfork",
      isActive: true,
    });
    expect(parsed.servers[1]).toMatchObject({
      slug: "na-east-1",
      region: "na-east",
      sftpPort: null,
      sftpUsername: null,
      sftpBasePath: null,
    });
  });

  it("rejects duplicate slugs, invalid regions, placeholder hosts, and invalid ports", () => {
    expect(() =>
      serversConfigSchema.parse({
        servers: [
          { slug: "eu-1", name: "A", host: "203.0.113.10", region: "eu-west" },
          { slug: "eu-1", name: "B", host: "203.0.113.11", region: "eu-west" },
        ],
      }),
    ).toThrow(/Duplicate server slug/);

    expect(() =>
      serversConfigSchema.parse({
        servers: [
          { slug: "ap-1", name: "A", host: "203.0.113.10", region: "ap-south" },
        ],
      }),
    ).toThrow(/Invalid region/);

    expect(() =>
      serversConfigSchema.parse({
        servers: [
          {
            slug: "eu-1",
            name: "A",
            host: "your.gameserver.ip",
            region: "eu-west",
          },
        ],
      }),
    ).toThrow(/placeholder/);

    expect(() =>
      serversConfigSchema.parse({
        servers: [
          {
            slug: "eu-1",
            name: "A",
            host: "203.0.113.10",
            region: "eu-west",
            udpPort: 70000,
          },
        ],
      }),
    ).toThrow();

    expect(() =>
      serversConfigSchema.parse({
        servers: [
          {
            slug: "eu-1",
            name: "A",
            host: "203.0.113.10/evil",
            region: "eu-west",
          },
        ],
      }),
    ).toThrow();

    expect(() =>
      serversConfigSchema.parse({
        servers: [
          {
            slug: "eu-1",
            name: "A",
            host: "203.0.113.10",
            region: "eu-west",
            sftpBasePath: "/home/warfork/../../etc",
          },
        ],
      }),
    ).toThrow(/traversal/i);

    expect(() =>
      serversConfigSchema.parse({
        servers: [
          {
            slug: "eu-1",
            name: "A",
            host: "203.0.113.10",
            region: "eu-west",
            sftpHostKeyFingerprint: "MD5:deadbeef",
          },
        ],
      }),
    ).toThrow(/SHA256/i);
  });

  it("parses list, upsert, enable, disable/retire, and sync CLI arguments", () => {
    expect(parseServersCliArgs([])).toEqual({
      command: "list",
      includeInactive: false,
    });
    expect(parseServersCliArgs(["list", "--all"])).toEqual({
      command: "list",
      includeInactive: true,
    });
    expect(parseServersCliArgs(["enable", "EU-Duel-1"])).toEqual({
      command: "set-active",
      slug: "eu-duel-1",
      active: true,
    });
    expect(parseServersCliArgs(["disable", "--slug=na-east-1"])).toEqual({
      command: "set-active",
      slug: "na-east-1",
      active: false,
    });
    expect(parseServersCliArgs(["retire", "eu-duel-1"])).toEqual({
      command: "set-active",
      slug: "eu-duel-1",
      active: false,
    });
    expect(
      parseServersCliArgs([
        "sync",
        "--file=./servers.json",
        "--deactivate-missing",
      ]),
    ).toEqual({
      command: "sync",
      file: "./servers.json",
      deactivateMissing: true,
    });

    const upserted = parseServersCliArgs([
      "upsert",
      "--slug=na-central-1",
      "--name=Warfork NA Central",
      "--host=203.0.113.30",
      "--region=na-central",
      "--udp-port=44401",
      "--sftp-enabled=true",
      "--sftp-port=2222",
      "--sftp-username=warfork",
      "--sftp-base-path=/home/warfork/.local/share/warfork-2.1/basewf",
      "--active=true",
    ]);
    expect(upserted.command).toBe("upsert");
    if (upserted.command === "upsert") {
      expect(upserted.entry).toMatchObject({
        slug: "na-central-1",
        region: "na-central",
        udpPort: 44401,
        sftpPort: 2222,
        sftpUsername: "warfork",
      });
    }

    expect(parseServersCliArgs(["rotate-token", "EU-Duel-1"])).toEqual({
      command: "rotate-token",
      slug: "eu-duel-1",
    });
    expect(parseServersCliArgs(["revoke-token", "--slug=na-east-duel-1"])).toEqual({
      command: "revoke-token",
      slug: "na-east-duel-1",
    });
  });
});

async function probePostgresConnection(): Promise<boolean> {
  loadWorkspaceEnv();
  const baseUrl = process.env.DATABASE_URL;
  if (!baseUrl) {
    return false;
  }
  const pool = createPool(baseUrl, { connectionTimeoutMillis: 1_000 });
  try {
    await pool.query("SELECT 1");
    return true;
  } catch {
    return false;
  } finally {
    await pool.end().catch(() => {});
  }
}

const pgAvailable = await probePostgresConnection();

describe.runIf(pgAvailable)("Server management PostgreSQL integration", () => {
  let adminBaseUrl = "";
  let testDbName = "";
  let testDbUrl = "";
  let dbCreated = false;
  let db: Database;
  let closeDb: (() => Promise<void>) | null = null;

  beforeAll(async () => {
    loadWorkspaceEnv();
    const baseUrl = process.env.DATABASE_URL;
    if (!baseUrl) {
      throw new Error("DATABASE_URL must be set to run server CLI tests");
    }

    adminBaseUrl = baseUrl;
    testDbName = `warfork_ranked_test_${randomBytes(6).toString("hex")}`;
    testDbUrl = buildDatabaseUrlForDb(baseUrl, testDbName);

    const adminPool = createPool(adminBaseUrl);
    try {
      await adminPool.query(`CREATE DATABASE "${testDbName}"`);
      dbCreated = true;
    } finally {
      await adminPool.end();
    }

    await runMigrations(testDbUrl);
    await seedDatabase(testDbUrl);

    const conn = createDb(testDbUrl);
    db = conn.db;
    closeDb = conn.close;
  }, 30_000);

  afterAll(async () => {
    if (closeDb) {
      await closeDb();
      closeDb = null;
    }

    if (dbCreated && adminBaseUrl && testDbName) {
      const adminPool = createPool(adminBaseUrl);
      try {
        await adminPool.query(
          `DROP DATABASE IF EXISTS "${testDbName}" WITH (FORCE)`,
        );
      } finally {
        await adminPool.end();
      }
    }
  }, 30_000);

  it("upserts, syncs with --deactivate-missing preserving rows, toggles active, and seed does not clobber", async () => {
    // 1. Register a real na-east-1 server and an extra eu-duel-2 server
    const naRow = await upsertServer(db, {
      slug: "na-east-1",
      name: "Warfork Ranked NA-East #1",
      host: "203.0.113.50",
      region: "na-east",
      sftpUsername: "warfork",
      sftpPort: 2222,
      sftpBasePath: "/home/warfork/.local/share/warfork-2.1/basewf",
    });
    expect(naRow.host).toBe("203.0.113.50");
    expect(naRow.isActive).toBe(true);
    expect(naRow.sftpPort).toBe(2222);

    // 2. Re-running seedDatabase (even with placeholder GAME_SERVER_HOST) must NOT clobber na-east-1 or eu-duel-1
    await upsertServer(db, {
      slug: "eu-duel-1",
      name: "Live EU Duel",
      host: "203.0.113.10",
      region: "eu-west",
    });

    const prevGameHost = process.env.GAME_SERVER_HOST;
    process.env.GAME_SERVER_HOST = "your.gameserver.ip";
    try {
      await seedDatabase(testDbUrl);
    } finally {
      if (prevGameHost === undefined) {
        delete process.env.GAME_SERVER_HOST;
      } else {
        process.env.GAME_SERVER_HOST = prevGameHost;
      }
    }

    const [naAfterSeed] = await db
      .select()
      .from(servers)
      .where(eq(servers.slug, "na-east-1"));
    const [euAfterSeed] = await db
      .select()
      .from(servers)
      .where(eq(servers.slug, "eu-duel-1"));
    expect(naAfterSeed?.host).toBe("203.0.113.50");
    expect(naAfterSeed?.isActive).toBe(true);
    expect(euAfterSeed?.host).toBe("203.0.113.10");

    // Insert a match tied to eu-duel-1 to confirm sync --deactivate-missing never deletes rows
    await db.insert(matches).values({
      matchUuid: "1787900000_duel_wfdm12_keep01",
      serverId: euAfterSeed!.id,
      region: "eu-west",
      gametype: "duel",
      gametypeVariant: "duel_ranked",
      mapName: "wfdm12",
      startedAt: new Date("2026-08-27T17:00:00Z"),
      endedAt: new Date("2026-08-27T17:10:00Z"),
      durationSeconds: 600,
      rawJson: {
        schemaVersion: 1,
        matchUuid: "1787900000_duel_wfdm12_keep01",
        serverSlug: "eu-duel-1",
        gametype: "duel",
        gametypeVariant: "duel_ranked",
        map: "wfdm12",
        startedAt: "2026-08-27T17:00:00Z",
        endedAt: "2026-08-27T17:10:00Z",
        durationSeconds: 600,
        timeLimitSeconds: 600,
        overtimeSeconds: 0,
        forfeit: false,
        forfeitWinnerTeam: null,
        demoFilename: null,
        clips: [],
        teams: [],
      },
    });

    // 3. Sync fleet omitting eu-duel-1 with deactivateMissing: true
    const syncResult = await syncServers(
      db,
      {
        servers: [
          {
            slug: "na-east-1",
            name: "Warfork Ranked NA-East #1",
            host: "203.0.113.50",
            region: "na-east",
          },
          {
            slug: "eu-west-duel-2",
            name: "Warfork Ranked EU-West #2",
            host: "203.0.113.60",
            region: "eu-west",
            sftpUsername: "warfork",
          },
        ],
      },
      { deactivateMissing: true },
    );

    expect(syncResult.upserted).toEqual(["na-east-1", "eu-west-duel-2"]);
    expect(syncResult.deactivated).toContain("eu-duel-1");

    const activeList = await listServers(db, { includeInactive: false });
    expect(activeList.map((s) => s.slug)).toEqual([
      "na-east-1",
      "eu-west-duel-2",
    ]);

    const allList = await listServers(db, { includeInactive: true });
    const retiredEu = allList.find((s) => s.slug === "eu-duel-1");
    expect(retiredEu?.isActive).toBe(false);
    expect(retiredEu?.sftpEnabled).toBe(false);

    // 4. Re-enable eu-duel-1 (restoring sftpEnabled) and disable na-east-1
    const reenabled = await setServerActive(db, "eu-duel-1", true);
    expect(reenabled.isActive).toBe(true);
    expect(reenabled.sftpEnabled).toBe(true);

    const disabled = await setServerActive(db, "na-east-1", false);
    expect(disabled.isActive).toBe(false);
    expect(disabled.sftpEnabled).toBe(false);

    // 5. Partial upsert preserves omitted optional fields (fingerprint, port, username, basePath, isActive, sftpEnabled)
    const fp = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    await upsertServer(db, {
      slug: "na-east-1",
      name: "Warfork Ranked NA-East #1",
      host: "203.0.113.50",
      region: "na-east",
      sftpHostKeyFingerprint: fp,
      sftpPort: 2222,
      sftpUsername: "warfork",
      sftpBasePath: "/home/warfork/.local/share/warfork-2.1/basewf",
      isActive: false,
      sftpEnabled: false,
    });
    const partialUpdated = await upsertServer(db, {
      slug: "na-east-1",
      name: "Warfork Ranked NA-East #1 Renamed",
      host: "203.0.113.51",
      region: "na-east",
    });
    expect(partialUpdated.name).toBe("Warfork Ranked NA-East #1 Renamed");
    expect(partialUpdated.host).toBe("203.0.113.51");
    expect(partialUpdated.sftpHostKeyFingerprint).toBe(fp);
    expect(partialUpdated.sftpPort).toBe(2222);
    expect(partialUpdated.sftpUsername).toBe("warfork");
    expect(partialUpdated.sftpBasePath).toBe(
      "/home/warfork/.local/share/warfork-2.1/basewf",
    );
    expect(partialUpdated.isActive).toBe(false);
    expect(partialUpdated.sftpEnabled).toBe(false);
  });
});
