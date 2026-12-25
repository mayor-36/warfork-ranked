import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { eq } from "drizzle-orm";
import {
  competitionAdmins,
  competitionDiscordChannels,
  competitionEventDeliveries,
  competitionHostPermissions,
  competitions,
  createDb,
  cupMatches,
  cupMatchGames,
  cupRegistrations,
  cupSettings,
  cupVods,
  ensureAdminWebRole,
  ensureBotRole,
  ensureClipRendererRole,
  ensurePlayerWebRole,
  ensureReadOnlyWebRole,
  ensureWorkerRole,
  runMigrations,
  servers,
  type Database,
} from "../src/index.js";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";
const describePg = TEST_DATABASE_URL ? describe : describe.skip;

function buildRoleUrl(baseUrl: string, user: string, pass: string): string {
  const u = new URL(baseUrl);
  u.username = user;
  u.password = pass;
  return u.toString();
}

describe("Phase 6 schema exports", () => {
  it("exports all 10 competition & cup tables", () => {
    expect(competitionHostPermissions).toBeDefined();
    expect(competitions).toBeDefined();
    expect(competitionAdmins).toBeDefined();
    expect(competitionDiscordChannels).toBeDefined();
    expect(competitionEventDeliveries).toBeDefined();
    expect(cupSettings).toBeDefined();
    expect(cupRegistrations).toBeDefined();
    expect(cupMatches).toBeDefined();
    expect(cupMatchGames).toBeDefined();
    expect(cupVods).toBeDefined();
  });
});

describePg("Phase 6 PostgreSQL schema & six-role RLS isolation", () => {
  let ownerPool: Pool;
  let ownerDb: Database;
  let webPool: Pool;
  let playerPool: Pool;
  let adminPool: Pool;
  let botPool: Pool;
  let workerPool: Pool;
  let rendererPool: Pool;

  const HOST_STEAM = "76561198600000001";
  const COADMIN_STEAM = "76561198600000002";
  const PLAYER_STEAM = "76561198600000003";
  const NONHOST_STEAM = "76561198600000004";
  const SLUG = `test-p6-cup-${Date.now()}`;
  let competitionId = 0;
  let cupMatchId = 0;

  beforeAll(async () => {
    await runMigrations(TEST_DATABASE_URL);
    await ensureReadOnlyWebRole({
      databaseUrl: TEST_DATABASE_URL,
      webUser: "warfork_web",
      webPassword: "test_web_password_123",
    });
    await ensurePlayerWebRole({
      databaseUrl: TEST_DATABASE_URL,
      playerUser: "warfork_player",
      playerPassword: "test_player_password_123",
    });
    await ensureAdminWebRole({
      databaseUrl: TEST_DATABASE_URL,
      adminUser: "warfork_admin",
      adminPassword: "test_admin_password_123",
    });
    await ensureBotRole({
      databaseUrl: TEST_DATABASE_URL,
      botUser: "warfork_bot",
      botPassword: "test_bot_password_123",
    });
    await ensureWorkerRole({
      databaseUrl: TEST_DATABASE_URL,
      workerUser: "warfork_worker",
      workerPassword: "test_worker_password_123",
    });
    await ensureClipRendererRole({
      databaseUrl: TEST_DATABASE_URL,
      clipRendererUser: "warfork_clip_renderer",
      clipRendererPassword: "test_renderer_password_123",
    });

    const ownerClient = createDb(TEST_DATABASE_URL);
    ownerPool = ownerClient.pool;
    ownerDb = ownerClient.db;

    webPool = new Pool({
      connectionString: buildRoleUrl(TEST_DATABASE_URL, "warfork_web", "test_web_password_123"),
    });
    playerPool = new Pool({
      connectionString: buildRoleUrl(TEST_DATABASE_URL, "warfork_player", "test_player_password_123"),
    });
    adminPool = new Pool({
      connectionString: buildRoleUrl(TEST_DATABASE_URL, "warfork_admin", "test_admin_password_123"),
    });
    botPool = new Pool({
      connectionString: buildRoleUrl(TEST_DATABASE_URL, "warfork_bot", "test_bot_password_123"),
    });
    workerPool = new Pool({
      connectionString: buildRoleUrl(TEST_DATABASE_URL, "warfork_worker", "test_worker_password_123"),
    });
    rendererPool = new Pool({
      connectionString: buildRoleUrl(TEST_DATABASE_URL, "warfork_clip_renderer", "test_renderer_password_123"),
    });

    await ownerDb
      .insert(servers)
      .values({
        slug: "test-p6-eu-1",
        name: "Test Phase 6 EU 1",
        host: "127.0.0.1",
        region: "eu-west",
      })
      .onConflictDoNothing();

    await ownerDb
      .insert(competitionHostPermissions)
      .values({
        steamId: HOST_STEAM,
        allowedTypes: ["cup"],
        isActive: true,
        maxActiveCompetitions: 3,
      })
      .onConflictDoNothing();
  }, 30_000);

  afterAll(async () => {
    if (competitionId > 0) {
      await ownerDb
        .delete(competitions)
        .where(eq(competitions.id, competitionId))
        .catch(() => {});
    }
    await ownerDb
      .delete(competitionHostPermissions)
      .where(eq(competitionHostPermissions.steamId, HOST_STEAM))
      .catch(() => {});
    await Promise.all([
      webPool?.end(),
      playerPool?.end(),
      adminPool?.end(),
      botPool?.end(),
      workerPool?.end(),
      rendererPool?.end(),
      ownerPool?.end(),
    ]);
  });

  it("enforces RLS and column-scoped grants across all six DB roles", async () => {
    // Host creates a draft competition under warfork_player RLS
    const hostClient = await playerPool.connect();
    try {
      await hostClient.query("BEGIN");
      await hostClient.query("SELECT set_config('warfork.steam_id', $1, true)", [HOST_STEAM]);
      const inserted = await hostClient.query<{ id: number }>(
        `INSERT INTO competitions (slug, type, title, super_region, regions, mappool_slugs, starts_at, created_by_steam_id)
         VALUES ($1, 'cup', 'Test Cup', 'eu', ARRAY['eu-west'], ARRAY['wfdm12'], NOW() + interval '1 day', $2)
         RETURNING id`,
        [SLUG, HOST_STEAM],
      );
      competitionId = inserted.rows[0]!.id;

      await hostClient.query(
        `INSERT INTO cup_settings (competition_id, format, check_in_opens_at, check_in_closes_at, best_of_rules_json)
         VALUES ($1, 'single_elim', NOW(), NOW() + interval '30 minutes', '{"defaultBestOf":3}'::jsonb)`,
        [competitionId],
      );
      await hostClient.query(
        `INSERT INTO competition_admins (competition_id, steam_id, added_by_steam_id)
         VALUES ($1, $2, $3)`,
        [competitionId, COADMIN_STEAM, HOST_STEAM],
      );
      const matchRes = await hostClient.query<{ id: number }>(
        `INSERT INTO cup_matches (competition_id, match_key, bracket_section, round_number, match_order, stage_label, best_of, status)
         VALUES ($1, 'W1-1', 'winners', 1, 1, 'Final', 3, 'pending')
         RETURNING id`,
        [competitionId],
      );
      cupMatchId = matchRes.rows[0]!.id;
      await hostClient.query("COMMIT");
    } finally {
      hostClient.release();
    }

    // Non-host denied inserting a competition or modifying host's cup
    const nonHostClient = await playerPool.connect();
    try {
      await nonHostClient.query("BEGIN");
      await nonHostClient.query("SELECT set_config('warfork.steam_id', $1, true)", [NONHOST_STEAM]);
      await expect(
        nonHostClient.query(
          `INSERT INTO competitions (slug, type, title, super_region, regions, mappool_slugs, starts_at, created_by_steam_id)
           VALUES ($1, 'cup', 'Bad Cup', 'eu', ARRAY['eu-west'], ARRAY['wfdm12'], NOW(), $2)`,
          [`${SLUG}-bad`, NONHOST_STEAM],
        ),
      ).rejects.toThrow(/row-level security/i);
      await nonHostClient.query("ROLLBACK");

      await nonHostClient.query("BEGIN");
      await nonHostClient.query("SELECT set_config('warfork.steam_id', $1, true)", [NONHOST_STEAM]);
      const hiddenDraft = await nonHostClient.query(
        "SELECT id FROM competitions WHERE id = $1",
        [competitionId],
      );
      expect(hiddenDraft.rowCount).toBe(0);
      await expect(
        nonHostClient.query("SELECT * FROM competition_event_deliveries LIMIT 1"),
      ).rejects.toThrow(/permission denied/i);
      await nonHostClient.query("ROLLBACK");

      // Player can register themselves
      await nonHostClient.query("BEGIN");
      await nonHostClient.query("SELECT set_config('warfork.steam_id', $1, true)", [PLAYER_STEAM]);
      await expect(
        nonHostClient.query(
          `INSERT INTO cup_registrations (competition_id, steam_id, status) VALUES ($1, $2, 'registered')`,
          [competitionId, PLAYER_STEAM],
        ),
      ).resolves.toBeDefined();
      await nonHostClient.query("COMMIT");
    } finally {
      nonHostClient.release();
    }

    // warfork_web: SELECT public tables, REVOKE ALL on private tables
    await expect(webPool.query("SELECT id FROM competitions WHERE id = $1", [competitionId])).resolves.toBeDefined();
    await expect(webPool.query("SELECT * FROM cup_matches LIMIT 1")).resolves.toBeDefined();
    for (const priv of [
      "competition_host_permissions",
      "competition_discord_channels",
      "competition_event_deliveries",
    ]) {
      await expect(webPool.query(`SELECT * FROM ${priv} LIMIT 1`)).rejects.toThrow(/permission denied/i);
    }

    // warfork_bot: column-scoped UPDATE on cup_matches
    await expect(
      botPool.query("UPDATE cup_matches SET ready_notified_at = NOW() WHERE id = $1", [cupMatchId]),
    ).resolves.toBeDefined();
    await expect(
      botPool.query("UPDATE cup_matches SET winner_steam_id = $2 WHERE id = $1", [cupMatchId, PLAYER_STEAM]),
    ).rejects.toThrow(/permission denied/i);

    // warfork_worker: can read pickup_mappools and manage cup tables
    await expect(workerPool.query("SELECT id FROM pickup_mappools LIMIT 1")).resolves.toBeDefined();
    await expect(workerPool.query("SELECT id FROM cup_matches WHERE id = $1", [cupMatchId])).resolves.toBeDefined();

    // warfork_clip_renderer: can read cup context + minimal player display names, denied sensitive cols
    await expect(rendererPool.query("SELECT id FROM cup_vods LIMIT 1")).resolves.toBeDefined();
    await expect(rendererPool.query("SELECT id FROM competitions WHERE id = $1", [competitionId])).resolves.toBeDefined();
    await expect(rendererPool.query("SELECT steam_id, latest_name FROM players LIMIT 1")).resolves.toBeDefined();
    await expect(rendererPool.query("SELECT * FROM competition_host_permissions LIMIT 1")).rejects.toThrow(/permission denied/i);

    // warfork_admin: full CRUD on all tables
    await expect(
      adminPool.query("UPDATE competitions SET status = 'registration' WHERE id = $1", [competitionId]),
    ).resolves.toBeDefined();
  });
});
