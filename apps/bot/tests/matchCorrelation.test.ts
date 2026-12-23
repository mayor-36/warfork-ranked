import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { APIEmbed } from "discord.js";
import { inArray } from "drizzle-orm";
import type { MatchLog } from "@warfork-ranked/shared";
import {
  createDb,
  discordChannelConfigs,
  discordFeedDeliveries,
  discordLinks,
  matches,
  matchParticipants,
  pickupMatches,
  pickupMatchPlayers,
  players,
  runMigrations,
  seedDatabase,
  servers,
  type Database,
} from "@warfork-ranked/db";
import { buildMatchResultEmbed } from "../src/services/embeds.js";
import {
  claimFeedChannelsForMatch,
  computePostAndPreMatchRanks,
  correlateMatchToPickup,
  findRecentUnprocessedMatchIds,
  markFeedChannelDelivered,
  type MatchResultView,
} from "../src/services/matchCorrelation.js";
import {
  parseMatchIngestedPayload,
  parsePickupQueueChangedPayload,
} from "../src/services/matchListener.js";

function toJson<T>(item: unknown): T {
  if (
    item &&
    typeof item === "object" &&
    "toJSON" in item &&
    typeof (item as { toJSON: unknown }).toJSON === "function"
  ) {
    return (item as { toJSON: () => T }).toJSON();
  }
  return item as T;
}

describe("Match correlation, rank delta, and result embed unit tests", () => {
  it("parses pg_notify warfork_match_ingested JSON payloads safely", () => {
    expect(
      parseMatchIngestedPayload(
        JSON.stringify({ matchId: 123, region: "eu-west", gametype: "duel" }),
      ),
    ).toEqual({ matchId: 123, region: "eu-west", gametype: "duel" });

    expect(parseMatchIngestedPayload(undefined)).toBeNull();
    expect(parseMatchIngestedPayload("not-json")).toBeNull();
    expect(parseMatchIngestedPayload(JSON.stringify({ matchId: 0 }))).toBeNull();
    expect(
      parseMatchIngestedPayload(JSON.stringify({ matchId: -5 })),
    ).toBeNull();
    expect(
      parseMatchIngestedPayload(JSON.stringify({ matchId: "123" })),
    ).toBeNull();
  });

  it("parses pg_notify warfork_pickup_queue_changed JSON payloads safely (M3)", () => {
    expect(
      parsePickupQueueChangedPayload(
        JSON.stringify({ scopes: ["global", "1234567890", "global"] }),
      ),
    ).toEqual({ scopes: ["global", "1234567890"] });

    expect(parsePickupQueueChangedPayload(undefined)).toBeNull();
    expect(parsePickupQueueChangedPayload("not-json")).toBeNull();
    expect(
      parsePickupQueueChangedPayload(JSON.stringify({ scopes: [] })),
    ).toBeNull();
    expect(
      parsePickupQueueChangedPayload(JSON.stringify({ scopes: ["", 123] })),
    ).toBeNull();
  });

  it("computes post-match and pre-match ranks, placements, and provisional labels", () => {
    const regionalRows = [
      { steamId: "p1", displayRating: 1620, wins: 20, isProvisional: false },
      { steamId: "p2", displayRating: 1580, wins: 15, isProvisional: false },
      { steamId: "p3", displayRating: 1562, wins: 12, isProvisional: false },
      { steamId: "p4", displayRating: 1550, wins: 10, isProvisional: false },
      { steamId: "p5", displayRating: 1490, wins: 3, isProvisional: true },
    ];

    // p3 beat p2: p3 went 1540 -> 1562 (climbed #4 -> #3), p5 is provisional
    const ranks = computePostAndPreMatchRanks({
      regionalRows,
      participants: [
        {
          steamId: "p3",
          didWin: true,
          displayBefore: 1540,
          matchesPlayedAfter: 20,
          isProvisionalAfter: false,
        },
        {
          steamId: "p5",
          didWin: false,
          displayBefore: 1510,
          matchesPlayedAfter: 4,
          isProvisionalAfter: true,
        },
      ],
      provisionalThreshold: 5,
    });

    expect(ranks.get("p3")).toEqual({
      rankBefore: 4,
      rankAfter: 3,
      rankDelta: 1,
      wasProvisional: false,
      isProvisional: false,
      label: "#4 → #3 (▲1)",
    });

    expect(ranks.get("p5")).toEqual({
      rankBefore: null,
      rankAfter: null,
      rankDelta: null,
      wasProvisional: true,
      isProvisional: true,
      label: "Provisional",
    });

    // Newly placed player (5th match, threshold 5)
    const placed = computePostAndPreMatchRanks({
      regionalRows,
      participants: [
        {
          steamId: "p4",
          didWin: true,
          displayBefore: 1520,
          matchesPlayedAfter: 5,
          isProvisionalAfter: false,
        },
      ],
      provisionalThreshold: 5,
    });
    expect(placed.get("p4")?.label).toBe("Rank #4 (Placed!)");
  });

  it("renders rich Match Result embed with rating deltas, rank deltas, OT/forfeit badges, and demo link", () => {
    const view: MatchResultView = {
      matchId: 777,
      region: "eu-west",
      gametype: "duel",
      mapSlug: "wfdm12",
      mapDisplayName: "Overkill",
      mapThumbnailUrl: "https://warforkranked.com/maps/wfdm12.webp",
      serverName: "Warfork Ranked EU Duel #1",
      durationSeconds: 600,
      overtimeSeconds: 120,
      forfeit: false,
      winnerTeam: 0,
      isRanked: true,
      unrankedReason: null,
      endedAt: new Date("2026-12-23T06:00:00Z"),
      matchUrl: "https://warforkranked.com/matches/777",
      demoUrl: "https://files.warforkranked.com/demos/777.wfdz22",
      participants: [
        {
          steamId: "76561198000000001",
          teamIndex: 0,
          escapedDisplayName: "\\*Alice\\*",
          score: 14,
          frags: 15,
          deaths: 9,
          damageGiven: 4250,
          ratingBefore: 1540,
          ratingAfter: 1562,
          ratingDelta: 22,
          rankSummary: {
            rankBefore: 12,
            rankAfter: 10,
            rankDelta: 2,
            wasProvisional: false,
            isProvisional: false,
            label: "#12 → #10 (▲2)",
          },
        },
        {
          steamId: "76561198000000002",
          teamIndex: 1,
          escapedDisplayName: "Bob",
          score: 9,
          frags: 9,
          deaths: 15,
          damageGiven: 3100,
          ratingBefore: 1520,
          ratingAfter: 1498,
          ratingDelta: -22,
          rankSummary: {
            rankBefore: null,
            rankAfter: null,
            rankDelta: null,
            wasProvisional: true,
            isProvisional: true,
            label: "Provisional",
          },
        },
      ],
    };

    const msg = buildMatchResultEmbed({
      result: view,
      pickup: { id: 42, region: "eu-west", mappoolSlug: "wintercup" },
    });

    expect(msg.allowedMentions).toEqual({ parse: [] });
    const embed = toJson<APIEmbed>(msg.embeds?.[0]);
    expect(embed.title).toContain("Pickup #42");
    expect(embed.title).toContain("wintercup");
    expect(embed.url).toBe("https://warforkranked.com/matches/777");
    expect(embed.description).toContain("\\*Alice\\*");
    expect(embed.description).toContain("14 – 9");
    expect(embed.description).toContain("+2:00 OT");
    expect(embed.thumbnail?.url).toBe(
      "https://warforkranked.com/maps/wfdm12.webp",
    );

    const playersField = embed.fields?.find(
      (f) => f.name === "Players & Rating Changes",
    );
    expect(playersField?.value).toContain("1540 → 1562 (+22)");
    expect(playersField?.value).toContain("#12 → #10 (▲2)");
    expect(playersField?.value).toContain("1520 → 1498 (-22)");
    expect(playersField?.value).toContain("Provisional");

    const linksField = embed.fields?.find((f) => f.name === "Links");
    expect(linksField?.value).toContain(
      "https://warforkranked.com/matches/777",
    );
    expect(linksField?.value).toContain(
      "https://files.warforkranked.com/demos/777.wfdz22",
    );
  });
});

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";
const describePg = TEST_DATABASE_URL ? describe : describe.skip;

function makeDummyMatchLog(
  matchUuid: string,
  startedAt: Date,
  endedAt: Date,
): MatchLog {
  return {
    schemaVersion: 1,
    matchUuid,
    serverSlug: "test-corr-eu-1",
    gametype: "duel",
    gametypeVariant: "duel_ranked",
    map: "wfdm12",
    startedAt: startedAt.toISOString(),
    endedAt: endedAt.toISOString(),
    durationSeconds: 600,
    timeLimitSeconds: 600,
    overtimeSeconds: 0,
    forfeit: false,
    forfeitWinnerTeam: null,
    demoFilename: null,
    clips: [],
    teams: [],
  };
}

describePg("Match correlation & Ranked Match Feed PostgreSQL integration", () => {
  let db: Database;
  let closeDb: () => Promise<void>;
  let serverId1: number;
  let serverId2: number;

  const STEAM_A = "76561198400000001";
  const STEAM_B = "76561198400000002";
  const DISCORD_A = "710000000000000001";
  const DISCORD_B = "710000000000000002";
  const GUILD_1 = "810000000000000001";
  const CH_BOTH = "910000000000000001";
  const CH_FEED_EU = "910000000000000002";
  const CH_FEED_NA = "910000000000000003";

  const createdMatchIds: number[] = [];
  const createdPickupIds: number[] = [];

  beforeAll(async () => {
    await runMigrations(TEST_DATABASE_URL);
    await seedDatabase(TEST_DATABASE_URL);
    const conn = createDb(TEST_DATABASE_URL);
    db = conn.db;
    closeDb = conn.close;

    const [s1] = await db
      .insert(servers)
      .values({
        slug: "test-corr-eu-1",
        name: "Test Corr EU #1",
        host: "127.0.0.1",
        udpPort: 44400,
        region: "eu-west",
      })
      .onConflictDoUpdate({
        target: servers.slug,
        set: { name: "Test Corr EU #1" },
      })
      .returning({ id: servers.id });

    const [s2] = await db
      .insert(servers)
      .values({
        slug: "test-corr-eu-2",
        name: "Test Corr EU #2",
        host: "127.0.0.1",
        udpPort: 44401,
        region: "eu-west",
      })
      .onConflictDoUpdate({
        target: servers.slug,
        set: { name: "Test Corr EU #2" },
      })
      .returning({ id: servers.id });

    serverId1 = s1!.id;
    serverId2 = s2!.id;

    const seenNow = new Date();
    await db
      .insert(players)
      .values([
        {
          steamId: STEAM_A,
          latestName: "CorrAlice",
          latestNameRaw: "CorrAlice",
          firstSeenAt: seenNow,
          lastSeenAt: seenNow,
        },
        {
          steamId: STEAM_B,
          latestName: "CorrBob",
          latestNameRaw: "CorrBob",
          firstSeenAt: seenNow,
          lastSeenAt: seenNow,
        },
      ])
      .onConflictDoNothing();

    await db
      .insert(discordLinks)
      .values([
        {
          steamId: STEAM_A,
          discordUserId: DISCORD_A,
          discordUsername: "CorrAlice",
        },
        {
          steamId: STEAM_B,
          discordUserId: DISCORD_B,
          discordUsername: "CorrBob",
        },
      ])
      .onConflictDoNothing();

    await db
      .insert(discordChannelConfigs)
      .values([
        {
          channelId: CH_BOTH,
          discordServerId: GUILD_1,
          mode: "both",
          queueScope: "global",
          feedRegions: ["eu-west"],
        },
        {
          channelId: CH_FEED_EU,
          discordServerId: GUILD_1,
          mode: "feed",
          queueScope: "global",
          feedRegions: ["eu-west"],
        },
        {
          channelId: CH_FEED_NA,
          discordServerId: GUILD_1,
          mode: "feed",
          queueScope: "global",
          feedRegions: ["na-east"],
        },
      ])
      .onConflictDoUpdate({
        target: discordChannelConfigs.channelId,
        set: { updatedAt: new Date() },
      });
  }, 30_000);

  afterAll(async () => {
    if (createdPickupIds.length > 0) {
      await db
        .delete(pickupMatches)
        .where(inArray(pickupMatches.id, createdPickupIds))
        .catch(() => {});
    }
    if (createdMatchIds.length > 0) {
      await db
        .delete(discordFeedDeliveries)
        .where(inArray(discordFeedDeliveries.matchId, createdMatchIds))
        .catch(() => {});
      await db
        .delete(matches)
        .where(inArray(matches.id, createdMatchIds))
        .catch(() => {});
    }
    await db
      .delete(discordChannelConfigs)
      .where(
        inArray(discordChannelConfigs.channelId, [
          CH_BOTH,
          CH_FEED_EU,
          CH_FEED_NA,
        ]),
      )
      .catch(() => {});
    await db
      .delete(discordLinks)
      .where(inArray(discordLinks.discordUserId, [DISCORD_A, DISCORD_B]))
      .catch(() => {});
    await closeDb?.();
  });

  it("correlates an ingested match to an active pickup on any regional server and deduplicates mode=both feed delivery", async () => {
    const startedAt = new Date(Date.now() - 10 * 60_000);
    const endedAt = new Date(Date.now() - 1 * 60_000);

    // Pickup assigned to serverId1, originating in CH_BOTH (which is also subscribed to eu-west feed)
    const [pickup] = await db
      .insert(pickupMatches)
      .values({
        poolScope: "global",
        gametype: "duel",
        region: "eu-west",
        status: "active",
        pickedMapSlug: "wfdm12",
        serverId: serverId1,
        startedAt,
        expiresAt: new Date(Date.now() + 30 * 60_000),
        originChannelsJson: [
          { serverId: GUILD_1, channelId: CH_BOTH, messageId: null },
        ],
      })
      .returning();
    createdPickupIds.push(pickup!.id);

    await db.insert(pickupMatchPlayers).values([
      {
        pickupMatchId: pickup!.id,
        discordUserId: DISCORD_A,
        steamId: STEAM_A,
        teamIndex: 0,
        isReady: true,
        originServerId: GUILD_1,
        originChannelId: CH_BOTH,
      },
      {
        pickupMatchId: pickup!.id,
        discordUserId: DISCORD_B,
        steamId: STEAM_B,
        teamIndex: 1,
        isReady: true,
        originServerId: GUILD_1,
        originChannelId: CH_BOTH,
      },
    ]);

    // Match actually played on serverId2 in the same region
    const matchUuid = `test-corr-${Date.now()}-${Math.random()}`;
    const [match] = await db
      .insert(matches)
      .values({
        matchUuid,
        serverId: serverId2,
        region: "eu-west",
        gametype: "duel",
        gametypeVariant: "duel_ranked",
        mapName: "wfdm12",
        startedAt,
        endedAt,
        durationSeconds: 600,
        winnerTeam: 0,
        isRanked: true,
        isHidden: false,
        rawJson: makeDummyMatchLog(matchUuid, startedAt, endedAt),
      })
      .returning();
    createdMatchIds.push(match!.id);

    await db.insert(matchParticipants).values([
      {
        matchId: match!.id,
        steamId: STEAM_A,
        teamIndex: 0,
        nameClean: "CorrAlice",
        nameRaw: "CorrAlice",
        isBot: false,
        score: 14,
        frags: 14,
        deaths: 8,
      },
      {
        matchId: match!.id,
        steamId: STEAM_B,
        teamIndex: 1,
        nameClean: "CorrBob",
        nameRaw: "CorrBob",
        isBot: false,
        score: 8,
        frags: 8,
        deaths: 14,
      },
    ]);

    // Fallback sweep should detect this recent match
    const pendingIds = await findRecentUnprocessedMatchIds(db);
    expect(pendingIds).toContain(match!.id);

    // Correlate match -> pickup becomes completed
    const corr = await correlateMatchToPickup(db, match!.id);
    expect(corr.matched).toBe(true);
    if (!corr.matched) return;
    expect(corr.pickup.id).toBe(pickup!.id);
    expect(corr.pickup.status).toBe("completed");
    expect(corr.pickup.matchId).toBe(match!.id);

    // Second correlation call must be a no-op
    const corrAgain = await correlateMatchToPickup(db, match!.id);
    expect(corrAgain.matched).toBe(false);

    // Ranked Match Feed claim: CH_BOTH was already recorded during pickup correlation,
    // CH_FEED_NA is wrong region -> ONLY CH_FEED_EU is claimed!
    const claimed = await claimFeedChannelsForMatch(db, match!.id, "eu-west");
    expect(claimed).toEqual([CH_FEED_EU]);

    // Idempotent repeat claim immediately -> empty (still fresh pending)
    const claimedAgain = await claimFeedChannelsForMatch(
      db,
      match!.id,
      "eu-west",
    );
    expect(claimedAgain).toEqual([]);

    // After stale pending window elapses without delivery, channel is reclaimed for retry (M5)
    const reclaimed = await claimFeedChannelsForMatch(db, match!.id, "eu-west", {
      now: new Date(Date.now() + 60_000),
      stalePendingMs: 30_000,
    });
    expect(reclaimed).toEqual([CH_FEED_EU]);

    // Once marked delivered, even future calls never reclaim it
    await markFeedChannelDelivered(db, CH_FEED_EU, match!.id);
    const afterDelivered = await claimFeedChannelsForMatch(
      db,
      match!.id,
      "eu-west",
      {
        now: new Date(Date.now() + 120_000),
        stalePendingMs: 30_000,
      },
    );
    expect(afterDelivered).toEqual([]);
  });

  it("skips hidden matches in correlation and fallback sweep", async () => {
    const hiddenUuid = `test-hidden-${Date.now()}-${Math.random()}`;
    const hiddenStart = new Date(Date.now() - 5 * 60_000);
    const hiddenEnd = new Date();
    const [hiddenMatch] = await db
      .insert(matches)
      .values({
        matchUuid: hiddenUuid,
        serverId: serverId1,
        region: "eu-west",
        gametype: "duel",
        gametypeVariant: "duel_ranked",
        mapName: "wfdm12",
        startedAt: hiddenStart,
        endedAt: hiddenEnd,
        durationSeconds: 300,
        winnerTeam: 0,
        isRanked: true,
        isHidden: true,
        rawJson: makeDummyMatchLog(hiddenUuid, hiddenStart, hiddenEnd),
      })
      .returning();
    createdMatchIds.push(hiddenMatch!.id);

    const pendingIds = await findRecentUnprocessedMatchIds(db);
    expect(pendingIds).not.toContain(hiddenMatch!.id);

    const corr = await correlateMatchToPickup(db, hiddenMatch!.id);
    expect(corr.matched).toBe(false);
  });
});
