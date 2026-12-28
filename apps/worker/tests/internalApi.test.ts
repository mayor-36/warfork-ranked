import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http, { type Server } from "node:http";
import type { MatchLog } from "@warfork-ranked/shared";
import {
  extractBearerToken,
  generateApiToken,
  hashApiToken,
  verifyApiTokenHash,
  type AuthenticatedServer,
} from "../src/http/auth.js";
import {
  createInternalApiServer,
  DEFAULT_INTERNAL_HEADERS_TIMEOUT_MS,
  DEFAULT_INTERNAL_KEEP_ALIVE_TIMEOUT_MS,
  DEFAULT_INTERNAL_REQUEST_TIMEOUT_MS,
  MAX_INTERNAL_BODY_BYTES,
  startInternalApiServer,
  stopInternalApiServer,
} from "../src/http/server.js";
import { normalizeClientIp } from "../src/http/rateLimit.js";
import type { ClipPermissionsSnapshot } from "../src/clips/permissions.js";
import type { IngestMatchResult } from "../src/ingest/processor.js";
import type { ModerationSnapshot } from "../src/ingest/moderation.js";
import type { RegionRatingsSnapshot } from "../src/ingest/ranks.js";

function createSampleMatchLog(overrides: Partial<MatchLog> = {}): MatchLog {
  return {
    schemaVersion: 1,
    matchUuid: "1787850600_duel_wfdm12_a4f9c2",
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

describe("API token auth helpers", () => {
  it("generates wfr_ tokens, hashes with SHA-256, and verifies in constant time", () => {
    const token = generateApiToken();
    expect(token.startsWith("wfr_")).toBe(true);
    expect(token.length).toBeGreaterThan(20);

    const hash = hashApiToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyApiTokenHash(token, hash)).toBe(true);
    expect(verifyApiTokenHash(`${token}x`, hash)).toBe(false);
    expect(verifyApiTokenHash(token, "not-a-hex-hash")).toBe(false);
  });

  it("extracts Bearer tokens case-insensitively", () => {
    expect(extractBearerToken("Bearer wfr_abc123")).toBe("wfr_abc123");
    expect(extractBearerToken("bearer   wfr_xyz  ")).toBe("wfr_xyz");
    expect(extractBearerToken("Basic abc")).toBeNull();
    expect(extractBearerToken(undefined)).toBeNull();
  });
});

describe("Worker internal HTTP API", () => {
  const activeToken = generateApiToken();
  const inactiveToken = generateApiToken();

  const activeServer: AuthenticatedServer = {
    id: 1,
    slug: "eu-duel-1",
    name: "EU Duel 1",
    region: "eu-west",
    isActive: true,
    apiTokenHash: hashApiToken(activeToken),
  };

  const inactiveServer: AuthenticatedServer = {
    id: 2,
    slug: "eu-duel-2",
    name: "EU Duel 2",
    region: "eu-west",
    isActive: false,
    apiTokenHash: hashApiToken(inactiveToken),
  };

  const sampleSnapshot: RegionRatingsSnapshot = {
    version: "0123456789abcdef",
    region: "eu-west",
    regionLabel: "EU",
    gametype: "duel",
    seasonId: "all-time",
    registeredMaps: ["wfdm12"],
    players: {
      "76561198000000001": {
        overall: {
          displayRating: 1642,
          rank: 4,
          isProvisional: false,
          matchesPlayed: 10,
          provisionalThreshold: 5,
        },
        maps: {},
      },
    },
  };

  let nextIngestResult: IngestMatchResult = {
    status: "ingested",
    matchUuid: "1787850600_duel_wfdm12_a4f9c2",
    matchId: 101,
    region: "eu-west",
    mapName: "wfdm12",
    isRanked: true,
    unrankedReason: null,
    winnerTeam: 0,
    demoFilename: null,
    ratingResult: null,
    mapRatingResult: null,
    rankDeltas: [
      {
        steamId: "76561198000000001",
        rawName: "^1ESCAPE^7 twinks",
        cleanName: "ESCAPE twinks",
        teamIndex: 0,
        score: 14,
        overall: {
          scope: "all",
          provisionalThreshold: 5,
          displayBefore: 1642,
          displayAfter: 1661,
          displayDelta: 19,
          rankBefore: 4,
          rankAfter: 3,
          rankDelta: 1,
          wasProvisional: false,
          isProvisional: false,
          matchesPlayedBefore: 10,
          matchesPlayedAfter: 11,
        },
        map: {
          scope: "wfdm12",
          provisionalThreshold: 3,
          displayBefore: 1710,
          displayAfter: 1724,
          displayDelta: 14,
          rankBefore: 2,
          rankAfter: 2,
          rankDelta: 0,
          wasProvisional: false,
          isProvisional: false,
          matchesPlayedBefore: 5,
          matchesPlayedAfter: 6,
        },
      },
    ],
  };

  const sampleModerationSnapshot: ModerationSnapshot = {
    version: "fedcba9876543210",
    generatedAt: "2026-12-21T19:00:00.000Z",
    bans: [
      { steamId: "76561198000000099", expiresAt: null },
      { steamId: "76561198000000098", expiresAt: 1798000000 },
    ],
    slurRules: [{ id: 1, normalizedTerm: "badwordtest", matchMode: "substring" }],
    allowlist: ["safeword"],
  };

  const sampleClipPermsSnapshot: ClipPermissionsSnapshot = {
    version: "1122334455667788",
    generatedAt: "2026-12-22T01:00:00.000Z",
    allowedSteamIds: ["76561198000000001", "76561198000000002"],
  };

  const ingestSpy = vi.fn(async () => nextIngestResult);
  const getSnapshotSpy = vi.fn(async () => sampleSnapshot);
  const getModSnapshotSpy = vi.fn(async () => sampleModerationSnapshot);
  const getClipPermsSnapshotSpy = vi.fn(async () => sampleClipPermsSnapshot);
  const recordModEventsSpy = vi.fn(async (_serverId: number, events: readonly unknown[]) => events.length);

  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = createInternalApiServer({
      findServerByTokenHashFn: async (tokenHash) => {
        if (tokenHash === activeServer.apiTokenHash) return activeServer;
        if (tokenHash === inactiveServer.apiTokenHash) return inactiveServer;
        return null;
      },
      getSnapshotFn: getSnapshotSpy,
      ingestMatchFn: ingestSpy,
      getModerationSnapshotFn: getModSnapshotSpy,
      getClipPermissionsSnapshotFn: getClipPermsSnapshotSpy,
      recordModerationEventsFn: recordModEventsSpy,
      now: () => Date.parse("2026-08-27T17:25:00Z"),
    });
    const port = await startInternalApiServer(server, "127.0.0.1", 0);
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await stopInternalApiServer(server);
  });

  it("serves /api/internal/health and enforces auth/methods", async () => {
    const health = await fetch(`${baseUrl}/api/internal/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok" });

    const badMethod = await fetch(`${baseUrl}/api/internal/health`, { method: "POST" });
    expect(badMethod.status).toBe(405);

    const notFound = await fetch(`${baseUrl}/api/internal/unknown`);
    expect(notFound.status).toBe(404);

    const unauth = await fetch(`${baseUrl}/api/internal/ratings`);
    expect(unauth.status).toBe(401);

    const wrongToken = await fetch(`${baseUrl}/api/internal/ratings`, {
      headers: { Authorization: "Bearer wfr_invalid" },
    });
    expect(wrongToken.status).toBe(401);

    const inactive = await fetch(`${baseUrl}/api/internal/ratings`, {
      headers: { Authorization: `Bearer ${inactiveToken}` },
    });
    expect(inactive.status).toBe(403);
  });

  it("serves regional ratings with ETag and 304 Not Modified", async () => {
    const res1 = await fetch(`${baseUrl}/api/internal/ratings`, {
      headers: { Authorization: `Bearer ${activeToken}` },
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get("etag")).toBe(`"${sampleSnapshot.version}"`);
    const body1 = await res1.json();
    expect(body1).toEqual(sampleSnapshot);

    const res304 = await fetch(`${baseUrl}/api/internal/ratings`, {
      headers: {
        Authorization: `Bearer ${activeToken}`,
        "If-None-Match": `"${sampleSnapshot.version}"`,
      },
    });
    expect(res304.status).toBe(304);
  });

  it("validates, scopes, and ingests matches with rank deltas and duplicate handling", async () => {
    const mismatch = await fetch(`${baseUrl}/api/internal/matches/ingest`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${activeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(createSampleMatchLog({ serverSlug: "na-east-duel-1" })),
    });
    expect(mismatch.status).toBe(403);

    const invalidJson = await fetch(`${baseUrl}/api/internal/matches/ingest`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${activeToken}`,
        "Content-Type": "application/json",
      },
      body: "{not json",
    });
    expect(invalidJson.status).toBe(400);

    const invalidSchema = await fetch(`${baseUrl}/api/internal/matches/ingest`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${activeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ serverSlug: "eu-duel-1" }),
    });
    expect(invalidSchema.status).toBe(400);

    const oversized = await fetch(`${baseUrl}/api/internal/matches/ingest`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${activeToken}`,
        "Content-Type": "application/json",
      },
      body: "x".repeat(MAX_INTERNAL_BODY_BYTES + 100),
    });
    expect(oversized.status).toBe(413);

    const validRes = await fetch(`${baseUrl}/api/internal/matches/ingest`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${activeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(createSampleMatchLog()),
    });
    expect(validRes.status).toBe(200);
    const validJson = (await validRes.json()) as {
      status: string;
      matchUuid: string;
      region: string;
      regionLabel: string;
      map: string;
      isRanked: boolean;
      players: unknown[];
    };
    expect(validJson).toMatchObject({
      status: "ingested",
      matchUuid: "1787850600_duel_wfdm12_a4f9c2",
      region: "eu-west",
      regionLabel: "EU",
      map: "wfdm12",
      isRanked: true,
    });
    expect(validJson.players).toHaveLength(1);
    expect(ingestSpy).toHaveBeenCalledWith(
      expect.objectContaining({ serverSlug: "eu-duel-1" }),
      expect.objectContaining({
        expectedServerSlug: "eu-duel-1",
        includeRankDeltas: true,
      }),
    );

    nextIngestResult = {
      status: "skipped_duplicate",
      matchUuid: "1787850600_duel_wfdm12_a4f9c2",
      matchId: 101,
    };
    const dupRes = await fetch(`${baseUrl}/api/internal/matches/ingest`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${activeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(createSampleMatchLog()),
    });
    expect(dupRes.status).toBe(200);
    expect(await dupRes.json()).toEqual({
      status: "duplicate",
      matchUuid: "1787850600_duel_wfdm12_a4f9c2",
      matchId: 101,
    });

    nextIngestResult = {
      status: "skipped_bot",
      matchUuid: "1787850600_duel_wfdm12_bot001",
      matchId: null,
      mapName: "wfdm12",
      unrankedReason: "bot_present",
    };
    const botMatch = createSampleMatchLog({
      matchUuid: "1787850600_duel_wfdm12_bot001",
    });
    botMatch.teams[1]!.players[0]!.isBot = true;
    botMatch.teams[1]!.players[0]!.steamId = null;

    const botRes = await fetch(`${baseUrl}/api/internal/matches/ingest`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${activeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(botMatch),
    });
    expect(botRes.status).toBe(200);
    expect(await botRes.json()).toEqual({
      status: "ingested",
      skipped: true,
      matchUuid: "1787850600_duel_wfdm12_bot001",
      matchId: null,
      region: "eu-west",
      regionLabel: "EU",
      map: "wfdm12",
      isRanked: false,
      unrankedReason: "bot_present",
      winnerTeam: 0,
      forfeit: false,
      players: [],
      achievements: [],
      xp: [],
    });
  });

  it("serves /api/internal/moderation with ETag/304 and accepts /api/internal/moderation/events", async () => {
    const unauth = await fetch(`${baseUrl}/api/internal/moderation`);
    expect(unauth.status).toBe(401);

    const modRes = await fetch(`${baseUrl}/api/internal/moderation`, {
      headers: { Authorization: `Bearer ${activeToken}` },
    });
    expect(modRes.status).toBe(200);
    expect(modRes.headers.get("etag")).toBe(`"${sampleModerationSnapshot.version}"`);
    const modJson = await modRes.json();
    expect(modJson).toEqual(sampleModerationSnapshot);
    expect(JSON.stringify(modJson)).not.toContain("reason");

    const mod304 = await fetch(`${baseUrl}/api/internal/moderation`, {
      headers: {
        Authorization: `Bearer ${activeToken}`,
        "If-None-Match": `"${sampleModerationSnapshot.version}"`,
      },
    });
    expect(mod304.status).toBe(304);

    const mod304WeakGzip = await fetch(`${baseUrl}/api/internal/moderation`, {
      headers: {
        Authorization: `Bearer ${activeToken}`,
        "If-None-Match": `W/"${sampleModerationSnapshot.version}-gzip"`,
      },
    });
    expect(mod304WeakGzip.status).toBe(304);

    const badEvents = await fetch(`${baseUrl}/api/internal/moderation/events`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${activeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ events: [] }),
    });
    expect(badEvents.status).toBe(400);

    const okEvents = await fetch(`${baseUrl}/api/internal/moderation/events`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${activeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        events: [
          {
            eventType: "slur_chat_kick",
            steamId: "76561198000000099",
            playerNameRaw: "^1Toxic",
            playerNameClean: "Toxic",
            channel: "say",
            offendingText: "badwordtest",
            matchedRuleId: 1,
            matchedTerm: "badwordtest",
            occurredAt: "2026-12-21T19:05:00Z",
          },
        ],
      }),
    });
    expect(okEvents.status).toBe(200);
    expect(await okEvents.json()).toEqual({ status: "recorded", count: 1 });
    expect(recordModEventsSpy).toHaveBeenCalledWith(
      activeServer.id,
      expect.arrayContaining([
        expect.objectContaining({
          eventType: "slur_chat_kick",
          steamId: "76561198000000099",
        }),
      ]),
    );
  });

  it("serves /api/internal/clips/permissions with Bearer auth, 405, ETag, and 304", async () => {
    const unauth = await fetch(`${baseUrl}/api/internal/clips/permissions`);
    expect(unauth.status).toBe(401);

    const badMethod = await fetch(`${baseUrl}/api/internal/clips/permissions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${activeToken}` },
    });
    expect(badMethod.status).toBe(405);

    const res = await fetch(`${baseUrl}/api/internal/clips/permissions`, {
      headers: { Authorization: `Bearer ${activeToken}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe(`"${sampleClipPermsSnapshot.version}"`);
    expect(await res.json()).toEqual(sampleClipPermsSnapshot);

    const res304 = await fetch(`${baseUrl}/api/internal/clips/permissions`, {
      headers: {
        Authorization: `Bearer ${activeToken}`,
        "If-None-Match": `"${sampleClipPermsSnapshot.version}"`,
      },
    });
    expect(res304.status).toBe(304);

    const res304WeakGzip = await fetch(`${baseUrl}/api/internal/clips/permissions`, {
      headers: {
        Authorization: `Bearer ${activeToken}`,
        "If-None-Match": `W/"${sampleClipPermsSnapshot.version}-gzip"`,
      },
    });
    expect(res304WeakGzip.status).toBe(304);
  });

  it("rejects future and expired (>30 days old) match logs on /api/internal/matches/ingest", async () => {
    const futureMatch = createSampleMatchLog({
      startedAt: "2026-08-27T18:00:00Z",
      endedAt: "2026-08-27T18:10:00Z",
    });
    const futureRes = await fetch(`${baseUrl}/api/internal/matches/ingest`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${activeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(futureMatch),
    });
    expect(futureRes.status).toBe(400);

    const oldMatch = createSampleMatchLog({
      startedAt: "2026-07-01T17:10:00Z",
      endedAt: "2026-07-01T17:20:00Z",
    });
    const oldRes = await fetch(`${baseUrl}/api/internal/matches/ingest`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${activeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(oldMatch),
    });
    expect(oldRes.status).toBe(400);
  });
});

describe("P1B-05 & P1B-12.1: Internal API rate limiting, query validation, snapshot caching, 413 framing, and timeouts", () => {
  const token = generateApiToken();
  const serverRecord: AuthenticatedServer = {
    id: 10,
    slug: "eu-duel-1",
    name: "EU Duel 1",
    region: "eu-west",
    isActive: true,
    apiTokenHash: hashApiToken(token),
  };

  it("validates ?gametype and ?season on /api/internal/ratings without calling getSnapshotFn", async () => {
    const getSnapshotSpy = vi.fn(async (): Promise<RegionRatingsSnapshot> => ({
      version: "aaaa1111bbbb2222",
      region: "eu-west",
      regionLabel: "EU",
      gametype: "duel",
      seasonId: "all-time",
      registeredMaps: ["wfdm12"],
      players: {},
    }));

    const srv = createInternalApiServer({
      findServerByTokenHashFn: async (hash) =>
        hash === serverRecord.apiTokenHash ? serverRecord : null,
      getSnapshotFn: getSnapshotSpy,
    });
    const port = await startInternalApiServer(srv, "127.0.0.1", 0);
    const url = `http://127.0.0.1:${port}`;

    try {
      const badGt = await fetch(`${url}/api/internal/ratings?gametype=ca`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(badGt.status).toBe(400);

      const longGt = await fetch(
        `${url}/api/internal/ratings?gametype=${"a".repeat(40)}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      expect(longGt.status).toBe(400);

      const badSeason = await fetch(
        `${url}/api/internal/ratings?season=random-cache-bust`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      expect(badSeason.status).toBe(400);

      expect(getSnapshotSpy).not.toHaveBeenCalled();

      const okRes = await fetch(
        `${url}/api/internal/ratings?gametype=DUEL&season=all-time`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      expect(okRes.status).toBe(200);
      expect(getSnapshotSpy).toHaveBeenCalledTimes(1);
      expect(getSnapshotSpy).toHaveBeenCalledWith({
        region: "eu-west",
        gametype: "duel",
        seasonId: "all-time",
      });
    } finally {
      await stopInternalApiServer(srv);
    }
  });

  it("caches ratings, moderation, and clip-permissions snapshots for zero-DB 304s, invalidates on ingest, and refreshes after TTL", async () => {
    let nowMs = Date.parse("2026-08-27T17:25:00Z");
    let ratingsVersion = "1111111111111111";

    const getSnapshotSpy = vi.fn(async (): Promise<RegionRatingsSnapshot> => ({
      version: ratingsVersion,
      region: "eu-west",
      regionLabel: "EU",
      gametype: "duel",
      seasonId: "all-time",
      registeredMaps: ["wfdm12"],
      players: {},
    }));
    const getModSpy = vi.fn(async (): Promise<ModerationSnapshot> => ({
      version: "2222222222222222",
      generatedAt: "2026-08-27T17:25:00.000Z",
      bans: [],
      slurRules: [],
      allowlist: [],
    }));
    const getClipSpy = vi.fn(async (): Promise<ClipPermissionsSnapshot> => ({
      version: "3333333333333333",
      generatedAt: "2026-08-27T17:25:00.000Z",
      allowedSteamIds: [],
    }));
    const ingestSpy = vi.fn(async (): Promise<IngestMatchResult> => ({
      status: "ingested",
      matchUuid: "1787850600_duel_wfdm12_a4f9c2",
      matchId: 202,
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
    }));

    const srv = createInternalApiServer({
      findServerByTokenHashFn: async (hash) =>
        hash === serverRecord.apiTokenHash ? serverRecord : null,
      getSnapshotFn: getSnapshotSpy,
      getModerationSnapshotFn: getModSpy,
      getClipPermissionsSnapshotFn: getClipSpy,
      ingestMatchFn: ingestSpy,
      ratingsCacheTtlMs: 15_000,
      moderationCacheTtlMs: 10_000,
      clipPermissionsCacheTtlMs: 10_000,
      now: () => nowMs,
    });
    const port = await startInternalApiServer(srv, "127.0.0.1", 0);
    const url = `http://127.0.0.1:${port}`;

    try {
      // Ratings: 200 -> 304 -> 200 all served from cache (1 DB call)
      const r1 = await fetch(`${url}/api/internal/ratings`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(r1.status).toBe(200);
      const r2 = await fetch(`${url}/api/internal/ratings`, {
        headers: {
          Authorization: `Bearer ${token}`,
          "If-None-Match": `"${ratingsVersion}"`,
        },
      });
      expect(r2.status).toBe(304);
      const r3 = await fetch(`${url}/api/internal/ratings`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(r3.status).toBe(200);
      expect(getSnapshotSpy).toHaveBeenCalledTimes(1);

      // Ingest invalidates eu-west ratings cache immediately
      ratingsVersion = "4444444444444444";
      const ingestRes = await fetch(`${url}/api/internal/matches/ingest`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(createSampleMatchLog()),
      });
      expect(ingestRes.status).toBe(200);

      const r4 = await fetch(`${url}/api/internal/ratings`, {
        headers: {
          Authorization: `Bearer ${token}`,
          "If-None-Match": `"1111111111111111"`,
        },
      });
      expect(r4.status).toBe(200);
      expect(r4.headers.get("etag")).toBe(`"4444444444444444"`);
      expect(getSnapshotSpy).toHaveBeenCalledTimes(2);

      // Moderation & clip permissions cached for 304s within TTL
      const m1 = await fetch(`${url}/api/internal/moderation`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(m1.status).toBe(200);
      const m2 = await fetch(`${url}/api/internal/moderation`, {
        headers: {
          Authorization: `Bearer ${token}`,
          "If-None-Match": `"2222222222222222"`,
        },
      });
      expect(m2.status).toBe(304);
      expect(getModSpy).toHaveBeenCalledTimes(1);

      const c1 = await fetch(`${url}/api/internal/clips/permissions`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(c1.status).toBe(200);
      const c2 = await fetch(`${url}/api/internal/clips/permissions`, {
        headers: {
          Authorization: `Bearer ${token}`,
          "If-None-Match": `"3333333333333333"`,
        },
      });
      expect(c2.status).toBe(304);
      expect(getClipSpy).toHaveBeenCalledTimes(1);

      // Advancing past TTL triggers refresh
      nowMs += 20_000;
      const r5 = await fetch(`${url}/api/internal/ratings`, {
        headers: {
          Authorization: `Bearer ${token}`,
          "If-None-Match": `"4444444444444444"`,
        },
      });
      expect(r5.status).toBe(304);
      expect(getSnapshotSpy).toHaveBeenCalledTimes(3);

      const m3 = await fetch(`${url}/api/internal/moderation`, {
        headers: {
          Authorization: `Bearer ${token}`,
          "If-None-Match": `"2222222222222222"`,
        },
      });
      expect(m3.status).toBe(304);
      expect(getModSpy).toHaveBeenCalledTimes(2);
    } finally {
      await stopInternalApiServer(srv);
    }
  });

  it("enforces per-IP general rate limit and failed-auth throttling without hitting DB once blocked", async () => {
    const nowMs = 1_700_000_000_000;
    const lookupSpy = vi.fn(async (hash: string) =>
      hash === serverRecord.apiTokenHash ? serverRecord : null,
    );

    const srv = createInternalApiServer({
      findServerByTokenHashFn: lookupSpy,
      getSnapshotFn: async () => ({
        version: "aaaa1111bbbb2222",
        region: "eu-west",
        regionLabel: "EU",
        gametype: "duel",
        seasonId: "all-time",
        registeredMaps: [],
        players: {},
      }),
      generalRateLimit: { windowMs: 60_000, maxRequests: 6 },
      authFailureRateLimit: { windowMs: 60_000, maxFailures: 2 },
      now: () => nowMs,
    });
    const port = await startInternalApiServer(srv, "127.0.0.1", 0);
    const url = `http://127.0.0.1:${port}`;

    try {
      // 2 failed auth attempts hit lookupSpy -> 401
      const f1 = await fetch(`${url}/api/internal/ratings`, {
        headers: {
          Authorization: "Bearer wfr_bad_1",
          "CF-Connecting-IP": "198.51.100.10",
        },
      });
      expect(f1.status).toBe(401);

      const f2 = await fetch(`${url}/api/internal/ratings`, {
        headers: {
          Authorization: "Bearer wfr_bad_2",
          "CF-Connecting-IP": "198.51.100.10",
        },
      });
      expect(f2.status).toBe(401);
      expect(lookupSpy).toHaveBeenCalledTimes(2);

      // 3rd attempt from same IP is blocked with 429 BEFORE lookupSpy is called
      const f3 = await fetch(`${url}/api/internal/ratings`, {
        headers: {
          Authorization: "Bearer wfr_bad_3",
          "CF-Connecting-IP": "198.51.100.10",
        },
      });
      expect(f3.status).toBe(429);
      expect(Number(f3.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      expect(lookupSpy).toHaveBeenCalledTimes(2);

      // Rotating IPv6 low 64 bits within same /64 shares the same bucket
      expect(normalizeClientIp("2001:db8:abcd:0012::1")).toBe(
        normalizeClientIp("2001:db8:abcd:0012:ffff:ffff:ffff:ffff"),
      );
      const v6Fail1 = await fetch(`${url}/api/internal/ratings`, {
        headers: {
          Authorization: "Bearer wfr_bad_v6_1",
          "CF-Connecting-IP": "2001:db8:abcd:12::1",
        },
      });
      expect(v6Fail1.status).toBe(401);
      const v6Fail2 = await fetch(`${url}/api/internal/ratings`, {
        headers: {
          Authorization: "Bearer wfr_bad_v6_2",
          "CF-Connecting-IP": "2001:db8:abcd:12::9999",
        },
      });
      expect(v6Fail2.status).toBe(401);
      const v6Blocked = await fetch(`${url}/api/internal/ratings`, {
        headers: {
          Authorization: "Bearer wfr_bad_v6_3",
          "CF-Connecting-IP": "2001:db8:abcd:12::abcd",
        },
      });
      expect(v6Blocked.status).toBe(429);

      // General rate limit on a fresh IP (6 allowed, 7th returns 429)
      for (let i = 0; i < 6; i++) {
        const res = await fetch(`${url}/api/internal/health`, {
          headers: { "CF-Connecting-IP": "198.51.100.20" },
        });
        expect(res.status).toBe(200);
      }
      const overLimit = await fetch(`${url}/api/internal/health`, {
        headers: { "CF-Connecting-IP": "198.51.100.20" },
      });
      expect(overLimit.status).toBe(429);
      expect(Number(overLimit.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    } finally {
      await stopInternalApiServer(srv);
    }
  });

  it("ignores spoofed proxy headers when socket peer is a public IP", async () => {
    const srv = createInternalApiServer({
      getRemoteAddressFn: () => "203.0.113.77",
      generalRateLimit: { windowMs: 60_000, maxRequests: 2 },
    });
    const port = await startInternalApiServer(srv, "127.0.0.1", 0);
    const url = `http://127.0.0.1:${port}`;

    try {
      // Attacker sends different CF-Connecting-IP headers on each request,
      // but because socket peer is public, all bucket under 203.0.113.77
      const r1 = await fetch(`${url}/api/internal/health`, {
        headers: { "CF-Connecting-IP": "198.51.100.1" },
      });
      expect(r1.status).toBe(200);
      const r2 = await fetch(`${url}/api/internal/health`, {
        headers: { "CF-Connecting-IP": "198.51.100.2" },
      });
      expect(r2.status).toBe(200);
      const r3 = await fetch(`${url}/api/internal/health`, {
        headers: { "CF-Connecting-IP": "198.51.100.3" },
      });
      expect(r3.status).toBe(429);
    } finally {
      await stopInternalApiServer(srv);
    }
  });

  it("sets Connection: close on 413 (Content-Length and chunked), configures timeouts, and calls closeIdleConnections on stop", async () => {
    const srv = createInternalApiServer({
      findServerByTokenHashFn: async (hash) =>
        hash === serverRecord.apiTokenHash ? serverRecord : null,
    });

    expect(srv.keepAliveTimeout).toBe(DEFAULT_INTERNAL_KEEP_ALIVE_TIMEOUT_MS);
    expect(srv.headersTimeout).toBe(DEFAULT_INTERNAL_HEADERS_TIMEOUT_MS);
    expect(srv.requestTimeout).toBe(DEFAULT_INTERNAL_REQUEST_TIMEOUT_MS);

    const closeIdleSpy = vi.spyOn(srv, "closeIdleConnections");
    const port = await startInternalApiServer(srv, "127.0.0.1", 0);

    try {
      // 1. Oversized Content-Length -> 413 + Connection: close
      const clRes = await fetch(`http://127.0.0.1:${port}/api/internal/matches/ingest`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: "x".repeat(MAX_INTERNAL_BODY_BYTES + 64),
      });
      expect(clRes.status).toBe(413);
      expect(clRes.headers.get("connection")?.toLowerCase()).toBe("close");

      // 2. Oversized chunked transfer-encoding (no Content-Length) -> 413 + Connection: close
      const chunkedOutcome = await new Promise<{
        statusCode: number | undefined;
        connectionHeader: string | undefined;
      }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port,
            path: "/api/internal/matches/ingest",
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              "Transfer-Encoding": "chunked",
            },
          },
          (res) => {
            res.resume();
            resolve({
              statusCode: res.statusCode,
              connectionHeader: res.headers.connection,
            });
          },
        );
        req.on("error", (err) => {
          // Ignore ECONNRESET after response if server destroys unread body
          if ((err as NodeJS.ErrnoException).code === "ECONNRESET") {
            return;
          }
          reject(err);
        });
        req.write("a".repeat(MAX_INTERNAL_BODY_BYTES + 1024));
        req.end();
      });

      expect(chunkedOutcome.statusCode).toBe(413);
      expect(chunkedOutcome.connectionHeader?.toLowerCase()).toBe("close");
    } finally {
      await stopInternalApiServer(srv);
    }

    expect(closeIdleSpy).toHaveBeenCalled();
  });
});
