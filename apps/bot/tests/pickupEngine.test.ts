import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import {
  adminAuditLogs,
  createDb,
  discordLinks,
  maps,
  pickupActivePlayers,
  pickupMappools,
  pickupMatches,
  pickupQueueEntries,
  pickupUserPrefs,
  playerBans,
  runMigrations,
  seedDatabase,
  type Database,
} from "@warfork-ranked/db";
import {
  cancelCheckIn,
  computePoolScope,
  confirmCheckInReady,
  evaluateSmartReadyCheck,
  forceCancelPickup,
  FRESH_READY_WINDOW_MS,
  joinQueue,
  normalizeChannelAllowedGametypes,
  selectNextRerollMap,
  sweepExpiredPickups,
  toggleMapRerollVote,
  updateUserAutoReady,
  voteCancelPickup,
} from "../src/services/pickupEngine.js";
import {
  checkLinkRateLimit,
  clearLinkFailures,
  recordLinkFailure,
  resetLinkRateLimitForTests,
} from "../src/handlers/linkCommands.js";
import { createJsonLogger, serializeError } from "../src/logger.js";
import {
  captureDiscordDisplayName,
  resolveBotPlayerNames,
  sanitizeDiscordDisplayNameSync,
} from "../src/services/playerContext.js";

describe("Pickup engine pure state machine helpers", () => {
  it("evaluates Smart Ready Check freshness (<=2m) and /auto_ready", () => {
    const t0 = new Date("2026-12-23T04:00:00Z");

    // Waiting player joined 90s ago, auto_ready off -> immediate start
    expect(
      evaluateSmartReadyCheck({
        waitingJoinedAt: t0,
        waitingAutoReady: false,
        now: new Date(t0.getTime() + 90_000),
      }),
    ).toEqual({
      waitingReady: true,
      joiningReady: true,
      immediateStart: true,
    });

    // Exactly at 2m boundary -> immediate start
    expect(
      evaluateSmartReadyCheck({
        waitingJoinedAt: t0,
        waitingAutoReady: false,
        now: new Date(t0.getTime() + FRESH_READY_WINDOW_MS),
      }).immediateStart,
    ).toBe(true);

    // Waiting player joined 3m ago, auto_ready off -> 60s check-in
    expect(
      evaluateSmartReadyCheck({
        waitingJoinedAt: t0,
        waitingAutoReady: false,
        now: new Date(t0.getTime() + FRESH_READY_WINDOW_MS + 1_000),
      }),
    ).toEqual({
      waitingReady: false,
      joiningReady: true,
      immediateStart: false,
    });

    // Waiting player joined 10m ago, auto_ready ON -> immediate start
    expect(
      evaluateSmartReadyCheck({
        waitingJoinedAt: t0,
        waitingAutoReady: true,
        now: new Date(t0.getTime() + 10 * 60_000),
      }).immediateStart,
    ).toBe(true);
  });

  it("enforces Mutual Map Reroll cap min(2, pool.length - 1) and excludes prior rolls", () => {
    // 1-map pool -> 0 rerolls allowed
    expect(
      selectNextRerollMap({
        candidateSlugs: ["wfdm12"],
        currentMapSlug: "wfdm12",
        excludedMapSlugs: [],
        rerollCount: 0,
      }),
    ).toEqual({
      ok: false,
      code: "reroll_limit_reached",
      maxRerolls: 0,
    });

    // 2-map pool -> max 1 reroll, excludes current map
    const first = selectNextRerollMap({
      candidateSlugs: ["wfdm12", "wfdm2"],
      currentMapSlug: "wfdm12",
      excludedMapSlugs: [],
      rerollCount: 0,
      randomIntFn: () => 0,
    });
    expect(first).toEqual({
      ok: true,
      nextMapSlug: "wfdm2",
      nextExcluded: ["wfdm12"],
      nextRerollCount: 1,
      maxRerolls: 1,
    });

    // Second reroll on 2-map pool -> blocked
    expect(
      selectNextRerollMap({
        candidateSlugs: ["wfdm12", "wfdm2"],
        currentMapSlug: "wfdm2",
        excludedMapSlugs: ["wfdm12"],
        rerollCount: 1,
      }),
    ).toEqual({
      ok: false,
      code: "reroll_limit_reached",
      maxRerolls: 1,
    });

    // 4-map pool -> max 2 rerolls, excludes all previously rolled maps
    const r2 = selectNextRerollMap({
      candidateSlugs: ["wfdm1", "wfdm2", "wfdm3", "wfdm4"],
      currentMapSlug: "wfdm2",
      excludedMapSlugs: ["wfdm1"],
      rerollCount: 1,
      randomIntFn: () => 0,
    });
    expect(r2).toEqual({
      ok: true,
      nextMapSlug: "wfdm3",
      nextExcluded: ["wfdm1", "wfdm2"],
      nextRerollCount: 2,
      maxRerolls: 2,
    });
  });

  it("computes poolScope for global vs private channels", () => {
    expect(computePoolScope("global", "999")).toBe("global");
    expect(computePoolScope(null, "999")).toBe("global");
    expect(computePoolScope("private", "999")).toBe("999");
  });

  it("resolves player names with obscure_name > preferred_name > latest_name, slur redaction, and 0-match fallback", () => {
    const slurRules = [
      {
        id: 1,
        term: "badword",
        normalizedTerm: "badword",
        matchMode: "substring" as const,
        category: "custom",
        isActive: true,
      },
    ];

    // Obscure overrides everything
    expect(
      resolveBotPlayerNames({
        player: { latestNameRaw: "RawName", latestName: "RawName" },
        profile: {
          preferredNameRaw: "PrefName",
          preferredNameClean: "PrefName",
        },
        moderation: { obscureName: true, displayNameOverride: "HiddenPlayer" },
        slurRules,
        slurAllowlist: [],
      }).displayName,
    ).toBe("HiddenPlayer");

    // Preferred name overrides latestName and escapes Discord markdown
    const pref = resolveBotPlayerNames({
      player: { latestNameRaw: "OldName", latestName: "OldName" },
      profile: {
        preferredNameRaw: "^2*Cool_Name*;quit",
        preferredNameClean: "*Cool_Name*;quit",
      },
      moderation: null,
      slurRules,
      slurAllowlist: [],
    });
    expect(pref.escapedDisplayName).toBe("\\*Cool\\_Name\\*;quit");
    expect(pref.rconName).not.toContain(";");

    // 0-match unplayed account falls back to Discord username & redacts slurs
    expect(
      resolveBotPlayerNames({
        player: null,
        profile: null,
        moderation: null,
        discordUsername: "my_badword_user",
        slurRules,
        slurAllowlist: [],
      }).displayName,
    ).toBe("[Redacted]");
  });

  it("redacts sensitive keys, DB credentials, and Drizzle params in bot logger", () => {
    const lines: string[] = [];
    const logger = createJsonLogger({
      writeStdout: (line) => lines.push(line),
      writeStderr: (line) => lines.push(line),
    });

    logger.error("test_event", {
      tokenHash: "secret_hash",
      password: "pw",
      params: ["secret_param"],
      nested: { authorization: "Bearer abc123" },
      error: serializeError(
        new Error(
          "Failed query: postgres://warfork_bot:supersecret@postgres:5432/db\nparams: secret1, secret2",
        ),
      ),
    });

    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed.tokenHash).toBe("[REDACTED]");
    expect(parsed.password).toBe("[REDACTED]");
    expect(parsed.params).toBe("[REDACTED]");
    expect((parsed.nested as Record<string, unknown>).authorization).toBe(
      "[REDACTED]",
    );
    const errMsg = (parsed.error as { message: string }).message;
    expect(errMsg).not.toContain("supersecret");
    expect(errMsg).not.toContain("secret1");
  });

  it("rate-limits repeated failed /link attempts per Discord user", () => {
    resetLinkRateLimitForTests();
    const uid = "user_rate_test";
    const t0 = 1_000_000;
    for (let i = 0; i < 5; i++) {
      expect(checkLinkRateLimit(uid, t0 + i * 1000).allowed).toBe(true);
      recordLinkFailure(uid, t0 + i * 1000);
    }
    const blocked = checkLinkRateLimit(uid, t0 + 6000);
    expect(blocked.allowed).toBe(false);
    clearLinkFailures(uid);
    expect(checkLinkRateLimit(uid, t0 + 7000).allowed).toBe(true);
  });

  it("enforces cross-guild display name privacy, slur sanitization, and allowed_gametypes normalization (Phase 4B)", () => {
    // Global scope must never leak guild-specific nickname
    expect(
      captureDiscordDisplayName({
        scopeLabel: "global",
        username: "alice_user",
        globalName: "Alice Global",
        memberDisplayName: "Secret Guild Nick",
      }),
    ).toBe("Alice Global");

    // Private scope prefers guild-specific nickname
    expect(
      captureDiscordDisplayName({
        scopeLabel: "private",
        username: "alice_user",
        globalName: "Alice Global",
        memberDisplayName: "Guild Nick",
      }),
    ).toBe("Guild Nick");

    // Slur filtering + markdown escaping on Discord display names
    const slurCtx = {
      rules: [
        {
          id: 1,
          term: "badword",
          normalizedTerm: "badword",
          matchMode: "substring" as const,
          category: "custom",
          isActive: true,
        },
      ],
      allowlist: [],
    };
    expect(sanitizeDiscordDisplayNameSync("my_badword_nick", slurCtx).displayName).toBe(
      "[Redacted]",
    );
    expect(
      sanitizeDiscordDisplayNameSync("*Star_Player*", slurCtx).escapedDisplayName,
    ).toBe("\\*Star\\_Player\\*");

    // allowed_gametypes normalization defaults to ['duel'] and dedupes invalid values
    expect(normalizeChannelAllowedGametypes(null)).toEqual(["duel"]);
    expect(normalizeChannelAllowedGametypes([])).toEqual(["duel"]);
    expect(
      normalizeChannelAllowedGametypes(["unranked-bomb", "invalid", "unranked-bomb"]),
    ).toEqual(["unranked-bomb"]);
  });
});

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";
const describePg = TEST_DATABASE_URL ? describe : describe.skip;

describePg("Pickup engine PostgreSQL integration", () => {
  let db: Database;
  let closeDb: () => Promise<void>;

  const STEAM_A = "76561198300000001";
  const STEAM_B = "76561198300000002";
  const STEAM_STAFF = "76561198300000099";
  const DISCORD_A = "700000000000000001";
  const DISCORD_B = "700000000000000002";
  const GUILD_1 = "800000000000000001";
  const CHANNEL_1 = "900000000000000001";
  const CHANNEL_2 = "900000000000000002";

  beforeAll(async () => {
    await runMigrations(TEST_DATABASE_URL);
    await seedDatabase(TEST_DATABASE_URL);
    const conn = createDb(TEST_DATABASE_URL);
    db = conn.db;
    closeDb = conn.close;

    await db
      .insert(discordLinks)
      .values([
        {
          steamId: STEAM_A,
          discordUserId: DISCORD_A,
          discordUsername: "PlayerA",
        },
        {
          steamId: STEAM_B,
          discordUserId: DISCORD_B,
          discordUsername: "PlayerB",
        },
      ])
      .onConflictDoNothing();

    await db
      .insert(pickupMappools)
      .values({
        slug: "testcup",
        displayName: "Test Cup",
        gametype: "duel",
        mapSlugs: ["wfdm12", "wfdm2", "wfdm6"],
        isActive: true,
      })
      .onConflictDoNothing();
  }, 30_000);

  afterAll(async () => {
    await db
      .delete(pickupQueueEntries)
      .where(inArray(pickupQueueEntries.discordUserId, [DISCORD_A, DISCORD_B]))
      .catch(() => {});
    await db
      .delete(pickupUserPrefs)
      .where(inArray(pickupUserPrefs.discordUserId, [DISCORD_A, DISCORD_B]))
      .catch(() => {});
    await db
      .delete(pickupMappools)
      .where(eq(pickupMappools.slug, "testcup"))
      .catch(() => {});
    await db
      .delete(discordLinks)
      .where(inArray(discordLinks.discordUserId, [DISCORD_A, DISCORD_B]))
      .catch(() => {});
    await closeDb?.();
  });

  it("supports multi-queue, Smart Ready Check timeout with zero cooldown, reroll, cancel, and staff force-cancel", async () => {
    const t0 = new Date("2026-12-23T05:00:00Z");

    // Player A joins both default EU and EU testcup
    const q1 = await joinQueue(db, {
      discordUserId: DISCORD_A,
      guildId: GUILD_1,
      channelId: CHANNEL_1,
      poolScope: "global",
      region: "eu-west",
      mappoolSlug: null,
      now: t0,
    });
    expect(q1.ok && q1.outcome === "queued").toBe(true);

    const q2 = await joinQueue(db, {
      discordUserId: DISCORD_A,
      guildId: GUILD_1,
      channelId: CHANNEL_1,
      poolScope: "global",
      region: "eu-west",
      mappoolSlug: "testcup",
      now: t0,
    });
    expect(q2.ok && q2.outcome === "queued").toBe(true);

    // 3 minutes later, Player B joins EU testcup -> check_in triggered, both removed from all queues
    const t3m = new Date(t0.getTime() + 3 * 60_000);
    const pop = await joinQueue(db, {
      discordUserId: DISCORD_B,
      guildId: GUILD_1,
      channelId: CHANNEL_2,
      poolScope: "global",
      region: "eu-west",
      mappoolSlug: "testcup",
      now: t3m,
    });
    expect(pop.ok && pop.outcome === "check_in").toBe(true);
    if (!pop.ok || pop.outcome !== "check_in") return;

    const remainingQueues = await db
      .select()
      .from(pickupQueueEntries)
      .where(inArray(pickupQueueEntries.discordUserId, [DISCORD_A, DISCORD_B]));
    expect(remainingQueues).toHaveLength(0);

    // Timeout check-in -> Player A dropped (zero cooldown), Player B restored to queue
    const timeoutRes = await cancelCheckIn(db, pop.pickup.id, {
      reason: "check_in_timeout",
      now: new Date(t3m.getTime() + 61_000),
    });
    expect(timeoutRes.ok).toBe(true);
    if (!timeoutRes.ok) return;
    expect(timeoutRes.droppedPlayers.map((p) => p.discordUserId)).toEqual([
      DISCORD_A,
    ]);
    expect(timeoutRes.restoredPlayers.map((p) => p.discordUserId)).toEqual([
      DISCORD_B,
    ]);

    // Enable auto_ready on Player B and immediately re-join with Player A (zero cooldown) -> instant active pop!
    await updateUserAutoReady(db, DISCORD_B, true);
    const instant = await joinQueue(db, {
      discordUserId: DISCORD_A,
      guildId: GUILD_1,
      channelId: CHANNEL_1,
      poolScope: "global",
      region: "eu-west",
      mappoolSlug: "testcup",
      now: new Date(t3m.getTime() + 5 * 60_000),
      randomIntFn: () => 0,
    });
    expect(instant.ok && instant.outcome === "started").toBe(true);
    if (!instant.ok || instant.outcome !== "started") return;

    // Mutual map reroll (1/2 then 2/2)
    const rr1 = await toggleMapRerollVote(db, instant.pickup.id, DISCORD_A);
    expect(rr1.ok && !rr1.rerolled && rr1.votes === 1).toBe(true);

    const rr2 = await toggleMapRerollVote(db, instant.pickup.id, DISCORD_B, {
      randomIntFn: () => 0,
    });
    expect(rr2.ok && rr2.rerolled && rr2.rerollCount === 1).toBe(true);

    // Mutual cancel (1/2 then 2/2)
    const c1 = await voteCancelPickup(db, {
      discordUserId: DISCORD_A,
      pickupId: instant.pickup.id,
      mode: "set",
    });
    expect(c1.ok && !c1.cancelled && c1.votes === 1).toBe(true);

    const c2 = await voteCancelPickup(db, {
      discordUserId: DISCORD_B,
      pickupId: instant.pickup.id,
      mode: "set",
    });
    expect(c2.ok && c2.cancelled && c2.reason === "mutual_cancel").toBe(true);

    // Start another match and test staff force-cancel + audit log
    const activeDuelMaps = await db.select({ slug: maps.slug }).from(maps).limit(1);
    expect(activeDuelMaps.length).toBeGreaterThan(0);

    await joinQueue(db, {
      discordUserId: DISCORD_A,
      guildId: GUILD_1,
      channelId: CHANNEL_1,
      poolScope: "global",
      region: "eu-west",
      mappoolSlug: null,
      now: t0,
    });
    const started2 = await joinQueue(db, {
      discordUserId: DISCORD_B,
      guildId: GUILD_1,
      channelId: CHANNEL_2,
      poolScope: "global",
      region: "eu-west",
      mappoolSlug: null,
      now: new Date(t0.getTime() + 10_000),
    });
    expect(started2.ok && started2.outcome === "started").toBe(true);
    if (!started2.ok || started2.outcome !== "started") return;

    const fc = await forceCancelPickup(db, {
      pickupId: started2.pickup.id,
      actorSteamId: STEAM_STAFF,
      actorRole: "owner",
      reason: "integration test",
      discordUserId: DISCORD_A,
      discordServerId: GUILD_1,
    });
    expect(fc.ok && fc.pickup.cancelReason === "staff_cancel").toBe(true);

    const audits = await db
      .select()
      .from(adminAuditLogs)
      .where(eq(adminAuditLogs.targetId, String(started2.pickup.id)));
    expect(audits.some((a) => a.action === "pickup.force_cancel")).toBe(true);

    // Verify sweeper expires active matches after 45m
    await joinQueue(db, {
      discordUserId: DISCORD_A,
      guildId: GUILD_1,
      channelId: CHANNEL_1,
      poolScope: "global",
      region: "eu-west",
      mappoolSlug: null,
      now: t0,
    });
    const started3 = await joinQueue(db, {
      discordUserId: DISCORD_B,
      guildId: GUILD_1,
      channelId: CHANNEL_2,
      poolScope: "global",
      region: "eu-west",
      mappoolSlug: null,
      now: new Date(t0.getTime() + 10_000),
    });
    expect(started3.ok && started3.outcome === "started").toBe(true);
    if (!started3.ok || started3.outcome !== "started") return;

    const sweepRes = await sweepExpiredPickups(
      db,
      new Date(t0.getTime() + 50 * 60_000),
    );
    expect(
      sweepRes.expiredActivePickups.some(
        (item) => item.pickup.id === started3.pickup.id,
      ),
    ).toBe(true);

    // Clean up test matches
    await db
      .delete(pickupMatches)
      .where(
        inArray(pickupMatches.id, [
          pop.pickup.id,
          instant.pickup.id,
          started2.pickup.id,
          started3.pickup.id,
        ]),
      );

    // Keep confirmCheckInReady imported & verified
    expect(typeof confirmCheckInReady).toBe("function");
  });

  it("prevents double-pop under concurrent queue joins via advisory transaction lock", async () => {
    const t0 = new Date("2026-12-23T07:00:00Z");

    const [resA, resB] = await Promise.all([
      joinQueue(db, {
        discordUserId: DISCORD_A,
        guildId: GUILD_1,
        channelId: CHANNEL_1,
        poolScope: "global",
        region: "na-east",
        mappoolSlug: null,
        now: t0,
      }),
      joinQueue(db, {
        discordUserId: DISCORD_B,
        guildId: GUILD_1,
        channelId: CHANNEL_2,
        poolScope: "global",
        region: "na-east",
        mappoolSlug: null,
        now: t0,
      }),
    ]);

    expect(resA.ok).toBe(true);
    expect(resB.ok).toBe(true);
    if (!resA.ok || !resB.ok) return;

    const outcomes = [resA.outcome, resB.outcome].sort();
    expect(outcomes).toEqual(["queued", "started"]);

    const startedRes = resA.outcome === "started" ? resA : resB;
    if (startedRes.outcome === "started") {
      await db
        .delete(pickupMatches)
        .where(eq(pickupMatches.id, startedRes.pickup.id));
    }
  });

  it("prevents same-user double-join and cross-bucket races without 40P01 deadlocks (C1)", async () => {
    const STEAM_C = "76561198300000003";
    const DISCORD_C = "700000000000000003";
    await db
      .insert(discordLinks)
      .values({
        steamId: STEAM_C,
        discordUserId: DISCORD_C,
        discordUsername: "PlayerC",
      })
      .onConflictDoNothing();

    const createdIds: number[] = [];
    try {
      const t0 = new Date("2026-12-23T08:00:00Z");

      // (a) B and C wait in eu-west; A sends two concurrent joins into eu-west
      await joinQueue(db, {
        discordUserId: DISCORD_B,
        guildId: GUILD_1,
        channelId: CHANNEL_1,
        poolScope: "global",
        region: "eu-west",
        mappoolSlug: null,
        now: t0,
      });
      await joinQueue(db, {
        discordUserId: DISCORD_C,
        guildId: GUILD_1,
        channelId: CHANNEL_1,
        poolScope: "global",
        region: "na-east",
        mappoolSlug: null,
        now: t0,
      });

      const [r1, r2] = await Promise.all([
        joinQueue(db, {
          discordUserId: DISCORD_A,
          guildId: GUILD_1,
          channelId: CHANNEL_2,
          poolScope: "global",
          region: "eu-west",
          mappoolSlug: null,
          now: t0,
        }),
        joinQueue(db, {
          discordUserId: DISCORD_A,
          guildId: GUILD_1,
          channelId: CHANNEL_2,
          poolScope: "global",
          region: "na-east",
          mappoolSlug: null,
          now: t0,
        }),
      ]);

      const started = [r1, r2].filter(
        (r) => r.ok && (r.outcome === "started" || r.outcome === "check_in"),
      );
      expect(started).toHaveLength(1);
      const rejected = [r1, r2].filter(
        (r) => !r.ok && r.code === "already_in_match",
      );
      expect(rejected).toHaveLength(1);

      for (const s of started) {
        if (s.ok && (s.outcome === "started" || s.outcome === "check_in")) {
          createdIds.push(s.pickup.id);
        }
      }
    } finally {
      if (createdIds.length > 0) {
        await db
          .delete(pickupMatches)
          .where(inArray(pickupMatches.id, createdIds))
          .catch(() => {});
      }
      await db
        .delete(pickupQueueEntries)
        .where(
          inArray(pickupQueueEntries.discordUserId, [
            DISCORD_A,
            DISCORD_B,
            DISCORD_C,
          ]),
        )
        .catch(() => {});
      await db
        .delete(discordLinks)
        .where(eq(discordLinks.discordUserId, DISCORD_C))
        .catch(() => {});
    }
  });

  it("rejects late confirmCheckInReady after check_in_expires_at and restores original joined_at + repop on timeout (M7)", async () => {
    const STEAM_C = "76561198300000004";
    const DISCORD_C = "700000000000000004";
    await db
      .insert(discordLinks)
      .values({
        steamId: STEAM_C,
        discordUserId: DISCORD_C,
        discordUsername: "PlayerC2",
      })
      .onConflictDoNothing();

    const createdIds: number[] = [];
    try {
      await updateUserAutoReady(db, DISCORD_A, false);
      const t0 = new Date("2026-12-23T09:00:00Z");
      await joinQueue(db, {
        discordUserId: DISCORD_A,
        guildId: GUILD_1,
        channelId: CHANNEL_1,
        poolScope: "global",
        region: "eu-west",
        mappoolSlug: null,
        now: t0,
      });

      // 3 min later B joins -> check_in (A unready, B ready)
      const t3m = new Date(t0.getTime() + 3 * 60_000);
      const pop = await joinQueue(db, {
        discordUserId: DISCORD_B,
        guildId: GUILD_1,
        channelId: CHANNEL_2,
        poolScope: "global",
        region: "eu-west",
        mappoolSlug: null,
        now: t3m,
      });
      expect(pop.ok && pop.outcome === "check_in").toBe(true);
      if (!pop.ok || pop.outcome !== "check_in") return;
      createdIds.push(pop.pickup.id);

      // Late Ready after 65s must be rejected
      const late = await confirmCheckInReady(db, pop.pickup.id, DISCORD_A, {
        now: new Date(t3m.getTime() + 65_000),
      });
      expect(late).toEqual({ ok: false, code: "check_in_expired" });

      // While check-in is open, C queues into eu-west
      await joinQueue(db, {
        discordUserId: DISCORD_C,
        guildId: GUILD_1,
        channelId: CHANNEL_1,
        poolScope: "global",
        region: "eu-west",
        mappoolSlug: null,
        now: new Date(t3m.getTime() + 30_000),
      });

      // Check-in times out -> B is restored through locked join path and immediately pops with C!
      const timeout = await cancelCheckIn(db, pop.pickup.id, {
        reason: "check_in_timeout",
        now: new Date(t3m.getTime() + 65_000),
      });
      expect(timeout.ok).toBe(true);
      if (!timeout.ok) return;
      expect(timeout.repoppedPickups).toHaveLength(1);
      if (timeout.repoppedPickups[0]) {
        createdIds.push(timeout.repoppedPickups[0].pickup.id);
      }
    } finally {
      if (createdIds.length > 0) {
        await db
          .delete(pickupMatches)
          .where(inArray(pickupMatches.id, createdIds))
          .catch(() => {});
      }
      await db
        .delete(pickupQueueEntries)
        .where(
          inArray(pickupQueueEntries.discordUserId, [
            DISCORD_A,
            DISCORD_B,
            DISCORD_C,
          ]),
        )
        .catch(() => {});
      await db
        .delete(discordLinks)
        .where(eq(discordLinks.discordUserId, DISCORD_C))
        .catch(() => {});
    }
  });

  it("supports Phase 4B 2p Unranked Duel & 6p Unranked Bomb fills, mixed unlinked/linked/banned players, check-in restoration, and immediate completion with zero active locks", async () => {
    const UNLINKED = [
      "710000000000000001",
      "710000000000000002",
      "710000000000000003",
      "710000000000000004",
      "710000000000000005",
    ] as const;
    const DISCORD_BANNED = "710000000000000099";
    const STEAM_BANNED = "76561198300000098";
    const allTestDiscords = [...UNLINKED, DISCORD_A, DISCORD_B, DISCORD_BANNED];
    const createdMatchIds: number[] = [];

    await db
      .insert(discordLinks)
      .values({
        steamId: STEAM_BANNED,
        discordUserId: DISCORD_BANNED,
        discordUsername: "BannedUser",
      })
      .onConflictDoNothing();
    await db
      .insert(playerBans)
      .values({
        steamId: STEAM_BANNED,
        reason: "Phase 4B test ban",
        createdBySteamId: STEAM_STAFF,
      })
      .onConflictDoNothing();

    try {
      const t0 = new Date("2026-12-27T10:00:00Z");

      // Banned linked user is rejected even for unranked modes
      const bannedJoin = await joinQueue(db, {
        discordUserId: DISCORD_BANNED,
        guildId: GUILD_1,
        channelId: CHANNEL_1,
        poolScope: "global",
        gametype: "unranked-duel",
        region: "any",
        mappoolSlug: null,
        discordDisplayName: "BannedUser",
        now: t0,
      });
      expect(bannedJoin).toEqual({ ok: false, code: "banned" });

      // 2p Unranked Duel immediate pop with 2 unlinked users -> status='completed', 0 pickup_active_players
      const ud1 = await joinQueue(db, {
        discordUserId: UNLINKED[0],
        guildId: GUILD_1,
        channelId: CHANNEL_1,
        poolScope: "global",
        gametype: "unranked-duel",
        region: "any",
        mappoolSlug: null,
        discordDisplayName: "Unlinked1",
        now: t0,
      });
      expect(ud1.ok && ud1.outcome === "queued" && ud1.requiredPlayers === 2).toBe(true);

      const ud2 = await joinQueue(db, {
        discordUserId: UNLINKED[1],
        guildId: GUILD_1,
        channelId: CHANNEL_2,
        poolScope: "global",
        gametype: "unranked-duel",
        region: "any",
        mappoolSlug: null,
        discordDisplayName: "Unlinked2",
        now: new Date(t0.getTime() + 10_000),
      });
      expect(ud2.ok && ud2.outcome === "unranked_popped").toBe(true);
      if (ud2.ok && ud2.outcome === "unranked_popped") {
        createdMatchIds.push(ud2.pickup.id);
        expect(ud2.pickup.status).toBe("completed");
        const activeLocks = await db
          .select()
          .from(pickupActivePlayers)
          .where(eq(pickupActivePlayers.pickupMatchId, ud2.pickup.id));
        expect(activeLocks).toHaveLength(0);
      }

      // 6p Unranked Bomb: 5 unlinked + 1 linked (who is also in Ranked Duel EU) -> stale waiting triggers 60s check-in
      await updateUserAutoReady(db, DISCORD_A, false);
      await joinQueue(db, {
        discordUserId: DISCORD_A,
        guildId: GUILD_1,
        channelId: CHANNEL_1,
        poolScope: "global",
        gametype: "duel",
        region: "eu-west",
        mappoolSlug: null,
        now: t0,
      });
      await joinQueue(db, {
        discordUserId: DISCORD_A,
        guildId: GUILD_1,
        channelId: CHANNEL_1,
        poolScope: "global",
        gametype: "unranked-bomb",
        region: "any",
        mappoolSlug: null,
        discordDisplayName: "LinkedA",
        now: t0,
      });
      for (let i = 0; i < 4; i++) {
        const q = await joinQueue(db, {
          discordUserId: UNLINKED[i]!,
          guildId: GUILD_1,
          channelId: CHANNEL_1,
          poolScope: "global",
          gametype: "unranked-bomb",
          region: "any",
          mappoolSlug: null,
          discordDisplayName: `BombP${i + 1}`,
          now: new Date(t0.getTime() + 3 * 60_000),
        });
        expect(q.ok && q.outcome === "queued" && q.requiredPlayers === 6).toBe(true);
      }

      // 6th player joins at t0 + 3m -> DISCORD_A is stale (>2m), so check_in triggers
      const tPop = new Date(t0.getTime() + 3 * 60_000 + 5_000);
      const bombCheckIn = await joinQueue(db, {
        discordUserId: UNLINKED[4],
        guildId: GUILD_1,
        channelId: CHANNEL_2,
        poolScope: "global",
        gametype: "unranked-bomb",
        region: "any",
        mappoolSlug: null,
        discordDisplayName: "BombP5",
        now: tPop,
      });
      expect(bombCheckIn.ok && bombCheckIn.outcome === "check_in").toBe(true);
      if (!bombCheckIn.ok || bombCheckIn.outcome !== "check_in") return;
      createdMatchIds.push(bombCheckIn.pickup.id);

      // Decline by UNLINKED[4] restores DISCORD_A to BOTH Ranked Duel EU and Unranked Bomb
      const declined = await cancelCheckIn(db, bombCheckIn.pickup.id, {
        reason: "check_in_declined",
        decliningDiscordUserId: UNLINKED[4],
        now: new Date(tPop.getTime() + 5_000),
      });
      expect(declined.ok).toBe(true);
      const restoredAQueues = await db
        .select()
        .from(pickupQueueEntries)
        .where(eq(pickupQueueEntries.discordUserId, DISCORD_A));
      expect(restoredAQueues.map((r) => r.gametype).sort()).toEqual([
        "duel",
        "unranked-bomb",
      ]);

      // UNLINKED[4] rejoins immediately (0 cooldown) & DISCORD_A confirms Ready -> unranked_popped & 0 active locks
      const bombCheckIn2 = await joinQueue(db, {
        discordUserId: UNLINKED[4],
        guildId: GUILD_1,
        channelId: CHANNEL_2,
        poolScope: "global",
        gametype: "unranked-bomb",
        region: "any",
        mappoolSlug: null,
        discordDisplayName: "BombP5",
        now: new Date(tPop.getTime() + 10_000),
      });
      expect(bombCheckIn2.ok && bombCheckIn2.outcome === "check_in").toBe(true);
      if (!bombCheckIn2.ok || bombCheckIn2.outcome !== "check_in") return;
      createdMatchIds.push(bombCheckIn2.pickup.id);

      const readyRes = await confirmCheckInReady(db, bombCheckIn2.pickup.id, DISCORD_A, {
        now: new Date(tPop.getTime() + 15_000),
      });
      expect(readyRes.ok && readyRes.outcome === "unranked_popped").toBe(true);
      if (readyRes.ok && readyRes.outcome === "unranked_popped") {
        expect(readyRes.pickup.status).toBe("completed");
        const remainingLocks = await db
          .select()
          .from(pickupActivePlayers)
          .where(eq(pickupActivePlayers.pickupMatchId, readyRes.pickup.id));
        expect(remainingLocks).toHaveLength(0);
      }
    } finally {
      if (createdMatchIds.length > 0) {
        await db
          .delete(pickupMatches)
          .where(inArray(pickupMatches.id, createdMatchIds))
          .catch(() => {});
      }
      await db
        .delete(pickupQueueEntries)
        .where(inArray(pickupQueueEntries.discordUserId, allTestDiscords))
        .catch(() => {});
      await db
        .delete(playerBans)
        .where(eq(playerBans.steamId, STEAM_BANNED))
        .catch(() => {});
      await db
        .delete(discordLinks)
        .where(eq(discordLinks.discordUserId, DISCORD_BANNED))
        .catch(() => {});
    }
  });
});
