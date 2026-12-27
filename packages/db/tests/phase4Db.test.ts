import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { eq } from "drizzle-orm";
import {
  createDb,
  ensureAdminWebRole,
  ensureBotRole,
  ensurePlayerWebRole,
  ensureReadOnlyWebRole,
  ensureWorkerRole,
  pickupQueueEntries,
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

describePg("Phase 4 PostgreSQL schema & four-tier role isolation", () => {
  let ownerPool: Pool;
  let ownerDb: Database;
  let webPool: Pool;
  let playerPool: Pool;
  let adminPool: Pool;
  let botPool: Pool;
  let workerPool: Pool;

  const STEAM_1 = "76561198200000001";
  const DISCORD_1 = "323456789012345678";
  const SERVER_DISCORD = "423456789012345678";
  const CHANNEL_DISCORD = "523456789012345678";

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
    workerPool = new Pool({
      connectionString: buildRoleUrl(
        TEST_DATABASE_URL,
        "warfork_worker",
        "test_worker_password_123",
      ),
    });

    await ownerDb
      .insert(servers)
      .values({
        slug: "test-p4-eu-1",
        name: "Test Phase 4 EU 1",
        host: "127.0.0.1",
        region: "eu-west",
      })
      .onConflictDoNothing();
  }, 30_000);

  afterAll(async () => {
    await ownerDb
      .delete(pickupQueueEntries)
      .where(eq(pickupQueueEntries.discordUserId, DISCORD_1))
      .catch(() => {});
    await Promise.all([
      webPool?.end(),
      playerPool?.end(),
      adminPool?.end(),
      botPool?.end(),
      workerPool?.end(),
      ownerPool?.end(),
    ]);
  });

  it("enforces pickup_queue_entries_unique_member_uidx with NULL mappool_slug and allows multi-queue", async () => {
    const expiresAt = new Date(Date.now() + 60 * 60_000);

    await ownerDb.insert(pickupQueueEntries).values({
      poolScope: "global",
      gametype: "duel",
      region: "eu-west",
      mappoolSlug: null,
      discordUserId: DISCORD_1,
      steamId: STEAM_1,
      originServerId: SERVER_DISCORD,
      originChannelId: CHANNEL_DISCORD,
      expiresAt,
    });

    // Duplicate NULL mappool_slug for same user/bucket must fail
    await expect(
      ownerDb.insert(pickupQueueEntries).values({
        poolScope: "global",
        gametype: "duel",
        region: "eu-west",
        mappoolSlug: null,
        discordUserId: DISCORD_1,
        steamId: STEAM_1,
        originServerId: SERVER_DISCORD,
        originChannelId: CHANNEL_DISCORD,
        expiresAt,
      }),
    ).rejects.toThrow();

    // Simultaneous queue in a named cup mappool must succeed
    await expect(
      ownerDb.insert(pickupQueueEntries).values({
        poolScope: "global",
        gametype: "duel",
        region: "eu-west",
        mappoolSlug: "wintercup",
        discordUserId: DISCORD_1,
        steamId: STEAM_1,
        originServerId: SERVER_DISCORD,
        originChannelId: CHANNEL_DISCORD,
        expiresAt,
      }),
    ).resolves.toBeDefined();
  });

  it("enforces four-tier PostgreSQL role boundaries on Phase 4 tables", async () => {
    const operationalTables = [
      "discord_server_configs",
      "discord_channel_configs",
      "pickup_community_servers",
      "pickup_user_prefs",
      "pickup_queue_entries",
      "pickup_matches",
      "pickup_match_players",
      "pickup_active_players",
      "discord_feed_deliveries",
    ];

    // 1. warfork_web: SELECT pickup_mappools allowed; operational tables & writes denied
    await expect(
      webPool.query("SELECT * FROM pickup_mappools LIMIT 1"),
    ).resolves.toBeDefined();
    await expect(
      webPool.query(
        "INSERT INTO pickup_mappools (slug, display_name, map_slugs) VALUES ('webtest', 'Web', ARRAY['wfdm12'])",
      ),
    ).rejects.toThrow(/permission denied/i);
    for (const tbl of operationalTables) {
      await expect(
        webPool.query(`SELECT * FROM ${tbl} LIMIT 1`),
      ).rejects.toThrow(/permission denied/i);
    }

    // 2. warfork_player: SELECT pickup_mappools allowed; operational tables & writes denied
    await expect(
      playerPool.query("SELECT * FROM pickup_mappools LIMIT 1"),
    ).resolves.toBeDefined();
    for (const tbl of operationalTables) {
      await expect(
        playerPool.query(`SELECT * FROM ${tbl} LIMIT 1`),
      ).rejects.toThrow(/permission denied/i);
    }

    // 3. warfork_admin: CRUD on pickup_mappools and pickup_community_servers allowed
    await expect(
      adminPool.query(
        "INSERT INTO pickup_mappools (slug, display_name, map_slugs) VALUES ('admintest', 'Admin Cup', ARRAY['wfdm12']) ON CONFLICT (slug) DO UPDATE SET display_name = 'Admin Cup 2'",
      ),
    ).resolves.toBeDefined();
    await expect(
      adminPool.query("DELETE FROM pickup_mappools WHERE slug = 'admintest'"),
    ).resolves.toBeDefined();
    await expect(
      adminPool.query(
        "INSERT INTO pickup_community_servers (gametype, host, udp_port, location_label, sort_order) VALUES ('unranked-duel', '5.78.129.99', 44499, 'Test', 99)",
      ),
    ).resolves.toBeDefined();
    await expect(
      adminPool.query(
        "DELETE FROM pickup_community_servers WHERE host = '5.78.129.99' AND udp_port = 44499",
      ),
    ).resolves.toBeDefined();

    // 3b. warfork_worker: SELECT on pickup_community_servers allowed, INSERT denied
    await expect(
      workerPool.query("SELECT id, host, udp_port FROM pickup_community_servers LIMIT 1"),
    ).resolves.toBeDefined();
    await expect(
      workerPool.query(
        "INSERT INTO pickup_community_servers (gametype, host, udp_port, location_label) VALUES ('unranked-duel', '5.78.129.98', 44498, 'Denied')",
      ),
    ).rejects.toThrow(/permission denied/i);

    // 4. warfork_bot: allowed reads, bot CRUD, audit INSERT; denied sensitive tables & worker writes
    await expect(
      botPool.query(
        "SELECT gametype, COUNT(*)::int AS cnt FROM pickup_community_servers GROUP BY gametype ORDER BY gametype",
      ),
    ).resolves.toMatchObject({
      rows: [
        { gametype: "unranked-bomb", cnt: 7 },
        { gametype: "unranked-duel", cnt: 7 },
      ],
    });
    await expect(
      botPool.query("SELECT * FROM players LIMIT 1"),
    ).resolves.toBeDefined();
    await expect(
      botPool.query("SELECT * FROM admin_users LIMIT 1"),
    ).resolves.toBeDefined();
    await expect(
      botPool.query("SELECT * FROM discord_link_tokens LIMIT 1"),
    ).resolves.toBeDefined();
    await expect(
      botPool.query(
        "INSERT INTO discord_server_configs (discord_server_id) VALUES ($1) ON CONFLICT (discord_server_id) DO UPDATE SET default_scope = 'global'",
        [SERVER_DISCORD],
      ),
    ).resolves.toBeDefined();
    await expect(
      botPool.query(
        "DELETE FROM discord_server_configs WHERE discord_server_id = $1",
        [SERVER_DISCORD],
      ),
    ).resolves.toBeDefined();
    await expect(
      botPool.query(
        "INSERT INTO admin_audit_logs (actor_steam_id, actor_role, action, target_type, target_id) VALUES ($1, 'admin', 'mappool.create', 'pickup_mappool', 'test')",
        [STEAM_1],
      ),
    ).resolves.toBeDefined();

    // warfork_bot denied on restricted tables
    const botDeniedSelectTables = [
      "admin_sessions",
      "player_sessions",
      "moderation_events",
      "r2_usage_snapshots",
      "clip_permissions",
      "clips",
      "match_review_flags",
      "admin_jobs",
    ];
    for (const tbl of botDeniedSelectTables) {
      await expect(
        botPool.query(`SELECT * FROM ${tbl} LIMIT 1`),
      ).rejects.toThrow(/permission denied/i);
    }

    // warfork_bot allowed safe server columns, denied RCON/SFTP/API secret columns
    await expect(
      botPool.query(
        "SELECT id, slug, name, host, udp_port, region FROM servers LIMIT 1",
      ),
    ).resolves.toBeDefined();
    await expect(
      botPool.query("SELECT rcon_password_enc FROM servers LIMIT 1"),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      botPool.query("SELECT api_token_hash FROM servers LIMIT 1"),
    ).rejects.toThrow(/permission denied/i);

    // warfork_bot denied INSERT on discord_link_tokens & UPDATE on worker-owned tables
    await expect(
      botPool.query(
        "INSERT INTO discord_link_tokens (token_hash, steam_id, expires_at) VALUES ('a', $1, NOW())",
        [STEAM_1],
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      botPool.query(
        "UPDATE servers SET name = 'hacked' WHERE slug = 'test-p4-eu-1'",
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      botPool.query(
        "UPDATE players SET latest_name = 'hacked' WHERE steam_id = $1",
        [STEAM_1],
      ),
    ).rejects.toThrow(/permission denied/i);
  });
});
