import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { eq } from "drizzle-orm";
import { getTableName } from "drizzle-orm";
import {
  createDb,
  ensureReadOnlyWebRole,
  ensureWorkerRole,
  players,
  playerXp,
  runMigrations,
  xpEvents,
  type Database,
} from "../src/index.js";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";
const describePg = TEST_DATABASE_URL ? describe : describe.skip;

const PKG_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

function buildRoleUrl(baseUrl: string, user: string, pass: string): string {
  const u = new URL(baseUrl);
  u.username = user;
  u.password = pass;
  return u.toString();
}

describe("Phase 7 XP & levels schema, migration, and role allowlists", () => {
  it("exports playerXp and xpEvents tables with expected SQL names and columns", () => {
    expect(playerXp).toBeDefined();
    expect(xpEvents).toBeDefined();
    expect(getTableName(playerXp)).toBe("player_xp");
    expect(getTableName(xpEvents)).toBe("xp_events");
    expect(playerXp.steamId).toBeDefined();
    expect(playerXp.totalXp).toBeDefined();
    expect(playerXp.level).toBeDefined();
    expect(playerXp.matchesXpCount).toBeDefined();
    expect(playerXp.categoryTotalsJson).toBeDefined();
    expect(playerXp.lastXpAt).toBeDefined();
    expect(playerXp.updatedAt).toBeDefined();
    expect(xpEvents.id).toBeDefined();
    expect(xpEvents.steamId).toBeDefined();
    expect(xpEvents.sourceType).toBeDefined();
    expect(xpEvents.eventKey).toBeDefined();
    expect(xpEvents.matchId).toBeDefined();
    expect(xpEvents.competitionId).toBeDefined();
    expect(xpEvents.achievementId).toBeDefined();
    expect(xpEvents.xpAmount).toBeDefined();
    expect(xpEvents.levelBefore).toBeDefined();
    expect(xpEvents.levelAfter).toBeDefined();
    expect(xpEvents.totalXpAfter).toBeDefined();
    expect(xpEvents.breakdownJson).toBeDefined();
    expect(xpEvents.awardedAt).toBeDefined();
    expect(xpEvents.createdAt).toBeDefined();
  });

  it("includes migration 0030_phase_7_xp_levels.sql and registers it in _journal.json", () => {
    const migrationPath = resolve(
      PKG_ROOT,
      "drizzle/0030_phase_7_xp_levels.sql",
    );
    expect(existsSync(migrationPath)).toBe(true);

    const migrationSql = readFileSync(migrationPath, "utf8");
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS "player_xp"');
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS "xp_events"');
    expect(migrationSql).toContain("player_xp_leaderboard_idx");
    expect(migrationSql).toContain("xp_events_steam_event_key_uidx");
    expect(migrationSql).toContain("xp_events_steam_awarded_idx");
    expect(migrationSql).toContain("xp_events_match_id_idx");
    expect(migrationSql).toContain("xp_events_competition_id_idx");

    const journalPath = resolve(PKG_ROOT, "drizzle/meta/_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      entries: Array<{
        idx: number;
        version: string;
        when: number;
        tag: string;
        breakpoints: boolean;
      }>;
    };

    const entry = journal.entries.find(
      (e) => e.tag === "0030_phase_7_xp_levels",
    );
    expect(entry).toEqual({
      idx: 30,
      version: "7",
      when: 1799348400000,
      tag: "0030_phase_7_xp_levels",
      breakpoints: true,
    });
  });

  it("grants player_xp and xp_events in ensureReadOnlyRole.ts and ensureWorkerRole.ts", () => {
    const roSrc = readFileSync(
      resolve(PKG_ROOT, "src/ensureReadOnlyRole.ts"),
      "utf8",
    );
    expect(roSrc).toContain("'player_xp'");
    expect(roSrc).toContain("'xp_events'");

    const workerSrc = readFileSync(
      resolve(PKG_ROOT, "src/ensureWorkerRole.ts"),
      "utf8",
    );
    expect(workerSrc).toContain("'player_xp'");
    expect(workerSrc).toContain("'xp_events'");
    expect(workerSrc).toContain("'xp_events_id_seq'");
  });
});

describePg("Phase 7 PostgreSQL schema, constraints & role grants", () => {
  let ownerPool: Pool;
  let ownerDb: Database;
  let webPool: Pool;
  let workerPool: Pool;

  const TEST_STEAM = "76561198700000001";

  beforeAll(async () => {
    await runMigrations(TEST_DATABASE_URL);
    await ensureReadOnlyWebRole({
      databaseUrl: TEST_DATABASE_URL,
      webUser: "warfork_web",
      webPassword: "test_web_password_123",
    });
    await ensureWorkerRole({
      databaseUrl: TEST_DATABASE_URL,
      workerUser: "warfork_worker",
      workerPassword: "test_worker_password_123",
    });

    const ownerClient = createDb(TEST_DATABASE_URL);
    ownerPool = ownerClient.pool;
    ownerDb = ownerClient.db;

    webPool = new Pool({
      connectionString: buildRoleUrl(
        TEST_DATABASE_URL,
        "warfork_web",
        "test_web_password_123",
      ),
    });
    workerPool = new Pool({
      connectionString: buildRoleUrl(
        TEST_DATABASE_URL,
        "warfork_worker",
        "test_worker_password_123",
      ),
    });

    await ownerDb
      .insert(players)
      .values({
        steamId: TEST_STEAM,
        latestName: "Phase7TestPlayer",
        latestCleanName: "Phase7TestPlayer",
      })
      .onConflictDoNothing();
  }, 30_000);

  afterAll(async () => {
    await ownerDb
      .delete(xpEvents)
      .where(eq(xpEvents.steamId, TEST_STEAM))
      .catch(() => {});
    await ownerDb
      .delete(playerXp)
      .where(eq(playerXp.steamId, TEST_STEAM))
      .catch(() => {});
    await ownerDb
      .delete(players)
      .where(eq(players.steamId, TEST_STEAM))
      .catch(() => {});
    await Promise.all([webPool?.end(), workerPool?.end(), ownerPool?.end()]);
  });

  it("allows warfork_worker full CRUD and warfork_web SELECT-only on player_xp and xp_events", async () => {
    await expect(
      workerPool.query(
        `INSERT INTO player_xp (steam_id, total_xp, level, matches_xp_count, category_totals_json)
         VALUES ($1, 150, 1, 1, '{"match":150}'::jsonb)
         ON CONFLICT (steam_id) DO UPDATE SET total_xp = EXCLUDED.total_xp`,
        [TEST_STEAM],
      ),
    ).resolves.toBeDefined();

    await expect(
      workerPool.query(
        `INSERT INTO xp_events (steam_id, source_type, event_key, xp_amount, level_before, level_after, total_xp_after, breakdown_json, awarded_at)
         VALUES ($1, 'match', 'match:test-p7-1', 150, 1, 1, 150, '[]'::jsonb, NOW())`,
        [TEST_STEAM],
      ),
    ).resolves.toBeDefined();

    const webPlayerXp = await webPool.query(
      "SELECT total_xp, level FROM player_xp WHERE steam_id = $1",
      [TEST_STEAM],
    );
    expect(webPlayerXp.rowCount).toBe(1);

    const webXpEvents = await webPool.query(
      "SELECT event_key, xp_amount FROM xp_events WHERE steam_id = $1",
      [TEST_STEAM],
    );
    expect(webXpEvents.rowCount).toBe(1);

    await expect(
      webPool.query("DELETE FROM player_xp WHERE steam_id = $1", [TEST_STEAM]),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      webPool.query("DELETE FROM xp_events WHERE steam_id = $1", [TEST_STEAM]),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      workerPool.query(
        `INSERT INTO xp_events (steam_id, source_type, event_key, xp_amount, level_before, level_after, total_xp_after, breakdown_json, awarded_at)
         VALUES ($1, 'invalid', 'match:test-p7-bad', 100, 1, 1, 250, '[]'::jsonb, NOW())`,
        [TEST_STEAM],
      ),
    ).rejects.toThrow(/xp_events_source_type_chk/i);
  });
});
