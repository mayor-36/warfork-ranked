import { randomBytes } from "node:crypto";
import http, { type Server } from "node:http";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { MatchLog } from "@warfork-ranked/shared";
import {
  competitions,
  createDb,
  createPool,
  cupMatches,
  cupRegistrations,
  playerBans,
  playerModeration,
  playerXp,
  runMigrations,
  seedDatabase,
  slurAllowlist,
  slurRules,
  xpEvents,
  type AdminJob,
  type Database,
} from "@warfork-ranked/db";
import { executeClaimedAdminJob } from "../src/admin/jobRunner.js";
import { loadWorkspaceEnv, parseWorkerEnv } from "../src/env.js";
import {
  generateApiToken,
  hashApiToken,
  type AuthenticatedServer,
} from "../src/http/auth.js";
import {
  createInternalApiServer,
  startInternalApiServer,
  stopInternalApiServer,
} from "../src/http/server.js";
import { redactMatchIngestNames } from "../src/ingest/moderation.js";
import { ingestMatch, type IngestMatchResult } from "../src/ingest/processor.js";
import {
  buildRegionRatingsSnapshot,
  computeSnapshotVersion,
  getRegionRatingsSnapshot,
  type PlayerXpSnapshotSummary,
  type RegionRatingsSnapshot,
} from "../src/ingest/ranks.js";
import {
  awardCupXpTx,
  recalculateXp,
  reconcileCompletedCupXp,
  type PlayerMatchXpDelta,
} from "../src/ingest/xp.js";
import { RATING_REPLAY_ADVISORY_LOCK_KEY } from "../src/ingest/applyDuelRating.js";
import { createR2Uploader } from "../src/storage/r2.js";

function buildDatabaseUrlForDb(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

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

function makeSampleMatchLog(overrides: Partial<MatchLog> = {}): MatchLog {
  return {
    schemaVersion: 1,
    matchUuid: "1787850600_duel_wfdm12_xp_unit",
    serverSlug: "eu-duel-1",
    gametype: "duel",
    gametypeVariant: "duel_ranked",
    map: "wfdm12",
    startedAt: "2026-08-27T17:10:00Z",
    endedAt: "2026-08-27T17:20:00Z",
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
        score: 14,
        players: [
          {
            steamId: "76561198000000001",
            clientNum: 0,
            rawName: "^1ESCAPE^7 twinks",
            isBot: false,
            score: 14,
            frags: 14,
            deaths: 9,
            suicides: 0,
            damageGiven: 2840,
            damageTaken: 2110,
            healthTaken: 825,
            armorTaken: 1150,
            items: {
              megaHealth: 6,
              redArmor: 8,
              yellowArmor: 11,
              greenArmor: 5,
              armorShards: 19,
            },
            weapons: {},
          },
        ],
      },
      {
        teamIndex: 1,
        score: 9,
        players: [
          {
            steamId: "76561198000000002",
            clientNum: 1,
            rawName: "^4TETO^7 Maine",
            isBot: false,
            score: 9,
            frags: 9,
            deaths: 14,
            suicides: 1,
            damageGiven: 2110,
            damageTaken: 2840,
            healthTaken: 640,
            armorTaken: 890,
            items: {
              megaHealth: 3,
              redArmor: 4,
              yellowArmor: 9,
              greenArmor: 7,
              armorShards: 12,
            },
            weapons: {},
          },
        ],
      },
    ],
    ...overrides,
  };
}

function httpRequest(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path,
        headers: {
          ...headers,
          ...(body !== undefined
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(body).toString(),
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: res.headers,
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

describe("Phase 7 Worker XP unit tests", () => {
  it("attaches xpSummaries to rated and cross-region unrated players and reflects XP in snapshot version", () => {
    const rows = [
      {
        steamId: "76561198000000001",
        mapName: "all",
        displayRating: 1650,
        wins: 8,
        isProvisional: false,
        matchesPlayed: 10,
      },
    ];

    const xpSummaries = new Map<string, PlayerXpSnapshotSummary>([
      [
        "76561198000000001",
        {
          level: 5,
          totalXp: 1250,
          xpIntoLevel: 190,
          xpToNextLevel: 300,
          rank: 1,
        },
      ],
      [
        "76561198000000099",
        {
          level: 3,
          totalXp: 600,
          xpIntoLevel: 90,
          xpToNextLevel: 280,
          rank: 2,
        },
      ],
    ]);

    const snap = buildRegionRatingsSnapshot(rows, ["wfdm12"], {
      region: "eu-west",
      xpSummaries,
    });

    expect(snap.players["76561198000000001"]?.xp).toEqual({
      level: 5,
      totalXp: 1250,
      xpIntoLevel: 190,
      xpToNextLevel: 300,
      rank: 1,
    });
    // Cross-region player with no EU ratings still gets an entry with global XP
    expect(snap.players["76561198000000099"]).toEqual({
      overall: null,
      maps: {},
      xp: {
        level: 3,
        totalXp: 600,
        xpIntoLevel: 90,
        xpToNextLevel: 280,
        rank: 2,
      },
    });

    const updatedVersion = computeSnapshotVersion({
      ...snap,
      players: {
        ...snap.players,
        "76561198000000001": {
          ...snap.players["76561198000000001"]!,
          xp: {
            ...snap.players["76561198000000001"]!.xp!,
            totalXp: 1500,
          },
        },
      },
    });
    expect(updatedVersion).not.toBe(snap.version);
  });

  it("redacts obscured and hidden-ban player names on xpDeltas in redactMatchIngestNames", async () => {
    const bannedSteam = "76561198000000099";
    const cleanSteam = "76561198000000001";

    const mockDb = {
      select: () => ({
        from: (table: unknown) => {
          if (table === slurRules) {
            return { where: async () => [] };
          }
          if (table === slurAllowlist) {
            return Promise.resolve([]);
          }
          if (table === playerModeration) {
            return { where: async () => [] };
          }
          if (table === playerBans) {
            return { where: async () => [{ steamId: bannedSteam }] };
          }
          throw new Error("Unexpected table");
        },
      }),
    } as unknown as Database;

    const xpDeltas: PlayerMatchXpDelta[] = [
      {
        steamId: bannedSteam,
        rawName: "^1HiddenPlayer",
        cleanName: "HiddenPlayer",
        xpGained: 250,
        matchXpGained: 250,
        achievementXpGained: 0,
        levelBefore: 1,
        levelAfter: 2,
        totalXpBefore: 0,
        totalXpAfter: 250,
        forfeited: false,
        breakdown: [],
        summary: "Duel +30",
      },
      {
        steamId: cleanSteam,
        rawName: "^2CleanPlayer",
        cleanName: "CleanPlayer",
        xpGained: 150,
        matchXpGained: 150,
        achievementXpGained: 0,
        levelBefore: 1,
        levelAfter: 1,
        totalXpBefore: 0,
        totalXpAfter: 150,
        forfeited: false,
        breakdown: [],
        summary: "Duel +30",
      },
    ];

    const redacted = await redactMatchIngestNames(mockDb, [], [], xpDeltas);
    expect(redacted.xp).toHaveLength(2);
    expect(redacted.xp[0]?.rawName).toBe("[Redacted]");
    expect(redacted.xp[0]?.cleanName).toBe("[Redacted]");
    expect(redacted.xp[1]?.rawName).toBe("^2CleanPlayer");
    expect(redacted.xp[1]?.cleanName).toBe("CleanPlayer");
  });

  it("exposes xp in /api/internal/ratings and /api/internal/matches/ingest (including xp: [] on skipped matches)", async () => {
    const token = generateApiToken();
    const serverRecord: AuthenticatedServer = {
      id: 1,
      slug: "eu-duel-1",
      name: "EU Duel 1",
      region: "eu-west",
      isActive: true,
      apiTokenHash: hashApiToken(token),
    };

    const sampleSnapshot: RegionRatingsSnapshot = {
      version: "abcdef0123456789",
      region: "eu-west",
      regionLabel: "EU",
      gametype: "duel",
      seasonId: "all-time",
      registeredMaps: ["wfdm12"],
      players: {
        "76561198000000001": {
          overall: null,
          maps: {},
          xp: {
            level: 4,
            totalXp: 900,
            xpIntoLevel: 120,
            xpToNextLevel: 290,
            rank: 1,
          },
        },
      },
    };

    const sampleXpDelta: PlayerMatchXpDelta = {
      steamId: "76561198000000001",
      rawName: "^1ESCAPE^7 twinks",
      cleanName: "ESCAPE twinks",
      xpGained: 150,
      matchXpGained: 115,
      achievementXpGained: 35,
      levelBefore: 1,
      levelAfter: 2,
      totalXpBefore: 150,
      totalXpAfter: 300,
      forfeited: false,
      breakdown: [],
      summary: "Duel +30, Win +15",
    };

    let nextIngest: IngestMatchResult = {
      status: "ingested",
      matchUuid: "1787850600_duel_wfdm12_xp_unit",
      matchId: 77,
      region: "eu-west",
      mapName: "wfdm12",
      isRanked: true,
      unrankedReason: null,
      winnerTeam: 0,
      demoFilename: null,
      ratingResult: null,
      mapRatingResult: null,
      rankDeltas: [],
      achievements: [],
      xpDeltas: [sampleXpDelta],
    };

    const srv: Server = createInternalApiServer({
      findServerByTokenHashFn: async (hash) =>
        hash === serverRecord.apiTokenHash ? serverRecord : null,
      getSnapshotFn: async () => sampleSnapshot,
      ingestMatchFn: async () => nextIngest,
      redactMatchIngestNamesFn: async (players, achievements, xp = []) => ({
        players: [...players],
        achievements: [...achievements],
        xp: xp.map((x) => ({
          ...x,
          rawName: "RedactedName",
          cleanName: "RedactedName",
        })),
      }),
      now: () => Date.parse("2026-08-27T17:25:00Z"),
    });

    const port = await startInternalApiServer(srv, "127.0.0.1", 0);
    try {
      const ratingsRes = await httpRequest(port, "GET", "/api/internal/ratings", {
        Authorization: `Bearer ${token}`,
      });
      expect(ratingsRes.status).toBe(200);
      const ratingsJson = JSON.parse(ratingsRes.body) as RegionRatingsSnapshot;
      expect(ratingsJson.players["76561198000000001"]?.xp?.level).toBe(4);
      expect(ratingsJson.players["76561198000000001"]?.xp?.rank).toBe(1);

      const ingestRes = await httpRequest(
        port,
        "POST",
        "/api/internal/matches/ingest",
        { Authorization: `Bearer ${token}` },
        JSON.stringify(makeSampleMatchLog()),
      );
      expect(ingestRes.status).toBe(200);
      const ingestJson = JSON.parse(ingestRes.body) as {
        xp: PlayerMatchXpDelta[];
      };
      expect(ingestJson.xp).toHaveLength(1);
      expect(ingestJson.xp[0]?.rawName).toBe("RedactedName");
      expect(ingestJson.xp[0]?.xpGained).toBe(150);

      // Skipped match returns xp: []
      nextIngest = {
        status: "skipped_non_standard_timelimit",
        matchUuid: "1787850600_duel_wfdm12_xp_unit",
        matchId: null,
        region: "eu-west",
        mapName: "wfdm12",
        unrankedReason: "non_standard_timelimit",
      };
      const skippedRes = await httpRequest(
        port,
        "POST",
        "/api/internal/matches/ingest",
        { Authorization: `Bearer ${token}` },
        JSON.stringify(makeSampleMatchLog()),
      );
      expect(skippedRes.status).toBe(200);
      const skippedJson = JSON.parse(skippedRes.body) as {
        skipped: boolean;
        xp: unknown[];
      };
      expect(skippedJson.skipped).toBe(true);
      expect(skippedJson.xp).toEqual([]);
    } finally {
      await stopInternalApiServer(srv);
    }
  });

  it("dispatches xp.recalculate admin job and stores summary in resultJson", async () => {
    const ownerSteam = "76561198139745024";
    const updates: Array<Record<string, unknown>> = [];
    const mockDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [{ role: "owner", isActive: true }],
          }),
        }),
      }),
      update: () => ({
        set: (vals: Record<string, unknown>) => ({
          where: async () => {
            updates.push(vals);
          },
        }),
      }),
      insert: () => ({
        values: async () => {},
      }),
    } as unknown as Database;

    const recalcXpSpy = vi.fn(async () => ({
      matchesReplayed: 42,
      cupsReplayed: 3,
      xpEventsCreated: 95,
      playersWithXp: 12,
      topPlayers: [],
    }));

    const env = parseWorkerEnv({
      ADMIN_OWNER_STEAM_IDS: ownerSteam,
    });
    const job: AdminJob = {
      id: 99,
      type: "xp.recalculate",
      status: "running",
      requestedBySteamId: ownerSteam,
      targetServerId: null,
      paramsJson: { gametype: "duel", seasonId: "all-time" },
      resultJson: null,
      errorText: null,
      createdAt: new Date(),
      startedAt: new Date(),
      workerHeartbeatAt: null,
      finishedAt: null,
    };

    await executeClaimedAdminJob(mockDb, job, {
      env,
      r2Uploader: createR2Uploader(env),
      sftpAuth: {},
      recalculateXpFn: recalcXpSpy,
    });

    expect(recalcXpSpy).toHaveBeenCalledTimes(1);
    expect(recalcXpSpy).toHaveBeenCalledWith(mockDb, {
      gametype: "duel",
      seasonId: "all-time",
    });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      status: "succeeded",
      resultJson: {
        matchesReplayed: 42,
        cupsReplayed: 3,
        xpEventsCreated: 95,
        playersWithXp: 12,
      },
    });
  });

  it("acquires pg_advisory_xact_lock_shared(RATING_REPLAY_ADVISORY_LOCK_KEY) at the start of awardCupXpTx", async () => {
    const executedSql: unknown[] = [];
    const mockTx = {
      execute: vi.fn(async (query: unknown) => {
        executedSql.push(query);
        return { rows: [] };
      }),
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [],
          }),
        }),
      }),
    };

    const res = await awardCupXpTx(
      mockTx as unknown as Parameters<typeof awardCupXpTx>[0],
      123,
    );
    expect(res).toEqual({
      competitionId: 123,
      eventsInserted: 0,
      playersUpdated: 0,
    });
    expect(mockTx.execute).toHaveBeenCalledTimes(1);
    const firstQuery = executedSql[0] as { queryChunks?: unknown[] };
    const serialized = JSON.stringify(firstQuery);
    expect(serialized).toContain("pg_advisory_xact_lock_shared");
    expect(serialized).toContain(String(RATING_REPLAY_ADVISORY_LOCK_KEY));
  });
});

const pgAvailable = await probePostgresConnection();

describe.runIf(pgAvailable)(
  "Phase 7 Worker XP integration & deterministic replay parity",
  () => {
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
        throw new Error("DATABASE_URL must be set to run XP integration tests");
      }

      adminBaseUrl = baseUrl;
      testDbName = `warfork_ranked_xp_test_${randomBytes(6).toString("hex")}`;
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
          await adminPool.query(
            `DROP DATABASE IF EXISTS "${testDbName}" WITH (FORCE)`,
          );
        } finally {
          await adminPool.end();
        }
      }
    }, 30_000);

    it("persists live match XP, enforces forfeit loser 0 XP, awards idempotent cup XP, and matches recalculateXp 1:1", async () => {
      const pA = "76561198000000101";
      const pB = "76561198000000102";

      // 1. Forfeit match: pA wins by forfeit, pB forfeits -> pB gets 0 match XP
      const forfeitMatch = await ingestMatch(
        db,
        makeSampleMatchLog({
          matchUuid: "xp_test_match_1_forfeit",
          map: "wfdm12",
          startedAt: "2026-08-27T10:00:00Z",
          endedAt: "2026-08-27T10:03:00Z",
          durationSeconds: 180,
          forfeit: true,
          forfeitWinnerTeam: 0,
          teams: [
            {
              teamIndex: 0,
              score: 5,
              players: [
                {
                  steamId: pA,
                  clientNum: 0,
                  rawName: "Alpha",
                  isBot: false,
                  score: 5,
                  frags: 5,
                  deaths: 1,
                  suicides: 0,
                  damageGiven: 900,
                  damageTaken: 300,
                  healthTaken: 100,
                  armorTaken: 100,
                  items: {
                    megaHealth: 0,
                    redArmor: 0,
                    yellowArmor: 0,
                    greenArmor: 0,
                    armorShards: 0,
                  },
                  weapons: {},
                },
              ],
            },
            {
              teamIndex: 1,
              score: 1,
              players: [
                {
                  steamId: pB,
                  clientNum: 1,
                  rawName: "Bravo",
                  isBot: false,
                  score: 1,
                  frags: 1,
                  deaths: 5,
                  suicides: 0,
                  damageGiven: 300,
                  damageTaken: 900,
                  healthTaken: 50,
                  armorTaken: 50,
                  items: {
                    megaHealth: 0,
                    redArmor: 0,
                    yellowArmor: 0,
                    greenArmor: 0,
                    armorShards: 0,
                  },
                  weapons: {},
                },
              ],
            },
          ],
        }),
        { skipCupAutoPull: true },
      );

      expect(forfeitMatch.status).toBe("ingested");
      if (forfeitMatch.status !== "ingested") return;

      const deltaA1 = forfeitMatch.xpDeltas?.find((d) => d.steamId === pA);
      const deltaB1 = forfeitMatch.xpDeltas?.find((d) => d.steamId === pB);
      expect(deltaA1?.matchXpGained).toBeGreaterThan(0);
      expect(deltaA1?.forfeited).toBe(false);
      expect(deltaB1?.matchXpGained).toBe(0);
      expect(deltaB1?.forfeited).toBe(true);

      // 2. Normal match on same map & same UTC day: pB wins -> pB should STILL get
      // first_map, new_opponent, first_match_of_day, first_win_of_day because prior
      // match was a forfeit loss!
      const secondMatch = await ingestMatch(
        db,
        makeSampleMatchLog({
          matchUuid: "xp_test_match_2_normal",
          map: "wfdm12",
          startedAt: "2026-08-27T11:00:00Z",
          endedAt: "2026-08-27T11:10:00Z",
          durationSeconds: 600,
          forfeit: false,
          forfeitWinnerTeam: null,
          teams: [
            {
              teamIndex: 0,
              score: 10,
              players: [
                {
                  steamId: pA,
                  clientNum: 0,
                  rawName: "Alpha",
                  isBot: false,
                  score: 10,
                  frags: 10,
                  deaths: 12,
                  suicides: 0,
                  damageGiven: 2000,
                  damageTaken: 2200,
                  healthTaken: 400,
                  armorTaken: 500,
                  items: {
                    megaHealth: 0,
                    redArmor: 0,
                    yellowArmor: 0,
                    greenArmor: 0,
                    armorShards: 0,
                  },
                  weapons: {},
                },
              ],
            },
            {
              teamIndex: 1,
              score: 12,
              players: [
                {
                  steamId: pB,
                  clientNum: 1,
                  rawName: "Bravo",
                  isBot: false,
                  score: 12,
                  frags: 12,
                  deaths: 10,
                  suicides: 0,
                  damageGiven: 2200,
                  damageTaken: 2000,
                  healthTaken: 450,
                  armorTaken: 550,
                  items: {
                    megaHealth: 0,
                    redArmor: 0,
                    yellowArmor: 0,
                    greenArmor: 0,
                    armorShards: 0,
                  },
                  weapons: {},
                },
              ],
            },
          ],
        }),
        { skipCupAutoPull: true },
      );

      expect(secondMatch.status).toBe("ingested");
      if (secondMatch.status !== "ingested") return;

      const deltaB2 = secondMatch.xpDeltas?.find((d) => d.steamId === pB);
      const b2Sources = new Set(deltaB2?.breakdown.map((i) => i.source));
      expect(b2Sources.has("first_map")).toBe(true);
      expect(b2Sources.has("new_opponent")).toBe(true);
      expect(b2Sources.has("first_match_of_day")).toBe(true);
      expect(b2Sources.has("first_win_of_day")).toBe(true);
      expect(b2Sources.has("close_match")).toBe(true);

      // 3. Completed Cup XP idempotency
      const cupStartsAt = new Date("2026-08-27T13:00:00Z");
      const cupCompletedAt = new Date("2026-08-27T15:00:00Z");
      const [comp] = await db
        .insert(competitions)
        .values({
          slug: "xp-test-cup-1",
          title: "XP Test Cup",
          type: "cup",
          gametype: "duel",
          superRegion: "eu",
          regions: ["eu-west"],
          mappoolSlugs: ["wfdm12"],
          startsAt: cupStartsAt,
          status: "completed",
          createdBySteamId: pA,
          winnerSteamId: pA,
          runnerUpSteamId: pB,
          completedAt: cupCompletedAt,
          endsAt: cupCompletedAt,
        })
        .returning({ id: competitions.id });

      await db.insert(cupRegistrations).values([
        { competitionId: comp!.id, steamId: pA, status: "checked_in" },
        { competitionId: comp!.id, steamId: pB, status: "checked_in" },
      ]);
      await db.insert(cupMatches).values({
        competitionId: comp!.id,
        matchKey: "GF-1",
        bracketSection: "grand_final",
        roundNumber: 1,
        matchOrder: 1,
        stageLabel: "Grand Final",
        bestOf: 1,
        status: "completed",
        player1SteamId: pA,
        player2SteamId: pB,
        winnerSteamId: pA,
        loserSteamId: pB,
      });

      const firstAward = await db.transaction((tx) =>
        awardCupXpTx(tx, comp!.id),
      );
      expect(firstAward.eventsInserted).toBe(4); // 2 participation + 2 podium
      expect(firstAward.playersUpdated).toBe(2);

      // Second run (via reconcileCompletedCupXp) must be 100% idempotent
      const secondAward = await reconcileCompletedCupXp(db);
      expect(secondAward.cupsChecked).toBe(1);
      expect(secondAward.eventsInserted).toBe(0);
      expect(secondAward.playersUpdated).toBe(0);

      // 4. Verify snapshot includes XP and global rank even in another region
      const naSnap = await getRegionRatingsSnapshot(db, { region: "na-east" });
      expect(naSnap.players[pA]?.xp?.totalXp).toBeGreaterThan(0);
      expect(naSnap.players[pA]?.xp?.rank).toBe(1);
      expect(naSnap.players[pB]?.xp?.rank).toBe(2);

      // 5. Capture live state and verify recalculateXp matches 1:1
      const captureXpState = async () => {
        const summaries = await db
          .select({
            steamId: playerXp.steamId,
            totalXp: playerXp.totalXp,
            level: playerXp.level,
            matchesXpCount: playerXp.matchesXpCount,
            categoryTotalsJson: playerXp.categoryTotalsJson,
            lastXpAt: playerXp.lastXpAt,
          })
          .from(playerXp)
          .orderBy(asc(playerXp.steamId));

        const events = await db
          .select({
            steamId: xpEvents.steamId,
            sourceType: xpEvents.sourceType,
            eventKey: xpEvents.eventKey,
            matchId: xpEvents.matchId,
            competitionId: xpEvents.competitionId,
            achievementId: xpEvents.achievementId,
            xpAmount: xpEvents.xpAmount,
            levelBefore: xpEvents.levelBefore,
            levelAfter: xpEvents.levelAfter,
            totalXpAfter: xpEvents.totalXpAfter,
            breakdownJson: xpEvents.breakdownJson,
            awardedAt: xpEvents.awardedAt,
          })
          .from(xpEvents)
          .orderBy(asc(xpEvents.steamId), asc(xpEvents.awardedAt), asc(xpEvents.eventKey));

        return { summaries, events };
      };

      const liveState = await captureXpState();
      const recalcSummary = await recalculateXp(db);
      expect(recalcSummary.matchesReplayed).toBe(2);
      expect(recalcSummary.cupsReplayed).toBe(1);
      expect(recalcSummary.playersWithXp).toBe(2);

      const replayedState = await captureXpState();
      expect(replayedState.summaries).toEqual(liveState.summaries);
      expect(replayedState.events).toEqual(liveState.events);

      // Verify pB has no xp_events for the forfeited match
      const pBForfeitEvent = await db
        .select({ id: xpEvents.id })
        .from(xpEvents)
        .where(eq(xpEvents.eventKey, `match:${forfeitMatch.matchId}`))
        .orderBy(asc(xpEvents.steamId));
      expect(pBForfeitEvent).toHaveLength(1); // Only pA
    });

    it("maintains 1:1 live-vs-replay XP parity on same-region and cross-region out-of-order match ingestion", async () => {
      const pC = "76561198000000201";
      const pD = "76561198000000202";
      const pE = "76561198000000203";

      const makePlayerEntry = (
        steamId: string,
        clientNum: number,
        rawName: string,
        score: number,
        deaths: number,
      ) => ({
        steamId,
        clientNum,
        rawName,
        isBot: false,
        score,
        frags: score,
        deaths,
        suicides: 0,
        damageGiven: score * 200,
        damageTaken: deaths * 200,
        healthTaken: 200,
        armorTaken: 200,
        items: {
          megaHealth: 1,
          redArmor: 1,
          yellowArmor: 1,
          greenArmor: 1,
          armorShards: 1,
        },
        weapons: {},
      });

      const captureXpState = async () => {
        const summaries = await db
          .select({
            steamId: playerXp.steamId,
            totalXp: playerXp.totalXp,
            level: playerXp.level,
            matchesXpCount: playerXp.matchesXpCount,
            categoryTotalsJson: playerXp.categoryTotalsJson,
            lastXpAt: playerXp.lastXpAt,
          })
          .from(playerXp)
          .orderBy(asc(playerXp.steamId));

        const events = await db
          .select({
            steamId: xpEvents.steamId,
            sourceType: xpEvents.sourceType,
            eventKey: xpEvents.eventKey,
            matchId: xpEvents.matchId,
            competitionId: xpEvents.competitionId,
            achievementId: xpEvents.achievementId,
            xpAmount: xpEvents.xpAmount,
            levelBefore: xpEvents.levelBefore,
            levelAfter: xpEvents.levelAfter,
            totalXpAfter: xpEvents.totalXpAfter,
            breakdownJson: xpEvents.breakdownJson,
            awardedAt: xpEvents.awardedAt,
          })
          .from(xpEvents)
          .orderBy(
            asc(xpEvents.steamId),
            asc(xpEvents.awardedAt),
            asc(xpEvents.eventKey),
          );

        return { summaries, events };
      };

      // 1. Ingest a newer EU match first (12:10 UTC): pC beats pD on wfdm14
      const newerEu = await ingestMatch(
        db,
        makeSampleMatchLog({
          matchUuid: "xp_ooo_newer_eu",
          serverSlug: "eu-duel-1",
          map: "wfdm14",
          startedAt: "2026-08-28T12:00:00Z",
          endedAt: "2026-08-28T12:10:00Z",
          teams: [
            { teamIndex: 0, score: 15, players: [makePlayerEntry(pC, 0, "Charlie", 15, 8)] },
            { teamIndex: 1, score: 8, players: [makePlayerEntry(pD, 1, "Delta", 8, 15)] },
          ],
        }),
        { skipCupAutoPull: true },
      );
      expect(newerEu.status).toBe("ingested");

      // 2. Ingest an earlier same-region EU match (11:10 UTC): pC beats pD on wfdm14
      // This should trigger XP replay so the 11:10 match gets first_map/new_opponent/daily
      // and the 12:10 match gets win_streak (+5) without duplicate discovery/daily bonuses!
      const earlierEu = await ingestMatch(
        db,
        makeSampleMatchLog({
          matchUuid: "xp_ooo_earlier_eu",
          serverSlug: "eu-duel-1",
          map: "wfdm14",
          startedAt: "2026-08-28T11:00:00Z",
          endedAt: "2026-08-28T11:10:00Z",
          teams: [
            { teamIndex: 0, score: 14, players: [makePlayerEntry(pC, 0, "Charlie", 14, 10)] },
            { teamIndex: 1, score: 10, players: [makePlayerEntry(pD, 1, "Delta", 10, 14)] },
          ],
        }),
        { skipCupAutoPull: true },
      );
      expect(earlierEu.status).toBe("ingested");
      if (earlierEu.status !== "ingested") return;
      expect(earlierEu.outOfOrderReplayed).toBe(true);

      const pCEarlierDelta = earlierEu.xpDeltas?.find((d) => d.steamId === pC);
      expect(pCEarlierDelta?.breakdown.some((i) => i.source === "first_map")).toBe(true);
      expect(pCEarlierDelta?.breakdown.some((i) => i.source === "first_win_of_day")).toBe(true);

      const afterSameRegionOoo = await captureXpState();
      await recalculateXp(db);
      const afterSameRegionRecalc = await captureXpState();
      expect(afterSameRegionOoo).toEqual(afterSameRegionRecalc);

      // 3. Ingest an even earlier cross-region NA match (10:10 UTC): pC beats pE on wfdm14
      // In na-east there are NO newer regional matches, so this specifically tests
      // cross-region out-of-order XP detection & replay!
      const earlierNa = await ingestMatch(
        db,
        makeSampleMatchLog({
          matchUuid: "xp_ooo_earlier_na",
          serverSlug: "na-east-1",
          map: "wfdm14",
          startedAt: "2026-08-28T10:00:00Z",
          endedAt: "2026-08-28T10:10:00Z",
          teams: [
            { teamIndex: 0, score: 12, players: [makePlayerEntry(pC, 0, "Charlie", 12, 6)] },
            { teamIndex: 1, score: 6, players: [makePlayerEntry(pE, 1, "Echo", 6, 12)] },
          ],
        }),
        { skipCupAutoPull: true },
      );
      expect(earlierNa.status).toBe("ingested");
      if (earlierNa.status !== "ingested") return;

      const pCEarlierNaDelta = earlierNa.xpDeltas?.find((d) => d.steamId === pC);
      expect(pCEarlierNaDelta?.breakdown.some((i) => i.source === "first_map")).toBe(true);
      expect(pCEarlierNaDelta?.breakdown.some((i) => i.source === "first_win_of_day")).toBe(true);

      const afterCrossRegionOoo = await captureXpState();
      await recalculateXp(db);
      const afterCrossRegionRecalc = await captureXpState();
      expect(afterCrossRegionOoo).toEqual(afterCrossRegionRecalc);
    });
  },
);
