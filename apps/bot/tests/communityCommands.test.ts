import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  createDb,
  discordServerConfigs,
  runMigrations,
  type Database,
} from "@warfork-ranked/db";
import { claimPromoteCooldown } from "../src/handlers/communityCommands.js";
import { aggregateHeadToHead } from "../src/services/h2h.js";
import { createWebApiClient } from "../src/services/webClient.js";

describe("WebApiClient", () => {
  it("fetches leaderboard, player profile, matches, and servers with query params", async () => {
    const calls: string[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/api/v1/leaderboard")) {
        return new Response(
          JSON.stringify({
            items: [],
            total: 0,
            gametype: "duel",
            seasonId: "all-time",
            region: "eu-west",
            map: "wfdm12",
            provisionalThreshold: 5,
            q: "",
            limit: 10,
            offset: 0,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/v1/servers")) {
        return new Response(JSON.stringify({ servers: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({ error: "NOT_FOUND", message: "Player not found." }),
        { status: 404, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const client = createWebApiClient({
      baseUrl: "http://web:4321/",
      fetchFn: mockFetch,
    });

    const lb = await client.getLeaderboard({
      region: "eu-west",
      map: "wfdm12",
      limit: 10,
      offset: 0,
    });
    expect(lb.ok).toBe(true);
    expect(calls[0]).toBe(
      "http://web:4321/api/v1/leaderboard?gametype=duel&region=eu-west&map=wfdm12&limit=10&offset=0",
    );

    const srvs = await client.getServers();
    expect(srvs.ok).toBe(true);
    expect(calls[1]).toBe("http://web:4321/api/v1/servers");

    const missing = await client.getPlayerProfile("76561198000000001");
    expect(missing).toEqual({
      ok: false,
      status: 404,
      error: "Player not found.",
    });
  });

  it("handles network failures cleanly", async () => {
    const failingFetch = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;

    const client = createWebApiClient({
      baseUrl: "http://web:4321",
      fetchFn: failingFetch,
    });

    const res = await client.getMatches({ region: "na-east", limit: 5 });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(0);
      expect(res.error).toContain("ECONNREFUSED");
    }
  });
});

describe("aggregateHeadToHead", () => {
  it("computes W/L/D series totals, win rates, per-map breakdown, and last 5 meetings", () => {
    const baseTime = new Date("2026-12-23T05:00:00Z").getTime();
    const rows = [
      {
        matchId: 106,
        region: "eu-west",
        mapName: "wfdm12",
        endedAt: new Date(baseTime),
        durationSeconds: 600,
        overtimeSeconds: 0,
        forfeit: false,
        winnerTeam: 0,
        teamA: 0,
        scoreA: 15,
        fragsA: 15,
        damageA: 4000,
        teamB: 1,
        scoreB: 10,
        fragsB: 10,
        damageB: 3200,
      },
      {
        matchId: 105,
        region: "eu-west",
        mapName: "wfdm12",
        endedAt: new Date(baseTime - 60_000),
        durationSeconds: 600,
        overtimeSeconds: 120,
        forfeit: false,
        winnerTeam: 1,
        teamA: 0,
        scoreA: 11,
        fragsA: 11,
        damageA: 3500,
        teamB: 1,
        scoreB: 13,
        fragsB: 13,
        damageB: 3800,
      },
      {
        matchId: 104,
        region: "eu-west",
        mapName: "wfdm2",
        endedAt: new Date(baseTime - 120_000),
        durationSeconds: 600,
        overtimeSeconds: 0,
        forfeit: true,
        winnerTeam: 0,
        teamA: 0,
        scoreA: 8,
        fragsA: 8,
        damageA: 2000,
        teamB: 1,
        scoreB: 2,
        fragsB: 2,
        damageB: 900,
      },
      {
        matchId: 103,
        region: "eu-west",
        mapName: "wfdm6",
        endedAt: new Date(baseTime - 180_000),
        durationSeconds: 600,
        overtimeSeconds: 0,
        forfeit: false,
        winnerTeam: null,
        teamA: 0,
        scoreA: 10,
        fragsA: 10,
        damageA: 3000,
        teamB: 1,
        scoreB: 10,
        fragsB: 10,
        damageB: 3000,
      },
    ];

    const summary = aggregateHeadToHead(rows);
    expect(summary.totalMatches).toBe(4);
    expect(summary.winsA).toBe(2);
    expect(summary.winsB).toBe(1);
    expect(summary.draws).toBe(1);
    expect(summary.winRateA).toBe(67);
    expect(summary.winRateB).toBe(33);
    expect(summary.totalFragsA).toBe(44);
    expect(summary.totalFragsB).toBe(35);
    expect(summary.totalDamageA).toBe(12500);
    expect(summary.totalDamageB).toBe(10900);
    expect(summary.mapBreakdown[0]).toEqual({
      mapName: "wfdm12",
      played: 2,
      winsA: 1,
      winsB: 1,
      draws: 0,
    });
    expect(summary.recentMeetings).toHaveLength(4);
    expect(summary.recentMeetings[0]?.matchId).toBe(106);
  });
});

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";
const describePg = TEST_DATABASE_URL ? describe : describe.skip;

describePg("Promote cooldown & @everyone guard PostgreSQL integration", () => {
  let db: Database;
  let closeDb: () => Promise<void>;
  const GUILD_PROMOTE = "820000000000000001";
  const ROLE_PICKUP = "820000000000000099";

  beforeAll(async () => {
    await runMigrations(TEST_DATABASE_URL);
    const conn = createDb(TEST_DATABASE_URL);
    db = conn.db;
    closeDb = conn.close;
  }, 30_000);

  afterAll(async () => {
    await db
      .delete(discordServerConfigs)
      .where(eq(discordServerConfigs.discordServerId, GUILD_PROMOTE))
      .catch(() => {});
    await closeDb?.();
  });

  it("rejects @everyone role and enforces atomic cooldown", async () => {
    const t0 = new Date("2026-12-23T06:00:00Z");

    // Rejects @everyone (roleId === guildId)
    await db
      .insert(discordServerConfigs)
      .values({
        discordServerId: GUILD_PROMOTE,
        promoteRoleId: GUILD_PROMOTE,
        promoteCooldownSec: 600,
      })
      .onConflictDoUpdate({
        target: discordServerConfigs.discordServerId,
        set: { promoteRoleId: GUILD_PROMOTE, lastPromotedAt: null },
      });

    const bad = await claimPromoteCooldown(db, GUILD_PROMOTE, t0);
    expect(bad).toEqual({ ok: false, code: "everyone_disallowed" });

    // Configure dedicated role
    await db
      .update(discordServerConfigs)
      .set({ promoteRoleId: ROLE_PICKUP, lastPromotedAt: null })
      .where(eq(discordServerConfigs.discordServerId, GUILD_PROMOTE));

    // First promote succeeds
    const first = await claimPromoteCooldown(db, GUILD_PROMOTE, t0);
    expect(first).toEqual({
      ok: true,
      roleId: ROLE_PICKUP,
      cooldownSec: 600,
    });

    // Immediate retry within cooldown fails
    const second = await claimPromoteCooldown(
      db,
      GUILD_PROMOTE,
      new Date(t0.getTime() + 60_000),
    );
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.code).toBe("on_cooldown");
    }

    // After cooldown expires -> succeeds again
    const third = await claimPromoteCooldown(
      db,
      GUILD_PROMOTE,
      new Date(t0.getTime() + 601_000),
    );
    expect(third.ok).toBe(true);
  });
});
