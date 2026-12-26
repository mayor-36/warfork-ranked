import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getTableColumns } from "drizzle-orm";
import { eq } from "drizzle-orm";
import { Pool } from "pg";
import {
  competitionHostPermissions,
  competitions,
  createDb,
  cupCeremonialDm,
  cupCeremonialDmResults,
  cupMatches,
  cupMatchVetoes,
  cupSettings,
  ensureAdminWebRole,
  ensureBotRole,
  ensurePlayerWebRole,
  ensureReadOnlyWebRole,
  runMigrations,
  servers,
  type Database,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PKG_ROOT = path.resolve(__dirname, "..");

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";
const describePg = TEST_DATABASE_URL ? describe : describe.skip;

function buildRoleUrl(baseUrl: string, user: string, pass: string): string {
  const u = new URL(baseUrl);
  u.username = user;
  u.password = pass;
  return u.toString();
}

describe("Phase 6B schema exports & columns", () => {
  it("exports Tables 51-53 (cupCeremonialDm, cupCeremonialDmResults, cupMatchVetoes)", () => {
    expect(cupCeremonialDm).toBeDefined();
    expect(cupCeremonialDmResults).toBeDefined();
    expect(cupMatchVetoes).toBeDefined();

    const dmCols = getTableColumns(cupCeremonialDm);
    expect(Object.keys(dmCols)).toEqual(
      expect.arrayContaining([
        "competitionId",
        "status",
        "mapName",
        "timeLimitMin",
        "serverId",
        "matchId",
        "manualOverride",
        "adminNote",
        "serverProvisionedAt",
        "startedAt",
        "completedAt",
        "notifiedAt",
        "createdAt",
        "updatedAt",
      ]),
    );

    const dmResCols = getTableColumns(cupCeremonialDmResults);
    expect(Object.keys(dmResCols)).toEqual(
      expect.arrayContaining([
        "id",
        "competitionId",
        "steamId",
        "placement",
        "score",
        "frags",
        "deaths",
        "suicides",
        "damageGiven",
        "source",
        "createdAt",
        "updatedAt",
      ]),
    );

    const vetoCols = getTableColumns(cupMatchVetoes);
    expect(Object.keys(vetoCols)).toEqual(
      expect.arrayContaining([
        "cupMatchId",
        "competitionId",
        "mode",
        "venue",
        "status",
        "poolMaps",
        "maxMaps",
        "coinTossWinnerSteamId",
        "firstActorSteamId",
        "secondActorSteamId",
        "currentStepIndex",
        "stepsJson",
        "pickedMaps",
        "bannedMaps",
        "discordChannelId",
        "discordThreadId",
        "discordMessageId",
        "startedAt",
        "completedAt",
        "updatedAt",
      ]),
    );
  });

  it("replaces cupSettings.grandFinalReset with grandFinalMode + Phase 6B columns and adds cupMatches.player1MapAdvantage", () => {
    const settingsCols = getTableColumns(cupSettings);
    expect(settingsCols).toHaveProperty("grandFinalMode");
    expect(settingsCols).not.toHaveProperty("grandFinalReset");
    expect(settingsCols).toHaveProperty("ceremonialDmEnabled");
    expect(settingsCols).toHaveProperty("ceremonialDmDeterminesSeeding");
    expect(settingsCols).toHaveProperty("ceremonialDmMap");
    expect(settingsCols).toHaveProperty("ceremonialDmTimeLimitMin");
    expect(settingsCols).toHaveProperty("ceremonialDmMinPlayersGt");
    expect(settingsCols).toHaveProperty("vetoMode");
    expect(settingsCols).toHaveProperty("vetoVenue");

    const serverCols = getTableColumns(servers);
    expect(serverCols).toHaveProperty("installedMaps");
    expect(serverCols).toHaveProperty("installedMapsSyncedAt");

    const matchCols = getTableColumns(cupMatches);
    expect(matchCols).toHaveProperty("player1MapAdvantage");
  });
});

describe("Phase 6B migration 0023 & journal sanity", () => {
  it("registers 0023_phase_6b_cup_enhancements in drizzle/meta/_journal.json", () => {
    const journalPath = path.join(DB_PKG_ROOT, "drizzle/meta/_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      entries: Array<{ idx: number; tag: string; breakpoints: boolean }>;
    };
    const entry = journal.entries.find(
      (e) => e.tag === "0023_phase_6b_cup_enhancements",
    );
    expect(entry).toBeDefined();
    expect(entry?.idx).toBe(23);
    expect(entry?.breakpoints).toBe(true);
  });

  it("contains data-preserving grand_final_reset -> grand_final_mode migration, altered checks, tables 51-53, and partial unique index", () => {
    const sqlPath = path.join(
      DB_PKG_ROOT,
      "drizzle/0023_phase_6b_cup_enhancements.sql",
    );
    const sqlText = readFileSync(sqlPath, "utf8");

    expect(sqlText).toContain("'ceremonial_dm'");
    expect(sqlText).toContain('ADD COLUMN IF NOT EXISTS "grand_final_mode"');
    expect(sqlText).toContain(
      `CASE WHEN "grand_final_reset" THEN 'bracket_reset' ELSE 'upper_advantage' END`,
    );
    expect(sqlText).toContain('DROP COLUMN IF EXISTS "grand_final_reset"');
    expect(sqlText).toContain('CHECK ("best_of" IN (1, 3, 5, 7))');
    expect(sqlText).toContain('CHECK ("player1_map_advantage" IN (0, 1))');
    expect(sqlText).toContain('CREATE TABLE IF NOT EXISTS "cup_ceremonial_dm"');
    expect(sqlText).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "cup_ceremonial_dm_active_server_uidx"',
    );
    expect(sqlText).toContain(
      'CREATE TABLE IF NOT EXISTS "cup_ceremonial_dm_results"',
    );
    expect(sqlText).toContain('CREATE TABLE IF NOT EXISTS "cup_match_vetoes"');
  });
});

describe("Phase 6B four-tier role scripts SQL coverage", () => {
  it("grants SELECT and RLS on Phase 6B tables in ensureReadOnlyRole.ts", () => {
    const src = readFileSync(
      path.join(DB_PKG_ROOT, "src/ensureReadOnlyRole.ts"),
      "utf8",
    );
    for (const tbl of [
      "cup_ceremonial_dm",
      "cup_ceremonial_dm_results",
      "cup_match_vetoes",
    ]) {
      expect(src).toContain(`'${tbl}'`);
    }
  });

  it("grants draft-guarded SELECT, creator/co-admin writes, and sequence in ensurePlayerRole.ts", () => {
    const src = readFileSync(
      path.join(DB_PKG_ROOT, "src/ensurePlayerRole.ts"),
      "utf8",
    );
    for (const tbl of [
      "cup_ceremonial_dm",
      "cup_ceremonial_dm_results",
      "cup_match_vetoes",
    ]) {
      expect(src).toContain(`'${tbl}'`);
    }
    expect(src).toContain("'cup_ceremonial_dm_results_id_seq'");
    expect(src).toContain("c.status <> ''draft''");
  });

  it("grants full CRUD, sequence, and _admin_all RLS in ensureAdminRole.ts", () => {
    const src = readFileSync(
      path.join(DB_PKG_ROOT, "src/ensureAdminRole.ts"),
      "utf8",
    );
    for (const tbl of [
      "cup_ceremonial_dm",
      "cup_ceremonial_dm_results",
      "cup_match_vetoes",
    ]) {
      expect(src).toContain(`'${tbl}'`);
    }
    expect(src).toContain("'cup_ceremonial_dm_results_id_seq'");
  });

  it("grants cup_match_vetoes CRUD, column-scoped cup_ceremonial_dm UPDATE, and cup_ceremonial_dm_results SELECT in ensureBotRole.ts", () => {
    const src = readFileSync(
      path.join(DB_PKG_ROOT, "src/ensureBotRole.ts"),
      "utf8",
    );
    expect(src).toContain("'cup_match_vetoes'");
    expect(src).toContain("'cup_ceremonial_dm_results'");
    expect(src).toContain(
      "GRANT UPDATE (server_id, server_provisioned_at, notified_at, updated_at) ON TABLE public.cup_ceremonial_dm TO %I",
    );
    expect(src).toContain("cup_ceremonial_dm_bot_update");
  });

  it("grants full CRUD, sequence, and _worker_all RLS on Phase 6B tables in ensureWorkerRole.ts", () => {
    const src = readFileSync(
      path.join(DB_PKG_ROOT, "src/ensureWorkerRole.ts"),
      "utf8",
    );
    for (const tbl of [
      "cup_ceremonial_dm",
      "cup_ceremonial_dm_results",
      "cup_match_vetoes",
    ]) {
      expect(src).toContain(`'${tbl}'`);
    }
    expect(src).toContain("'cup_ceremonial_dm_results_id_seq'");
    expect(src).toContain("_worker_all");
  });
});

describePg("Phase 6B PostgreSQL constraints & four-tier RLS isolation", () => {
  let ownerPool: Pool;
  let ownerDb: Database;
  let webPool: Pool;
  let playerPool: Pool;
  let adminPool: Pool;
  let botPool: Pool;

  const HOST_STEAM = "76561198660000001";
  const COADMIN_STEAM = "76561198660000002";
  const NONHOST_STEAM = "76561198660000003";
  const SLUG = `test-p6b-cup-${Date.now()}`;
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
    playerPool = new Pool({
      connectionString: buildRoleUrl(
        TEST_DATABASE_URL,
        "warfork_player",
        "test_player_password_123",
      ),
    });
    adminPool = new Pool({
      connectionString: buildRoleUrl(
        TEST_DATABASE_URL,
        "warfork_admin",
        "test_admin_password_123",
      ),
    });
    botPool = new Pool({
      connectionString: buildRoleUrl(
        TEST_DATABASE_URL,
        "warfork_bot",
        "test_bot_password_123",
      ),
    });

    await ownerDb
      .insert(servers)
      .values({
        slug: "test-p6b-eu-1",
        name: "Test Phase 6B EU 1",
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
      ownerPool?.end(),
    ]);
  });

  it("enforces Phase 6B constraints and four-tier RLS across all 3 new tables", async () => {
    const hostClient = await playerPool.connect();
    try {
      await hostClient.query("BEGIN");
      await hostClient.query(
        "SELECT set_config('warfork.steam_id', $1, true)",
        [HOST_STEAM],
      );
      const inserted = await hostClient.query<{ id: number }>(
        `INSERT INTO competitions (slug, type, title, super_region, regions, mappool_slugs, starts_at, created_by_steam_id)
         VALUES ($1, 'cup', 'Phase 6B Cup', 'eu', ARRAY['eu-west'], ARRAY['wfdm12', 'wfdm17', 'wfdm2', 'wfdm5', 'wfdm9'], NOW() + interval '1 day', $2)
         RETURNING id`,
        [SLUG, HOST_STEAM],
      );
      competitionId = inserted.rows[0]!.id;

      await hostClient.query(
        `INSERT INTO cup_settings (
           competition_id, format, check_in_opens_at, check_in_closes_at,
           grand_final_mode, ceremonial_dm_enabled, ceremonial_dm_determines_seeding,
           ceremonial_dm_map, ceremonial_dm_time_limit_min, veto_mode, veto_venue,
           best_of_rules_json
         ) VALUES (
           $1, 'double_elim', NOW(), NOW() + interval '30 minutes',
           'upper_advantage', true, true, 'wfdm12', 10, 'ban_first', 'either',
           '{"defaultBestOf":3,"grandFinal":7}'::jsonb
         )`,
        [competitionId],
      );

      await hostClient.query(
        `INSERT INTO competition_admins (competition_id, steam_id, added_by_steam_id)
         VALUES ($1, $2, $3)`,
        [competitionId, COADMIN_STEAM, HOST_STEAM],
      );

      const matchRes = await hostClient.query<{ id: number }>(
        `INSERT INTO cup_matches (competition_id, match_key, bracket_section, round_number, match_order, stage_label, best_of, player1_map_advantage, status)
         VALUES ($1, 'GF-1', 'grand_final', 1, 1, 'Grand Final', 7, 1, 'ready')
         RETURNING id`,
        [competitionId],
      );
      cupMatchId = matchRes.rows[0]!.id;

      await hostClient.query(
        `INSERT INTO cup_ceremonial_dm (competition_id, status, map_name, time_limit_min)
         VALUES ($1, 'pending', 'wfdm12', 10)`,
        [competitionId],
      );

      await hostClient.query(
        `INSERT INTO cup_ceremonial_dm_results (competition_id, steam_id, placement, score, frags, deaths, suicides, damage_given, source)
         VALUES ($1, $2, 1, 25, 25, 10, 0, 3200, 'manual_score')`,
        [competitionId, HOST_STEAM],
      );

      await hostClient.query(
        `INSERT INTO cup_match_vetoes (cup_match_id, competition_id, mode, status, pool_maps, max_maps)
         VALUES ($1, $2, 'ban_first', 'pending', ARRAY['wfdm12','wfdm17','wfdm2','wfdm5','wfdm9'], 6)`,
        [cupMatchId, competitionId],
      );

      await hostClient.query("COMMIT");
    } finally {
      hostClient.release();
    }

    // Non-host cannot read draft competition's ceremonial DM / results / vetoes, and cannot write
    const nonHostClient = await playerPool.connect();
    try {
      await nonHostClient.query("BEGIN");
      await nonHostClient.query(
        "SELECT set_config('warfork.steam_id', $1, true)",
        [NONHOST_STEAM],
      );
      const dmRows = await nonHostClient.query(
        "SELECT competition_id FROM cup_ceremonial_dm WHERE competition_id = $1",
        [competitionId],
      );
      expect(dmRows.rowCount).toBe(0);

      const resRows = await nonHostClient.query(
        "SELECT id FROM cup_ceremonial_dm_results WHERE competition_id = $1",
        [competitionId],
      );
      expect(resRows.rowCount).toBe(0);

      const vetoRows = await nonHostClient.query(
        "SELECT cup_match_id FROM cup_match_vetoes WHERE cup_match_id = $1",
        [cupMatchId],
      );
      expect(vetoRows.rowCount).toBe(0);

      await expect(
        nonHostClient.query(
          `INSERT INTO cup_ceremonial_dm_results (competition_id, steam_id, placement, source)
           VALUES ($1, $2, 2, 'manual_score')`,
          [competitionId, NONHOST_STEAM],
        ),
      ).rejects.toThrow(/row-level security/i);
      await nonHostClient.query("ROLLBACK");
    } finally {
      nonHostClient.release();
    }

    // Admin transitions competition to ceremonial_dm (verifying expanded status check)
    await expect(
      adminPool.query(
        "UPDATE competitions SET status = 'ceremonial_dm' WHERE id = $1",
        [competitionId],
      ),
    ).resolves.toBeDefined();

    // warfork_web: SELECT allowed on all 3 new tables, writes denied
    await expect(
      webPool.query(
        "SELECT status FROM cup_ceremonial_dm WHERE competition_id = $1",
        [competitionId],
      ),
    ).resolves.toBeDefined();
    await expect(
      webPool.query(
        "SELECT placement FROM cup_ceremonial_dm_results WHERE competition_id = $1",
        [competitionId],
      ),
    ).resolves.toBeDefined();
    await expect(
      webPool.query(
        "SELECT mode FROM cup_match_vetoes WHERE cup_match_id = $1",
        [cupMatchId],
      ),
    ).resolves.toBeDefined();
    await expect(
      webPool.query(
        "DELETE FROM cup_match_vetoes WHERE cup_match_id = $1",
        [cupMatchId],
      ),
    ).rejects.toThrow(/permission denied/i);

    // warfork_bot: full CRUD on cup_match_vetoes, column-scoped UPDATE on cup_ceremonial_dm, SELECT only on cup_ceremonial_dm_results
    await expect(
      botPool.query(
        "UPDATE cup_match_vetoes SET venue = 'discord', status = 'in_progress' WHERE cup_match_id = $1",
        [cupMatchId],
      ),
    ).resolves.toBeDefined();
    await expect(
      botPool.query(
        "UPDATE cup_ceremonial_dm SET notified_at = NOW(), updated_at = NOW() WHERE competition_id = $1",
        [competitionId],
      ),
    ).resolves.toBeDefined();
    await expect(
      botPool.query(
        "UPDATE cup_ceremonial_dm SET status = 'skipped' WHERE competition_id = $1",
        [competitionId],
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      botPool.query(
        "SELECT placement FROM cup_ceremonial_dm_results WHERE competition_id = $1",
        [competitionId],
      ),
    ).resolves.toBeDefined();
    await expect(
      botPool.query(
        "DELETE FROM cup_ceremonial_dm_results WHERE competition_id = $1",
        [competitionId],
      ),
    ).rejects.toThrow(/permission denied/i);
  });
});
