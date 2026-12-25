import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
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
  MAX_INTERNAL_BODY_BYTES,
  startInternalApiServer,
  stopInternalApiServer,
} from "../src/http/server.js";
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
