import { randomBytes } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDb,
  createPool,
  matches,
  matchParticipants,
  playerAliases,
  playerRatings,
  players,
  ratingHistory,
  runMigrations,
  seedDatabase,
  type Database,
} from "@warfork-ranked/db";
import { loadWorkspaceEnv } from "../src/env.js";
import { ingestLocalFixtures } from "../src/cli/ingestLocal.js";
import {
  parseRecalculateArgs,
  recalculateRatings,
} from "../src/cli/recalculate.js";
import { determineWinnerTeam, ingestMatch } from "../src/ingest/processor.js";

function buildDatabaseUrlForDb(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

interface RatingSnapshotRow {
  region: string;
  mapName: string;
  steamId: string;
  mu: number;
  sigma: number;
  ordinal: number;
  displayRating: number;
  peakDisplayRating: number;
  matchesPlayed: number;
  wins: number;
  losses: number;
  draws: number;
  isProvisional: boolean;
}

async function captureRatingSnapshot(
  db: Database,
): Promise<RatingSnapshotRow[]> {
  return db
    .select({
      region: playerRatings.region,
      mapName: playerRatings.mapName,
      steamId: playerRatings.steamId,
      mu: playerRatings.mu,
      sigma: playerRatings.sigma,
      ordinal: playerRatings.ordinal,
      displayRating: playerRatings.displayRating,
      peakDisplayRating: playerRatings.peakDisplayRating,
      matchesPlayed: playerRatings.matchesPlayed,
      wins: playerRatings.wins,
      losses: playerRatings.losses,
      draws: playerRatings.draws,
      isProvisional: playerRatings.isProvisional,
    })
    .from(playerRatings)
    .where(eq(playerRatings.gametype, "duel"))
    .orderBy(
      asc(playerRatings.region),
      asc(playerRatings.mapName),
      asc(playerRatings.steamId),
    );
}

describe("CLI helpers", () => {
  it("parses recalculate CLI flags including pnpm double-dash separator", () => {
    expect(parseRecalculateArgs([])).toEqual({
      gametype: "duel",
      seasonId: "all-time",
    });
    expect(
      parseRecalculateArgs(["--", "--gametype=duel", "--season=s1"]),
    ).toEqual({
      gametype: "duel",
      seasonId: "s1",
    });
    expect(
      parseRecalculateArgs(["--gametype", "duel", "--season", "2026-q3"]),
    ).toEqual({
      gametype: "duel",
      seasonId: "2026-q3",
    });
  });

  it("honors forfeitWinnerTeam over raw score in determineWinnerTeam", () => {
    const winner = determineWinnerTeam({
      schemaVersion: 1,
      matchUuid: "forfeit_test",
      serverSlug: "eu-duel-1",
      gametype: "duel",
      gametypeVariant: "duel_ranked",
      map: "wfdm10",
      startedAt: "2026-08-27T18:22:00Z",
      endedAt: "2026-08-27T18:24:30Z",
      durationSeconds: 150,
      timeLimitSeconds: 600,
      overtimeSeconds: 0,
      forfeit: true,
      forfeitWinnerTeam: 1,
      demoFilename: null,
      clips: [],
      teams: [
        { teamIndex: 0, score: 8, players: [] },
        { teamIndex: 1, score: 2, players: [] },
      ],
    });
    expect(winner).toBe(1);

    // Malformed forfeit with missing winner team must return null (not score winner)
    expect(
      determineWinnerTeam({
        schemaVersion: 1,
        matchUuid: "forfeit_missing_winner",
        serverSlug: "eu-duel-1",
        gametype: "duel",
        gametypeVariant: "duel_ranked",
        map: "wfdm10",
        startedAt: "2026-08-27T18:22:00Z",
        endedAt: "2026-08-27T18:24:30Z",
        durationSeconds: 150,
        timeLimitSeconds: 600,
        overtimeSeconds: 0,
        forfeit: true,
        forfeitWinnerTeam: null,
        demoFilename: null,
        clips: [],
        teams: [
          { teamIndex: 0, score: 8, players: [] },
          { teamIndex: 1, score: 2, players: [] },
        ],
      }),
    ).toBeNull();
  });
});

async function probePostgresConnection(): Promise<boolean> {
  loadWorkspaceEnv();
  const baseUrl = process.env.DATABASE_URL;
  if (!baseUrl) {
    return false;
  }
  const pool = createPool(baseUrl, { connectionTimeoutMillis: 1_000 });
  try {
    await pool.query("SELECT 1");
    return true;
  } catch {
    return false;
  } finally {
    await pool.end().catch(() => {});
  }
}

const pgAvailable = await probePostgresConnection();

describe.runIf(pgAvailable)("Ingestion idempotency & deterministic OpenSkill replay parity", () => {
  let adminBaseUrl = "";
  let testDbName = "";
  let testDbUrl = "";
  let dbCreated = false;
  let db: Database;
  let closeDb: (() => Promise<void>) | null = null;

  beforeAll(async () => {
    loadWorkspaceEnv();
    const baseUrl = process.env.DATABASE_URL;
    if (!baseUrl) {
      throw new Error("DATABASE_URL must be set to run replay parity tests");
    }

    adminBaseUrl = baseUrl;
    testDbName = `warfork_ranked_test_${randomBytes(6).toString("hex")}`;
    testDbUrl = buildDatabaseUrlForDb(baseUrl, testDbName);

    const adminPool = createPool(adminBaseUrl);
    try {
      await adminPool.query(`CREATE DATABASE "${testDbName}"`);
      dbCreated = true;
    } finally {
      await adminPool.end();
    }

    await runMigrations(testDbUrl);
    await seedDatabase(testDbUrl);

    const conn = createDb(testDbUrl);
    db = conn.db;
    closeDb = conn.close;
  }, 30_000);

  afterAll(async () => {
    if (closeDb) {
      await closeDb();
      closeDb = null;
    }

    if (dbCreated && adminBaseUrl && testDbName) {
      const adminPool = createPool(adminBaseUrl);
      try {
        await adminPool.query(`DROP DATABASE IF EXISTS "${testDbName}" WITH (FORCE)`);
      } finally {
        await adminPool.end();
      }
    }
  }, 30_000);

  it("ingests all 13 multi-region fixtures idempotently, isolates regional pools, and matches recalculateRatings bit-for-bit", async () => {
    // Run 1: fresh ingest of all 13 fixtures (9 non-bot EU-West + 1 bot EU-West stored as unranked + 3 NA-East)
    const firstRun = await ingestLocalFixtures(db);
    expect(firstRun.totalFiles).toBe(13);
    expect(firstRun.ingested).toBe(13);
    expect(firstRun.skippedDuplicates).toBe(0);
    expect(firstRun.skippedBots).toBe(0);
    expect(firstRun.ranked).toBe(10);
    expect(firstRun.unranked).toBe(3);
    expect(firstRun.demosMatched).toBe(12);

    const snapshotAfterFirst = await captureRatingSnapshot(db);
    const historyAfterFirst = await db
      .select()
      .from(ratingHistory)
      .orderBy(
        asc(ratingHistory.region),
        asc(ratingHistory.mapName),
        asc(ratingHistory.matchId),
        asc(ratingHistory.steamId),
      );
    const allMatchesAfterFirst = await db.select().from(matches);
    const participantCountAfterFirst = (
      await db.select().from(matchParticipants)
    ).length;

    expect(allMatchesAfterFirst.length).toBe(13);
    expect(participantCountAfterFirst).toBe(26);
    const botMatchRow = allMatchesAfterFirst.find(
      (m) => m.matchUuid === "1787858280_duel_wfdm5_3de416",
    );
    expect(botMatchRow).toBeDefined();
    expect(botMatchRow?.isRanked).toBe(false);
    expect(botMatchRow?.unrankedReason).toBe("bot_present");
    // 10 ranked matches on seeded maps * 2 scopes ("all" + map) * 2 players = 40
    expect(historyAfterFirst.length).toBe(40);

    // Verify match regions were populated from server regions
    const euMatches = allMatchesAfterFirst.filter((m) => m.region === "eu-west");
    const naMatches = allMatchesAfterFirst.filter((m) => m.region === "na-east");
    expect(euMatches.length).toBe(10);
    expect(naMatches.length).toBe(3);

    // Verify both overall ("all") and per-map pools exist independently in player_ratings
    const euOverallRatings = snapshotAfterFirst.filter(
      (r) => r.region === "eu-west" && r.mapName === "all",
    );
    const naOverallRatings = snapshotAfterFirst.filter(
      (r) => r.region === "na-east" && r.mapName === "all",
    );
    expect(euOverallRatings.length).toBe(4);
    expect(naOverallRatings.length).toBe(3);

    const euWfdm12Ratings = snapshotAfterFirst.filter(
      (r) => r.region === "eu-west" && r.mapName === "wfdm12",
    );
    expect(euWfdm12Ratings.length).toBeGreaterThanOrEqual(2);

    // At least 2 players in eu-west reached >= 5 ranked matches on "all" and flipped is_provisional to false
    const settledEuPlayers = euOverallRatings.filter((r) => !r.isProvisional);
    expect(settledEuPlayers.length).toBeGreaterThanOrEqual(2);
    for (const player of settledEuPlayers) {
      expect(player.matchesPlayed).toBeGreaterThanOrEqual(5);
    }

    // Overlapping players in na-east only played 2 NA matches and must remain provisional there
    const maineEu = euOverallRatings.find(
      (r) => r.steamId === "76561198000000002",
    );
    const maineNa = naOverallRatings.find(
      (r) => r.steamId === "76561198000000002",
    );
    expect(maineEu).toBeDefined();
    expect(maineNa).toBeDefined();
    expect(maineEu?.isProvisional).toBe(false);
    expect(maineNa?.isProvisional).toBe(true);
    expect(maineNa?.matchesPlayed).toBe(2);
    expect(maineEu?.displayRating).not.toBe(maineNa?.displayRating);

    // Verify player aliases were tracked across nickname changes
    const p1Aliases = await db
      .select()
      .from(playerAliases)
      .where(eq(playerAliases.steamId, "76561198000000001"));
    expect(p1Aliases.length).toBe(2);

    const p1Row = await db
      .select()
      .from(players)
      .where(eq(players.steamId, "76561198000000001"));
    expect(p1Row[0]?.latestName).toBe("ESC twinks!");

    // Run 2: second ingest must be 100% idempotent
    const secondRun = await ingestLocalFixtures(db);
    expect(secondRun.totalFiles).toBe(13);
    expect(secondRun.ingested).toBe(0);
    expect(secondRun.skippedDuplicates).toBe(13);
    expect(secondRun.skippedBots).toBe(0);

    const snapshotAfterSecond = await captureRatingSnapshot(db);
    const historyAfterSecond = await db
      .select()
      .from(ratingHistory)
      .orderBy(
        asc(ratingHistory.region),
        asc(ratingHistory.mapName),
        asc(ratingHistory.matchId),
        asc(ratingHistory.steamId),
      );

    expect(snapshotAfterSecond).toEqual(snapshotAfterFirst);
    expect(historyAfterSecond.length).toBe(historyAfterFirst.length);
    expect((await db.select().from(matches)).length).toBe(
      allMatchesAfterFirst.length,
    );

    // Regional + map isolation check: ingest 3 ranked matches on na-east-1 (wfdm3)
    // and 1 ranked match on an unregistered custom map, then verify:
    // - eu-west is untouched
    // - na-east other maps are untouched
    // - wfdm3 flips isProvisional from true (match 2) to false on match 3 while "all" stays provisional until match 5
    // - unregistered map updates "all" only and creates zero map-specific rows
    const euBeforeExtraNa = snapshotAfterFirst.filter(
      (r) => r.region === "eu-west",
    );
    const naBeforeExtraNa = snapshotAfterFirst.filter(
      (r) => r.region === "na-east",
    );
    const naWfdm12Before = naBeforeExtraNa.filter((r) => r.mapName === "wfdm12");

    const buildSyntheticNaMatch = (
      matchUuid: string,
      map: string,
      startedAt: string,
      endedAt: string,
    ) => ({
      schemaVersion: 1,
      matchUuid,
      serverSlug: "na-east-1",
      gametype: "duel",
      gametypeVariant: "duel_ranked",
      map,
      startedAt,
      endedAt,
      durationSeconds: 600,
      timeLimitSeconds: 600,
      overtimeSeconds: 0,
      forfeit: false,
      forfeitWinnerTeam: null,
      demoFilename: null,
      clips: [],
      teams: [
        {
          teamIndex: 0,
          score: 15,
          players: [
            {
              steamId: "76561198000000001",
              clientNum: 0,
              rawName: "^3ESC^7 twinks^1!",
              isBot: false,
              score: 15,
              frags: 15,
              deaths: 8,
              suicides: 0,
              damageGiven: 2800,
              damageTaken: 1950,
              healthTaken: 700,
              armorTaken: 950,
              items: {
                megaHealth: 5,
                redArmor: 6,
                yellowArmor: 8,
                greenArmor: 4,
                armorShards: 10,
              },
              weapons: {},
            },
          ],
        },
        {
          teamIndex: 1,
          score: 8,
          players: [
            {
              steamId: "76561198000000002",
              clientNum: 1,
              rawName: "^4TETO^7 Maine",
              isBot: false,
              score: 8,
              frags: 8,
              deaths: 15,
              suicides: 0,
              damageGiven: 1950,
              damageTaken: 2800,
              healthTaken: 550,
              armorTaken: 780,
              items: {
                megaHealth: 3,
                redArmor: 4,
                yellowArmor: 6,
                greenArmor: 4,
                armorShards: 8,
              },
              weapons: {},
            },
          ],
        },
      ],
    });

    const extraNa1 = await ingestMatch(
      db,
      buildSyntheticNaMatch(
        "1787865000_duel_wfdm3_isolation_1",
        "wfdm3",
        "2026-08-27T21:10:00Z",
        "2026-08-27T21:20:00Z",
      ),
    );
    expect(extraNa1.status).toBe("ingested");
    if (extraNa1.status === "ingested") {
      expect(extraNa1.region).toBe("na-east");
      expect(extraNa1.isRanked).toBe(true);
      expect(extraNa1.mapRatingResult).not.toBeNull();
      expect(extraNa1.mapRatingResult?.playerA.after.matchesPlayed).toBe(1);
      expect(extraNa1.mapRatingResult?.playerA.after.isProvisional).toBe(true);
    }

    const extraNa2 = await ingestMatch(
      db,
      buildSyntheticNaMatch(
        "1787865600_duel_wfdm3_isolation_2",
        "wfdm3",
        "2026-08-27T21:25:00Z",
        "2026-08-27T21:35:00Z",
      ),
    );
    expect(extraNa2.status).toBe("ingested");
    if (extraNa2.status === "ingested") {
      expect(extraNa2.mapRatingResult?.playerA.after.matchesPlayed).toBe(2);
      expect(extraNa2.mapRatingResult?.playerA.after.isProvisional).toBe(true);
      expect(extraNa2.ratingResult?.playerA.after.matchesPlayed).toBe(4);
      expect(extraNa2.ratingResult?.playerA.after.isProvisional).toBe(true);
    }

    const extraNa3 = await ingestMatch(
      db,
      buildSyntheticNaMatch(
        "1787866200_duel_wfdm3_isolation_3",
        "wfdm3",
        "2026-08-27T21:40:00Z",
        "2026-08-27T21:50:00Z",
      ),
    );
    expect(extraNa3.status).toBe("ingested");
    if (extraNa3.status === "ingested") {
      // Match 3 on wfdm3 settles the map pool (threshold 3), while "all" at 5 settles too
      expect(extraNa3.mapRatingResult?.playerA.after.matchesPlayed).toBe(3);
      expect(extraNa3.mapRatingResult?.playerA.after.isProvisional).toBe(false);
    }

    // Unregistered map updates "all" only
    const extraUnregistered = await ingestMatch(
      db,
      buildSyntheticNaMatch(
        "1787866800_duel_unseeded_custom_1",
        "unseeded_custom_map",
        "2026-08-27T21:55:00Z",
        "2026-08-27T22:05:00Z",
      ),
    );
    expect(extraUnregistered.status).toBe("ingested");
    if (extraUnregistered.status === "ingested") {
      expect(extraUnregistered.ratingResult).not.toBeNull();
      expect(extraUnregistered.mapRatingResult).toBeNull();
    }

    // Returning match 45 days later on wfdm3 exercises idle sigma inflation + replay parity
    const extraIdleReturn = await ingestMatch(
      db,
      buildSyntheticNaMatch(
        "1791754800_duel_wfdm3_idle_return_1",
        "wfdm3",
        "2026-10-11T21:40:00Z",
        "2026-10-11T21:50:00Z",
      ),
    );
    expect(extraIdleReturn.status).toBe("ingested");
    if (extraIdleReturn.status === "ingested") {
      expect(extraIdleReturn.mapRatingResult).not.toBeNull();
      expect(extraIdleReturn.mapRatingResult?.playerA.after.matchesPlayed).toBe(4);
    }

    const snapshotAfterExtraNa = await captureRatingSnapshot(db);
    const euAfterExtraNa = snapshotAfterExtraNa.filter(
      (r) => r.region === "eu-west",
    );
    const naAfterExtraNa = snapshotAfterExtraNa.filter(
      (r) => r.region === "na-east",
    );

    // Playing on na-east-1 must leave every eu-west rating (overall + per-map) bit-for-bit unchanged
    expect(euAfterExtraNa).toEqual(euBeforeExtraNa);
    // Playing on wfdm3 + unseeded_custom_map must leave na-east wfdm12 bit-for-bit unchanged
    expect(naAfterExtraNa.filter((r) => r.mapName === "wfdm12")).toEqual(
      naWfdm12Before,
    );
    // Zero ratings rows created for unseeded_custom_map
    expect(
      snapshotAfterExtraNa.filter((r) => r.mapName === "unseeded_custom_map"),
    ).toEqual([]);
    // na-east "all" updated to 7 matches for players 1 & 2, wfdm3 at 4 matches non-provisional
    expect(
      naAfterExtraNa.find(
        (r) => r.mapName === "all" && r.steamId === "76561198000000001",
      )?.matchesPlayed,
    ).toBe(7);
    expect(
      naAfterExtraNa.find(
        (r) => r.mapName === "wfdm3" && r.steamId === "76561198000000001",
      )?.isProvisional,
    ).toBe(false);

    const historyBeforeReplay = await db
      .select()
      .from(ratingHistory)
      .orderBy(
        asc(ratingHistory.region),
        asc(ratingHistory.mapName),
        asc(ratingHistory.matchId),
        asc(ratingHistory.steamId),
      );

    // Deterministic replay must produce bit-for-bit identical ratings and history across all (region, map) pools
    const replaySummary = await recalculateRatings(db, { gametype: "duel" });
    expect(replaySummary.matchesReplayed).toBe(15);
    expect(replaySummary.playersRated).toBe(snapshotAfterExtraNa.length);
    // 14 seeded-map matches * 4 + 1 unregistered-map match * 2 = 58
    expect(replaySummary.ratingHistoryRows).toBe(58);
    expect(replaySummary.regions.map((r) => r.region)).toEqual([
      "eu-west",
      "na-east",
    ]);

    const snapshotAfterReplay = await captureRatingSnapshot(db);
    const historyAfterReplay = await db
      .select()
      .from(ratingHistory)
      .orderBy(
        asc(ratingHistory.region),
        asc(ratingHistory.mapName),
        asc(ratingHistory.matchId),
        asc(ratingHistory.steamId),
      );

    expect(snapshotAfterReplay.length).toBe(snapshotAfterExtraNa.length);
    for (let i = 0; i < snapshotAfterExtraNa.length; i++) {
      const before = snapshotAfterExtraNa[i];
      const after = snapshotAfterReplay[i];
      expect(after).toBeDefined();
      expect(before).toBeDefined();
      if (!before || !after) continue;

      expect(after.region).toBe(before.region);
      expect(after.mapName).toBe(before.mapName);
      expect(after.steamId).toBe(before.steamId);
      expect(Object.is(after.mu, before.mu)).toBe(true);
      expect(Object.is(after.sigma, before.sigma)).toBe(true);
      expect(Object.is(after.ordinal, before.ordinal)).toBe(true);
      expect(after.displayRating).toBe(before.displayRating);
      expect(after.peakDisplayRating).toBe(before.peakDisplayRating);
      expect(after.matchesPlayed).toBe(before.matchesPlayed);
      expect(after.wins).toBe(before.wins);
      expect(after.losses).toBe(before.losses);
      expect(after.draws).toBe(before.draws);
      expect(after.isProvisional).toBe(before.isProvisional);
    }

    expect(historyAfterReplay.length).toBe(historyBeforeReplay.length);
    for (let i = 0; i < historyBeforeReplay.length; i++) {
      const before = historyBeforeReplay[i];
      const after = historyAfterReplay[i];
      if (!before || !after) continue;

      expect(after.region).toBe(before.region);
      expect(after.mapName).toBe(before.mapName);
      expect(after.matchId).toBe(before.matchId);
      expect(after.steamId).toBe(before.steamId);
      expect(Object.is(after.muBefore, before.muBefore)).toBe(true);
      expect(Object.is(after.sigmaBefore, before.sigmaBefore)).toBe(true);
      expect(Object.is(after.muAfter, before.muAfter)).toBe(true);
      expect(Object.is(after.sigmaAfter, before.sigmaAfter)).toBe(true);
      expect(after.displayBefore).toBe(before.displayBefore);
      expect(after.displayAfter).toBe(before.displayAfter);
      expect(after.displayDelta).toBe(before.displayDelta);
    }
  });

  it("throws a clear error on unknown serverSlug without leaving partial rows", async () => {
    const countBefore = (await db.select().from(matches)).length;

    await expect(
      ingestMatch(db, {
        schemaVersion: 1,
        matchUuid: "unknown_server_match_001",
        serverSlug: "nonexistent-server",
        gametype: "duel",
        gametypeVariant: "duel_ranked",
        map: "wfdm12",
        startedAt: "2026-08-27T20:00:00Z",
        endedAt: "2026-08-27T20:10:00Z",
        durationSeconds: 600,
        timeLimitSeconds: 600,
        overtimeSeconds: 0,
        forfeit: false,
        forfeitWinnerTeam: null,
        demoFilename: null,
        clips: [],
        teams: [
          {
            teamIndex: 0,
            score: 10,
            players: [
              {
                steamId: "76561198000000099",
                clientNum: 0,
                rawName: "^1Ghost",
                isBot: false,
                score: 10,
                frags: 10,
                deaths: 5,
                suicides: 0,
                damageGiven: 1500,
                damageTaken: 900,
                healthTaken: 300,
                armorTaken: 400,
                items: {
                  megaHealth: 2,
                  redArmor: 2,
                  yellowArmor: 2,
                  greenArmor: 1,
                  armorShards: 4,
                },
                weapons: {},
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow(/Unknown serverSlug "nonexistent-server"/);

    expect((await db.select().from(matches)).length).toBe(countBefore);
  });
});
