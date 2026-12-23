import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import {
  adminAuditLogs,
  createDb,
  discordLinks,
  maps,
  pickupMappools,
  pickupMatches,
  pickupQueueEntries,
  pickupUserPrefs,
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
  selectNextRerollMap,
  sweepExpiredPickups,
  toggleMapRerollVote,
  updateUserAutoReady,
  voteCancelPickup,
} from "../src/services/pickupEngine.js";
import { resolveBotPlayerNames } from "../src/services/playerContext.js";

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
});
