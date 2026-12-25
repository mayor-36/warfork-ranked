import { randomBytes } from "node:crypto";
import { asc } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDb,
  createPool,
  playerAchievements,
  runMigrations,
  seedDatabase,
  type Database,
} from "@warfork-ranked/db";
import { loadWorkspaceEnv } from "../src/env.js";
import { ingestLocalFixtures } from "../src/cli/ingestLocal.js";
import { recalculateAchievements } from "../src/ingest/achievements.js";
import { ingestMatch } from "../src/ingest/processor.js";
import { getRegionRatingsSnapshot } from "../src/ingest/ranks.js";

function buildDatabaseUrlForDb(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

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

describe.runIf(pgAvailable)("Worker achievement ingestion & deterministic replay parity", () => {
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
      throw new Error("DATABASE_URL must be set to run achievement tests");
    }

    adminBaseUrl = baseUrl;
    testDbName = `warfork_ranked_ach_test_${randomBytes(6).toString("hex")}`;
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

  it("unlocks achievements on ingestMatch, exposes summaries in ratings snapshot, and matches recalculateAchievements bit-for-bit", async () => {
    await ingestLocalFixtures(db);

    const highlightMatch = await ingestMatch(db, {
      schemaVersion: 1,
      matchUuid: "1787869000_duel_wfdm12_ach_highlight",
      serverSlug: "eu-duel-1",
      gametype: "duel",
      gametypeVariant: "duel_ranked",
      map: "wfdm12",
      startedAt: "2026-08-27T23:00:00Z",
      endedAt: "2026-08-27T23:10:00Z",
      durationSeconds: 600,
      timeLimitSeconds: 600,
      overtimeSeconds: 0,
      forfeit: false,
      forfeitWinnerTeam: null,
      demoFilename: null,
      clips: [],
      teams: [
        {
          teamIndex: 0,
          score: 18,
          players: [
            {
              steamId: "76561198000000001",
              clientNum: 0,
              rawName: "^1ESCAPE^7 twinks",
              isBot: false,
              score: 18,
              frags: 18,
              deaths: 0,
              suicides: 0,
              damageGiven: 4200,
              damageTaken: 1200,
              healthTaken: 600,
              armorTaken: 1000,
              items: {
                megaHealth: 12,
                redArmor: 14,
                yellowArmor: 5,
                greenArmor: 3,
                armorShards: 31,
              },
              weapons: {
                eb: { shots: 20, hits: 12, damage: 900 },
              },
              highlights: {
                midairKills: 2,
                gunbladeMeleeKills: 1,
                telefrags: 0,
                maxDeficit: 5,
                buzzerBeater: true,
                firstBlood: true,
                maxKillstreak: 10,
                speedKills: 1,
                maxKillSpeed: 760,
                lowHpKills: 1,
                regulationDamageDiff: null,
              },
            },
          ],
        },
        {
          teamIndex: 1,
          score: 0,
          players: [
            {
              steamId: "76561198000000002",
              clientNum: 1,
              rawName: "^4TETO^7 Maine",
              isBot: false,
              score: 0,
              frags: 0,
              deaths: 18,
              suicides: 0,
              damageGiven: 1200,
              damageTaken: 4200,
              healthTaken: 300,
              armorTaken: 300,
              items: {
                megaHealth: 0,
                redArmor: 0,
                yellowArmor: 2,
                greenArmor: 2,
                armorShards: 5,
              },
              weapons: {
                rl: { shots: 20, hits: 5, damage: 400 },
              },
            },
          ],
        },
      ],
    });

    expect(highlightMatch.status).toBe("ingested");
    if (highlightMatch.status === "ingested") {
      const unlockedIds = new Set(
        (highlightMatch.achievements ?? []).map((a) => a.id),
      );
      expect(unlockedIds.has("electrobolt_surgeon")).toBe(true);
      expect(unlockedIds.has("untouchable")).toBe(true);
      expect(unlockedIds.has("clean_sweep")).toBe(true);
      expect(unlockedIds.has("starvation_diet")).toBe(true);
      expect(unlockedIds.has("air_mail")).toBe(true);
      expect(unlockedIds.has("rampage")).toBe(true);
      expect(unlockedIds.has("buzzer_beater")).toBe(true);
    }

    const beforeReplay = await db
      .select({
        steamId: playerAchievements.steamId,
        achievementId: playerAchievements.achievementId,
        matchId: playerAchievements.matchId,
        detail: playerAchievements.detail,
      })
      .from(playerAchievements)
      .orderBy(
        asc(playerAchievements.steamId),
        asc(playerAchievements.achievementId),
      );

    expect(beforeReplay.length).toBeGreaterThan(5);

    const snapshot = await getRegionRatingsSnapshot(db, {
      region: "eu-west",
      gametype: "duel",
    });
    const p1Snapshot = snapshot.players["76561198000000001"];
    expect(p1Snapshot?.achievements).toBeDefined();
    expect(p1Snapshot?.achievements?.unlockedCount).toBeGreaterThan(5);
    expect(p1Snapshot?.achievements?.totalCount).toBe(58);
    expect(p1Snapshot?.achievements?.title).toBeTruthy();

    const replayRes = await recalculateAchievements(db, { gametype: "duel" });
    expect(replayRes.achievementsUnlocked).toBe(beforeReplay.length);

    const afterReplay = await db
      .select({
        steamId: playerAchievements.steamId,
        achievementId: playerAchievements.achievementId,
        matchId: playerAchievements.matchId,
        detail: playerAchievements.detail,
      })
      .from(playerAchievements)
      .orderBy(
        asc(playerAchievements.steamId),
        asc(playerAchievements.achievementId),
      );

    expect(afterReplay).toEqual(beforeReplay);
  });
});
