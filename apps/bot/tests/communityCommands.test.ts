import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { APIEmbed } from "discord.js";
import { eq } from "drizzle-orm";
import {
  createDb,
  discordServerConfigs,
  runMigrations,
  type Database,
} from "@warfork-ranked/db";
import {
  claimPromoteCooldown,
  executePromoteAction,
  executeTopAction,
  formatTopRankTag,
} from "../src/handlers/communityCommands.js";
import { BANNED_PLAYER_NOTICE } from "../src/services/playerContext.js";
import type { BotRuntimeContext } from "../src/handlers/context.js";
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

describe("P1B-03 Discord /top rank parity", () => {
  it("formats null ranks as right-aligned em-dash and numeric ranks as #N", () => {
    expect(formatTopRankTag(null)).toBe("`  —`");
    expect(formatTopRankTag(1)).toBe("`# 1`");
    expect(formatTopRankTag(9)).toBe("`# 9`");
    expect(formatTopRankTag(10)).toBe("`#10`");
  });

  it("renders interleaved provisional rows with — and gapless calibrated #1, #2, #10 ranks", async () => {
    const nowIso = "2026-12-25T00:00:00.000Z";
    const mockCtx = {
      env: { publicSiteUrl: "https://warforkranked.com" },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      webClient: {
        getLeaderboard: vi.fn(async () => ({
          ok: true as const,
          data: {
            items: [
              {
                rank: null,
                steamId: "76561198000000010",
                latestName: "ProvTop",
                latestNameRaw: "ProvTop",
                countryCode: null,
                region: "eu-west",
                map: "all",
                displayRating: 1820,
                peakDisplayRating: 1820,
                mu: 33,
                sigma: 5.5,
                ordinal: 16.5,
                matchesPlayed: 2,
                wins: 2,
                losses: 0,
                draws: 0,
                winRate: 1,
                isProvisional: true,
                lastMatchAt: nowIso,
              },
              {
                rank: 1,
                steamId: "76561198000000001",
                latestName: "Alice",
                latestNameRaw: "Alice",
                countryCode: "DE",
                region: "eu-west",
                map: "all",
                displayRating: 1750,
                peakDisplayRating: 1780,
                mu: 31.25,
                sigma: 2.5,
                ordinal: 23.75,
                matchesPlayed: 15,
                wins: 12,
                losses: 3,
                draws: 0,
                winRate: 0.8,
                isProvisional: false,
                lastMatchAt: nowIso,
              },
              {
                rank: null,
                steamId: "76561198000000011",
                latestName: "ProvMid",
                latestNameRaw: "ProvMid",
                countryCode: null,
                region: "eu-west",
                map: "all",
                displayRating: 1700,
                peakDisplayRating: 1700,
                mu: 30,
                sigma: 6,
                ordinal: 12,
                matchesPlayed: 3,
                wins: 2,
                losses: 1,
                draws: 0,
                winRate: 2 / 3,
                isProvisional: true,
                lastMatchAt: nowIso,
              },
              {
                rank: 2,
                steamId: "76561198000000002",
                latestName: "Bob",
                latestNameRaw: "Bob",
                countryCode: "FR",
                region: "eu-west",
                map: "all",
                displayRating: 1650,
                peakDisplayRating: 1660,
                mu: 28.75,
                sigma: 2.6,
                ordinal: 20.95,
                matchesPlayed: 10,
                wins: 7,
                losses: 3,
                draws: 0,
                winRate: 0.7,
                isProvisional: false,
                lastMatchAt: nowIso,
              },
              {
                rank: 10,
                steamId: "76561198000000012",
                latestName: "Carol",
                latestNameRaw: "Carol",
                countryCode: null,
                region: "eu-west",
                map: "all",
                displayRating: 1520,
                peakDisplayRating: 1550,
                mu: 25.5,
                sigma: 2.5,
                ordinal: 18,
                matchesPlayed: 10,
                wins: 6,
                losses: 4,
                draws: 0,
                winRate: 0.6,
                isProvisional: false,
                lastMatchAt: nowIso,
              },
            ],
            total: 5,
            gametype: "duel",
            seasonId: "all-time",
            region: "eu-west",
            map: "all",
            provisionalThreshold: 5,
            q: "",
            limit: 10,
            offset: 0,
          },
        })),
      },
    } as unknown as BotRuntimeContext;

    const payload = await executeTopAction(mockCtx, {
      discordUserId: "123456789012345678",
      guildId: null,
      rawRegion: "eu-west",
      page: 1,
    });

    expect(payload.embeds).toHaveLength(1);
    const embed = payload.embeds![0]!.toJSON() as APIEmbed;
    const lines = (embed.description ?? "").split("\n");

    expect(lines).toHaveLength(5);
    expect(lines[0]).toMatch(/^` {2}—` \*\*ProvTop\*\* — \*\*1820 \(P\)\*\*/);
    expect(lines[1]).toMatch(/^`# 1` \*\*Alice\*\* — \*\*1750\*\*/);
    expect(lines[2]).toMatch(/^` {2}—` \*\*ProvMid\*\* — \*\*1700 \(P\)\*\*/);
    expect(lines[3]).toMatch(/^`# 2` \*\*Bob\*\* — \*\*1650\*\*/);
    expect(lines[4]).toMatch(/^`#10` \*\*Carol\*\* — \*\*1520\*\*/);
    expect(embed.description).not.toContain("#null");
    expect(embed.description).not.toContain("# 0");
    expect(embed.description).not.toContain("#0");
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

    // Unranked Bomb falls back to default Ranked Duel role when unrankedBombPromoteRoleId is unset
    const fallbackBomb = await claimPromoteCooldown(db, GUILD_PROMOTE, {
      gametype: "unranked-bomb",
      now: new Date(t0.getTime() + 610_000),
    });
    expect(fallbackBomb.ok).toBe(false);
    if (!fallbackBomb.ok) {
      expect(fallbackBomb.code).toBe("on_cooldown");
    }

    // Configure independent Unranked Bomb role -> succeeds immediately with its own cooldown
    const ROLE_BOMB = "820000000000000088";
    await db
      .update(discordServerConfigs)
      .set({
        unrankedBombPromoteRoleId: ROLE_BOMB,
        unrankedBombPromoteCooldownSec: 300,
        unrankedBombLastPromotedAt: null,
      })
      .where(eq(discordServerConfigs.discordServerId, GUILD_PROMOTE));

    const bombOk = await claimPromoteCooldown(db, GUILD_PROMOTE, {
      gametype: "unranked-bomb",
      now: new Date(t0.getTime() + 610_000),
    });
    expect(bombOk).toEqual({
      ok: true,
      roleId: ROLE_BOMB,
      cooldownSec: 300,
    });
  });
});

describe("Phase 4B unranked /promote (unlinked participation & banned linked rejection)", () => {
  it("allows unlinked users to promote Unranked Bomb with Discord display names and rejects banned linked users", async () => {
    // 1. Unlinked user in an unranked-bomb channel
    let callIdx = 0;
    const mockDbUnlinked = {
      select: vi.fn(() => ({
        from: vi.fn(() => {
          callIdx += 1;
          const idx = callIdx;
          return Object.assign(Promise.resolve([]), {
            where: vi.fn(() =>
              Object.assign(
                Promise.resolve(
                  idx === 4
                    ? [
                        {
                          steamId: null,
                          discordUserId: "u1",
                          discordDisplayName: "Alice",
                        },
                      ]
                    : [],
                ),
                {
                  limit: vi.fn(async () => {
                    if (idx === 1) {
                      return [
                        {
                          channelId: "ch_bomb",
                          discordServerId: "g_1",
                          mode: "pickup",
                          queueScope: "global",
                          allowedGametypes: ["unranked-bomb"],
                          allowedRegions: null,
                          lockedMappool: null,
                        },
                      ];
                    }
                    if (idx === 2) {
                      return [
                        {
                          discordServerId: "g_1",
                          defaultScope: "global",
                          defaultRegion: null,
                          promoteRoleId: "role_default",
                          promoteCooldownSec: 900,
                          lastPromotedAt: null,
                          unrankedDuelPromoteRoleId: null,
                          unrankedDuelPromoteCooldownSec: 900,
                          unrankedDuelLastPromotedAt: null,
                          unrankedBombPromoteRoleId: "role_bomb",
                          unrankedBombPromoteCooldownSec: 300,
                          unrankedBombLastPromotedAt: null,
                        },
                      ];
                    }
                    if (idx === 3) return []; // discordLinks -> unlinked!
                    return [
                      {
                        promoteRoleId: "role_default",
                        promoteCooldownSec: 900,
                        lastPromotedAt: null,
                        unrankedDuelPromoteRoleId: null,
                        unrankedDuelPromoteCooldownSec: 900,
                        unrankedDuelLastPromotedAt: null,
                        unrankedBombPromoteRoleId: "role_bomb",
                        unrankedBombPromoteCooldownSec: 300,
                        unrankedBombLastPromotedAt: null,
                      },
                    ];
                  }),
                },
              ),
            ),
          });
        }),
      })),
      update: vi.fn(() => ({
        set: vi.fn(() => ({
          where: vi.fn(() => ({
            returning: vi.fn(async () => [
              { roleId: "role_bomb", cooldownSec: 300 },
            ]),
          })),
        })),
      })),
    } as unknown as Database;

    const ctx = {
      db: mockDbUnlinked,
      env: { publicSiteUrl: "https://warforkranked.com" },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as BotRuntimeContext;

    const res = await executePromoteAction(ctx, {
      discordUserId: "unlinked_1",
      guildId: "g_1",
      channelId: "ch_bomb",
      rawQueueInput: "",
    });
    expect(res.ephemeral).toBeUndefined();
    expect(res.content).toContain("<@&role_bomb>");
    expect(res.content).toContain("Unranked Bomb");
    expect(res.allowedMentions).toEqual({ parse: [], roles: ["role_bomb"] });

    // 2. Banned linked user is rejected with BANNED_PLAYER_NOTICE
    let bannedCallIdx = 0;
    const mockDbBanned = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(async () => {
              bannedCallIdx += 1;
              if (bannedCallIdx === 1) return []; // channelConfig
              if (bannedCallIdx === 2) return []; // serverConfig
              if (bannedCallIdx === 3) return [{ steamId: "76561198999999999" }]; // discordLinks
              return [{ id: 1 }]; // playerBans active
            }),
          })),
        })),
      })),
    } as unknown as Database;

    const bannedRes = await executePromoteAction(
      { ...ctx, db: mockDbBanned } as BotRuntimeContext,
      {
        discordUserId: "banned_discord",
        guildId: "g_1",
        channelId: "ch_bomb",
        rawQueueInput: "bomb",
      },
    );
    expect(bannedRes.ephemeral).toBe(true);
    expect(bannedRes.content).toBe(BANNED_PLAYER_NOTICE);
  });
});
