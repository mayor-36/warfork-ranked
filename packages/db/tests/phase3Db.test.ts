import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { and, eq, gt, sql } from "drizzle-orm";
import {
  DISCORD_LINK_TOKEN_TTL_MS,
  generateDiscordLinkCode,
  hashDiscordLinkCode,
  MATCH_REVIEW_DAILY_CAP,
} from "@warfork-ranked/shared";
import {
  createDbClient,
  discordLinks,
  discordLinkTokens,
  ensureAdminWebRole,
  ensurePlayerWebRole,
  ensureReadOnlyWebRole,
  matches,
  matchReviewFlags,
  playerBans,
  players,
  redeemDiscordLinkToken,
  runMigrations,
  servers,
  unlinkDiscordAccountByDiscordId,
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

describePg("Phase 3 PostgreSQL role isolation, Discord redemption & match flags", () => {
  let ownerPool: Pool;
  let ownerDb: Database;
  let webPool: Pool;
  let playerPool: Pool;
  let adminPool: Pool;
  let sampleMatchId = 0;

  const STEAM_A = "76561198100000001";
  const STEAM_B = "76561198100000002";
  const STEAM_BANNED = "76561198100000003";
  const DISCORD_1 = "123456789012345678";
  const DISCORD_2 = "223456789012345678";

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

    const ownerClient = createDbClient(TEST_DATABASE_URL);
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

    const now = new Date();
    const [srv] = await ownerDb
      .insert(servers)
      .values({
        slug: "test-eu-1",
        name: "Test EU 1",
        host: "127.0.0.1",
        region: "eu-west",
      })
      .onConflictDoNothing()
      .returning({ id: servers.id });

    const serverId =
      srv?.id ??
      (
        await ownerDb
          .select({ id: servers.id })
          .from(servers)
          .where(eq(servers.slug, "test-eu-1"))
          .limit(1)
      )[0]!.id;

    await ownerDb
      .insert(players)
      .values({
        steamId: STEAM_A,
        latestName: "PlayerA",
        latestNameRaw: "PlayerA",
        firstSeenAt: now,
        lastSeenAt: now,
      })
      .onConflictDoNothing();

    const [m] = await ownerDb
      .insert(matches)
      .values({
        matchUuid: `test-phase3-${Date.now()}`,
        serverId,
        region: "eu-west",
        gametype: "duel",
        gametypeVariant: "duel_ranked",
        mapName: "wfdm12",
        startedAt: now,
        endedAt: now,
        durationSeconds: 600,
        rawJson: {} as never,
      })
      .returning({ id: matches.id });
    sampleMatchId = m!.id;
  }, 30_000);

  afterAll(async () => {
    await Promise.all([
      webPool?.end(),
      playerPool?.end(),
      adminPool?.end(),
      ownerPool?.end(),
    ]);
  });

  it("enforces three-tier PostgreSQL role boundaries on Phase 3 tables", async () => {
    // 1. warfork_web: can SELECT player_profiles, denied on private tables & writes
    await expect(
      webPool.query("SELECT * FROM player_profiles LIMIT 1"),
    ).resolves.toBeDefined();
    await expect(
      webPool.query("SELECT * FROM match_review_flags LIMIT 1"),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      webPool.query("SELECT * FROM discord_link_tokens LIMIT 1"),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      webPool.query("SELECT * FROM discord_links LIMIT 1"),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      webPool.query(
        "INSERT INTO player_profiles (steam_id) VALUES ($1)",
        [STEAM_B],
      ),
    ).rejects.toThrow(/permission denied/i);

    // 2. warfork_player: scoped writes only
    await expect(
      playerPool.query(
        "INSERT INTO player_profiles (steam_id, country_code) VALUES ($1, 'US') ON CONFLICT (steam_id) DO UPDATE SET country_code = 'DE'",
        [STEAM_B],
      ),
    ).resolves.toBeDefined();

    // Denied UPDATE on players
    await expect(
      playerPool.query(
        "UPDATE players SET latest_name = 'hacked' WHERE steam_id = $1",
        [STEAM_A],
      ),
    ).rejects.toThrow(/permission denied/i);

    // Allowed INSERT/SELECT on match_review_flags, denied UPDATE/DELETE
    await expect(
      playerPool.query(
        "INSERT INTO match_review_flags (match_id, reporter_steam_id, reason) VALUES ($1, $2, 'other')",
        [sampleMatchId, STEAM_B],
      ),
    ).resolves.toBeDefined();
    await expect(
      playerPool.query(
        "UPDATE match_review_flags SET status = 'resolved' WHERE match_id = $1",
        [sampleMatchId],
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      playerPool.query(
        "DELETE FROM match_review_flags WHERE match_id = $1",
        [sampleMatchId],
      ),
    ).rejects.toThrow(/permission denied/i);

    // Denied INSERT into discord_links (bot/owner only)
    await expect(
      playerPool.query(
        "INSERT INTO discord_links (steam_id, discord_user_id) VALUES ($1, $2)",
        [STEAM_B, DISCORD_2],
      ),
    ).rejects.toThrow(/permission denied/i);

    // 3. warfork_admin: can UPDATE match_review_flags & player_profiles, denied UPDATE on players
    await expect(
      adminPool.query(
        "UPDATE match_review_flags SET status = 'resolved', resolution_note = 'ok' WHERE match_id = $1 AND reporter_steam_id = $2",
        [sampleMatchId, STEAM_B],
      ),
    ).resolves.toBeDefined();
    await expect(
      adminPool.query(
        "UPDATE players SET latest_name = 'hacked' WHERE steam_id = $1",
        [STEAM_A],
      ),
    ).rejects.toThrow(/permission denied/i);
  });

  it("enforces match_review_flags uniqueness and 24h cap query", async () => {
    // Duplicate (match_id, reporter_steam_id) rejected by unique index
    await expect(
      ownerDb.insert(matchReviewFlags).values({
        matchId: sampleMatchId,
        reporterSteamId: STEAM_B,
        reason: "bugged_match",
      }),
    ).rejects.toThrow();

    const [{ total }] = await ownerDb
      .select({ total: sql<number>`count(*)::int` })
      .from(matchReviewFlags)
      .where(
        and(
          eq(matchReviewFlags.reporterSteamId, STEAM_B),
          gt(matchReviewFlags.createdAt, sql`now() - interval '24 hours'`),
        ),
      );
    expect(total).toBeGreaterThanOrEqual(1);
    expect(total).toBeLessThan(MATCH_REVIEW_DAILY_CAP);
  });

  it("enforces transactional Discord 1:1 redemption, replay, expiry, and ban rejection", async () => {
    const now = new Date();
    const future = new Date(now.getTime() + DISCORD_LINK_TOKEN_TTL_MS);
    const past = new Date(now.getTime() - 60_000);

    // 1. Valid redemption for unplayed Steam account (STEAM_B)
    const code1 = generateDiscordLinkCode();
    await ownerDb.insert(discordLinkTokens).values({
      tokenHash: hashDiscordLinkCode(code1),
      steamId: STEAM_B,
      expiresAt: future,
    });

    const okRes = await redeemDiscordLinkToken(ownerDb, {
      rawCode: code1.toLowerCase(),
      discordUserId: DISCORD_1,
      discordUsername: "player_b",
      now,
    });
    expect(okRes).toEqual({
      ok: true,
      steamId: STEAM_B,
      discordUserId: DISCORD_1,
      discordUsername: "player_b",
    });

    // 2. Replay rejected
    const replayRes = await redeemDiscordLinkToken(ownerDb, {
      rawCode: code1,
      discordUserId: DISCORD_2,
      now,
    });
    expect(replayRes).toEqual({ ok: false, reason: "already_used" });

    // 3. Expired token rejected
    const expiredCode = generateDiscordLinkCode();
    await ownerDb.insert(discordLinkTokens).values({
      tokenHash: hashDiscordLinkCode(expiredCode),
      steamId: STEAM_A,
      expiresAt: past,
    });
    const expRes = await redeemDiscordLinkToken(ownerDb, {
      rawCode: expiredCode,
      discordUserId: DISCORD_2,
      now,
    });
    expect(expRes).toEqual({ ok: false, reason: "expired" });

    // 4. Strict 1:1: same Discord ID cannot link a second Steam account
    const codeForA = generateDiscordLinkCode();
    await ownerDb.insert(discordLinkTokens).values({
      tokenHash: hashDiscordLinkCode(codeForA),
      steamId: STEAM_A,
      expiresAt: future,
    });
    const dupDiscordRes = await redeemDiscordLinkToken(ownerDb, {
      rawCode: codeForA,
      discordUserId: DISCORD_1,
      now,
    });
    expect(dupDiscordRes).toEqual({
      ok: false,
      reason: "discord_already_linked",
    });

    // 5. Strict 1:1: same Steam ID cannot link a second Discord account
    const codeForB2 = generateDiscordLinkCode();
    await ownerDb.insert(discordLinkTokens).values({
      tokenHash: hashDiscordLinkCode(codeForB2),
      steamId: STEAM_B,
      expiresAt: future,
    });
    const dupSteamRes = await redeemDiscordLinkToken(ownerDb, {
      rawCode: codeForB2,
      discordUserId: DISCORD_2,
      now,
    });
    expect(dupSteamRes).toEqual({ ok: false, reason: "steam_already_linked" });

    // 6. Banned Steam account rejected
    await ownerDb.insert(playerBans).values({
      steamId: STEAM_BANNED,
      createdBySteamId: STEAM_A,
      reason: "test ban",
    });
    const bannedCode = generateDiscordLinkCode();
    await ownerDb.insert(discordLinkTokens).values({
      tokenHash: hashDiscordLinkCode(bannedCode),
      steamId: STEAM_BANNED,
      expiresAt: future,
    });
    const bannedRes = await redeemDiscordLinkToken(ownerDb, {
      rawCode: bannedCode,
      discordUserId: DISCORD_2,
      now,
    });
    expect(bannedRes).toEqual({ ok: false, reason: "banned" });

    // 7. Unlink by Discord ID removes binding cleanly
    const unlinkedSteam = await unlinkDiscordAccountByDiscordId(
      ownerDb,
      DISCORD_1,
    );
    expect(unlinkedSteam).toBe(STEAM_B);
    const remaining = await ownerDb
      .select()
      .from(discordLinks)
      .where(eq(discordLinks.steamId, STEAM_B));
    expect(remaining).toHaveLength(0);
  });
});
