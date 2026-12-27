import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { Database } from "@warfork-ranked/db";
import type { MatchLog } from "@warfork-ranked/shared";
import {
  createInternalApiServer,
  startInternalApiServer,
  stopInternalApiServer,
} from "../src/http/server.js";
import {
  defaultLoadActiveReservedServerIds,
  isAllowedBotSourceIp,
  probeCommunityServers,
  provisionCupMatchServer,
  provisionPickupServer,
  resetBotServerLeasesForTests,
  resetCommunityProbeCacheForTests,
  verifyBotInternalToken,
  type BotCandidateServer,
} from "../src/http/botInternal.js";
import { generateApiToken } from "../src/http/auth.js";
import {
  ingestMatch,
  MATCH_INGESTED_NOTIFY_CHANNEL,
} from "../src/ingest/processor.js";
import type { UdpServerQueryResult } from "../src/udp/query.js";
import type { ServerControlResult } from "../src/admin/rconControl.js";

function makeCandidate(
  overrides: Partial<BotCandidateServer> & { id: number; slug: string },
): BotCandidateServer {
  return {
    name: `Server ${overrides.id}`,
    host: `203.0.113.${overrides.id}`,
    udpPort: 44400,
    region: "eu-west",
    rconHost: `10.99.0.${overrides.id}`,
    rconPasswordEnc: "dummy-enc",
    ...overrides,
  };
}

function makeOnlineProbe(
  players: Array<{ score: number; team: number | null; name?: string }>,
  latencyMs = 15,
): UdpServerQueryResult {
  return {
    isOnline: true,
    latencyMs,
    status: {
      info: {},
      hostnameRaw: "Warfork Ranked",
      hostnameClean: "Warfork Ranked",
      mapName: "wfdm12",
      gametype: "duel",
      maxPlayers: 16,
      clients: players.length,
      players: players.map((p, idx) => ({
        score: p.score,
        ping: 20,
        rawName: p.name ?? `P${idx}`,
        cleanName: p.name ?? `P${idx}`,
        team: p.team,
      })),
    },
  };
}

describe("Bot-internal IP & token guards", () => {
  it("accepts RFC1918/Docker/loopback/IPv4-mapped private IPs and rejects public IPs", () => {
    expect(isAllowedBotSourceIp("127.0.0.1")).toBe(true);
    expect(isAllowedBotSourceIp("::1")).toBe(true);
    expect(isAllowedBotSourceIp("::ffff:172.18.0.5")).toBe(true);
    expect(isAllowedBotSourceIp("10.8.0.2")).toBe(true);
    expect(isAllowedBotSourceIp("192.168.1.50")).toBe(true);

    expect(isAllowedBotSourceIp("203.0.113.10")).toBe(false);
    expect(isAllowedBotSourceIp("::ffff:172.237.100.92")).toBe(false);
    expect(isAllowedBotSourceIp("localhost")).toBe(false);
    expect(isAllowedBotSourceIp(undefined)).toBe(false);
  });

  it("returns 503 when BOT_INTERNAL_API_TOKEN is unset or too short and 401 on wrong/missing tokens", () => {
    const strongToken = "a".repeat(32);
    expect(verifyBotInternalToken("Bearer anything", undefined)).toMatchObject({
      ok: false,
      status: 503,
    });
    expect(verifyBotInternalToken("Bearer short", "short-token")).toMatchObject({
      ok: false,
      status: 503,
    });
    expect(verifyBotInternalToken(undefined, strongToken)).toMatchObject({
      ok: false,
      status: 401,
    });
    expect(verifyBotInternalToken("Bearer wrong", strongToken)).toMatchObject({
      ok: false,
      status: 401,
    });
    expect(verifyBotInternalToken(`Bearer ${strongToken}`, strongToken)).toEqual({
      ok: true,
    });
  });
});

describe("Worker /api/bot-internal/* endpoints", () => {
  const botToken = "bot_internal_test_token_0123456789abcdef";
  const sidecarToken = generateApiToken();

  let currentRemoteIp: string | undefined = "::ffff:172.18.0.5";
  let regionalServers: BotCandidateServer[] = [];
  let activeDuelMaps = new Set<string>(["wfdm12", "wfdm2", "36dm22"]);
  let probeResults = new Map<string, UdpServerQueryResult>();
  let ownedPickupServers = new Map<number, { serverId: number; region: string }>();

  const rconCalls: Array<{
    serverSlug: string;
    command: unknown;
  }> = [];
  let rconHandler: (
    server: Pick<BotCandidateServer, "slug" | "host" | "udpPort" | "rconHost" | "rconPasswordEnc">,
    input: { command: string; mapSlug?: string; message?: string },
  ) => Promise<ServerControlResult>;

  let server: Server;
  let baseUrl: string;
  let unconfiguredServer: Server;
  let unconfiguredUrl: string;

  beforeAll(async () => {
    server = createInternalApiServer({
      botInternalApiToken: botToken,
      getRemoteAddressFn: () => currentRemoteIp,
      botInternalDeps: {
        loadActiveDuelMapSlugsFn: async () => activeDuelMaps,
        loadRegionalServersFn: async (region) =>
          regionalServers.filter((s) => s.region === region),
        loadServerByIdFn: async (id) =>
          regionalServers.find((s) => s.id === id) ?? null,
        queryServerStatusFn: async (host, port) =>
          probeResults.get(`${host}:${port}`) ?? {
            isOnline: false,
            error: "timeout",
          },
        executeServerRconFn: async (srv, input) => {
          rconCalls.push({ serverSlug: srv.slug, command: input });
          return rconHandler(srv, input as never);
        },
        verifyPickupServerOwnershipFn: async ({
          pickupId,
          serverId,
          serverRegion,
        }) => {
          const owned = ownedPickupServers.get(pickupId);
          return (
            owned !== undefined &&
            owned.serverId === serverId &&
            owned.region === serverRegion
          );
        },
      },
    });
    const port = await startInternalApiServer(server, "127.0.0.1", 0);
    baseUrl = `http://127.0.0.1:${port}`;

    unconfiguredServer = createInternalApiServer({
      botInternalApiToken: undefined,
      getRemoteAddressFn: () => "127.0.0.1",
    });
    const port2 = await startInternalApiServer(unconfiguredServer, "127.0.0.1", 0);
    unconfiguredUrl = `http://127.0.0.1:${port2}`;
  });

  afterAll(async () => {
    await Promise.all([
      stopInternalApiServer(server),
      stopInternalApiServer(unconfiguredServer),
    ]);
  });

  beforeEach(() => {
    resetBotServerLeasesForTests();
    currentRemoteIp = "::ffff:172.18.0.5";
    activeDuelMaps = new Set(["wfdm12", "wfdm2", "36dm22"]);
    regionalServers = [
      makeCandidate({ id: 1, slug: "eu-duel-1" }),
      makeCandidate({ id: 2, slug: "eu-duel-2" }),
      makeCandidate({ id: 3, slug: "eu-duel-3" }),
    ];
    probeResults = new Map();
    ownedPickupServers = new Map([[50, { serverId: 1, region: "eu-west" }]]);
    rconCalls.length = 0;
    rconHandler = async (srv, input) => ({
      ok: true,
      targetHost: srv.rconHost ?? srv.host,
      udpPort: srv.udpPort,
      wireCommand:
        input.command === "map"
          ? `map ${input.mapSlug}`
          : `say ${input.message ?? ""}`,
      response: "ok",
      latencyMs: 5,
    });
  });

  it("enforces method, private source IP, configured token, and strict Bearer auth", async () => {
    const getRes = await fetch(`${baseUrl}/api/bot-internal/servers/provision`);
    expect(getRes.status).toBe(405);

    const unconfigured = await fetch(
      `${unconfiguredUrl}/api/bot-internal/servers/provision`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      },
    );
    expect(unconfigured.status).toBe(503);

    currentRemoteIp = "203.0.113.55";
    const publicIp = await fetch(
      `${baseUrl}/api/bot-internal/servers/provision`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      },
    );
    expect(publicIp.status).toBe(403);

    currentRemoteIp = "127.0.0.1";
    const noAuth = await fetch(`${baseUrl}/api/bot-internal/servers/provision`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(noAuth.status).toBe(401);

    const wrongToken = await fetch(
      `${baseUrl}/api/bot-internal/servers/provision`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${sidecarToken}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      },
    );
    expect(wrongToken.status).toBe(401);
  });

  it("rejects extra/disallowed fields and unregistered map slugs with 400", async () => {
    const extraField = await fetch(
      `${baseUrl}/api/bot-internal/servers/provision`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          pickupId: 10,
          region: "eu-west",
          mapSlug: "wfdm12",
          playerNames: ["Alice", "Bob"],
          command: "kick",
        }),
      },
    );
    expect(extraField.status).toBe(400);

    const unknownMap = await fetch(
      `${baseUrl}/api/bot-internal/servers/provision`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          pickupId: 10,
          region: "eu-west",
          mapSlug: "unregistered_map",
          playerNames: ["Alice", "Bob"],
        }),
      },
    );
    expect(unknownMap.status).toBe(400);
    expect(rconCalls).toHaveLength(0);
  });

  it("prefers 0-player servers, skips reserved/busy/offline, and sanitizes RCON say", async () => {
    // Server 1: reserved; Server 2: spectators only; Server 3: completely empty
    probeResults.set(
      "203.0.113.2:44400",
      makeOnlineProbe([{ score: -9999, team: 0 }], 10),
    );
    probeResults.set("203.0.113.3:44400", makeOnlineProbe([], 25));

    const res = await fetch(`${baseUrl}/api/bot-internal/servers/provision`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        pickupId: 99,
        region: "eu",
        mapSlug: "wfdm12",
        playerNames: ['^1Alice; quit\n$HOME', '^4"Bob"'],
        reservedServerIds: [1],
      }),
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toEqual({
      ok: true,
      server: {
        id: 3,
        slug: "eu-duel-3",
        name: "Server 3",
        host: "203.0.113.3",
        udpPort: 44400,
        connectAddress: "203.0.113.3:44400",
      },
      mapSwitched: true,
    });

    expect(rconCalls).toEqual([
      { serverSlug: "eu-duel-3", command: { command: "map", mapSlug: "wfdm12" } },
      {
        serverSlug: "eu-duel-3",
        command: {
          command: "say",
          message: "Warfork Ranked Pickup #99: Alice quitHOME vs Bob on wfdm12",
        },
      },
    ]);
  });

  it("falls back to spectator-only server when no 0-player server exists and reports warning when all busy", async () => {
    // Server 1: active players; Server 2: spectators only (team 0); Server 3: offline
    probeResults.set(
      "203.0.113.1:44400",
      makeOnlineProbe([{ score: 5, team: 1 }], 10),
    );
    probeResults.set(
      "203.0.113.2:44400",
      makeOnlineProbe([{ score: 0, team: 0 }], 18),
    );

    const res = await fetch(`${baseUrl}/api/bot-internal/servers/provision`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        pickupId: 100,
        region: "eu-west",
        mapSlug: "wfdm2",
        playerNames: ["P1", "P2"],
      }),
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      server: { slug: string } | null;
      mapSwitched: boolean;
    };
    expect(json.ok).toBe(true);
    expect(json.server?.slug).toBe("eu-duel-2");
    expect(json.mapSwitched).toBe(true);

    // Now make server 2 active as well -> no idle servers
    probeResults.set(
      "203.0.113.2:44400",
      makeOnlineProbe([{ score: 2, team: 2 }], 18),
    );
    const busyRes = await fetch(`${baseUrl}/api/bot-internal/servers/provision`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        pickupId: 101,
        region: "eu-west",
        mapSlug: "wfdm2",
        playerNames: ["P1", "P2"],
      }),
    });
    expect(busyRes.status).toBe(200);
    expect(await busyRes.json()).toMatchObject({
      ok: false,
      server: null,
      mapSwitched: false,
      warning: expect.stringMatching(/busy or offline/i),
    });
  });

  it("handles RCON map failure gracefully without dropping server assignment", async () => {
    probeResults.set("203.0.113.1:44400", makeOnlineProbe([], 12));
    rconHandler = async (srv) => ({
      ok: false,
      targetHost: srv.rconHost ?? srv.host,
      udpPort: srv.udpPort,
      wireCommand: "map wfdm12",
      error: "UDP RCON timed out",
    });

    const res = await fetch(`${baseUrl}/api/bot-internal/servers/provision`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        pickupId: 102,
        region: "eu-west",
        mapSlug: "wfdm12",
        playerNames: ["P1", "P2"],
      }),
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      server: { id: number; slug: string } | null;
      mapSwitched: boolean;
      warning?: string;
    };
    expect(json).toMatchObject({
      ok: false,
      server: { id: 1, slug: "eu-duel-1" },
      mapSwitched: false,
    });
    // Must return generic warning without leaking internal RCON/IP details
    expect(json.warning).toMatch(/automatic map switch failed/i);
    expect(json.warning).not.toContain("10.99.0.1");
    expect(json.warning).not.toContain("UDP RCON timed out");
  });

  it("prevents two concurrent /provision calls from assigning the same idle server (H1)", async () => {
    probeResults.set("203.0.113.1:44400", makeOnlineProbe([], 10));
    probeResults.set("203.0.113.2:44400", makeOnlineProbe([], 20));

    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/bot-internal/servers/provision`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          pickupId: 201,
          region: "eu-west",
          mapSlug: "wfdm12",
          playerNames: ["A1", "A2"],
        }),
      }),
      fetch(`${baseUrl}/api/bot-internal/servers/provision`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          pickupId: 202,
          region: "eu-west",
          mapSlug: "wfdm2",
          playerNames: ["B1", "B2"],
        }),
      }),
    ]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const b1 = (await r1.json()) as { server: { id: number } | null };
    const b2 = (await r2.json()) as { server: { id: number } | null };
    expect(b1.server).not.toBeNull();
    expect(b2.server).not.toBeNull();
    expect(b1.server?.id).not.toBe(b2.server?.id);
  });

  it("rejects proxied requests carrying X-Forwarded-For or CF-Connecting-IP (M12)", async () => {
    const xffRes = await fetch(`${baseUrl}/api/bot-internal/servers/provision`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botToken}`,
        "Content-Type": "application/json",
        "X-Forwarded-For": "1.2.3.4",
      },
      body: JSON.stringify({
        pickupId: 300,
        region: "eu-west",
        mapSlug: "wfdm12",
        playerNames: ["A", "B"],
      }),
    });
    expect(xffRes.status).toBe(403);

    const cfRes = await fetch(`${baseUrl}/api/bot-internal/servers/provision`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botToken}`,
        "Content-Type": "application/json",
        "CF-Connecting-IP": "1.2.3.4",
      },
      body: JSON.stringify({
        pickupId: 300,
        region: "eu-west",
        mapSlug: "wfdm12",
        playerNames: ["A", "B"],
      }),
    });
    expect(cfRes.status).toBe(403);
  });

  it("supports /api/bot-internal/servers/reroll and denies unowned serverId with 409 (H3)", async () => {
    const missingServer = await fetch(
      `${baseUrl}/api/bot-internal/servers/reroll`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          pickupId: 50,
          serverId: 999,
          mapSlug: "36dm22",
          playerNames: ["P1", "P2"],
        }),
      },
    );
    expect(missingServer.status).toBe(404);

    // Pickup 50 owns server 1, NOT server 2 -> must return 409 and send zero RCON
    const wrongServer = await fetch(
      `${baseUrl}/api/bot-internal/servers/reroll`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          pickupId: 50,
          serverId: 2,
          mapSlug: "36dm22",
          playerNames: ["P1", "P2"],
        }),
      },
    );
    expect(wrongServer.status).toBe(409);
    expect(rconCalls).toHaveLength(0);

    // Inactive/unknown pickup 999 -> must return 409
    const unknownPickup = await fetch(
      `${baseUrl}/api/bot-internal/servers/reroll`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          pickupId: 999,
          serverId: 1,
          mapSlug: "36dm22",
          playerNames: ["P1", "P2"],
        }),
      },
    );
    expect(unknownPickup.status).toBe(409);
    expect(rconCalls).toHaveLength(0);

    const badMap = await fetch(`${baseUrl}/api/bot-internal/servers/reroll`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        pickupId: 50,
        serverId: 1,
        mapSlug: "not_a_duel_map",
        playerNames: ["P1", "P2"],
      }),
    });
    expect(badMap.status).toBe(400);

    const okRes = await fetch(`${baseUrl}/api/bot-internal/servers/reroll`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        pickupId: 50,
        serverId: 1,
        mapSlug: "36dm22",
        playerNames: ["^2Alpha", "^3Beta"],
      }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({
      ok: true,
      server: { id: 1, slug: "eu-duel-1" },
      mapSwitched: true,
    });
    expect(rconCalls).toEqual([
      { serverSlug: "eu-duel-1", command: { command: "map", mapSlug: "36dm22" } },
      {
        serverSlug: "eu-duel-1",
        command: {
          command: "say",
          message:
            "Warfork Ranked Pickup #50: Map rerolled to 36dm22 (Alpha vs Beta)",
        },
      },
    ]);
  });
});

describe("ingestMatch transactional pg_notify", () => {
  it("emits pg_notify on warfork_match_ingested inside the ingest transaction", async () => {
    const executeSpy = vi.fn(async (_query: unknown) => ({ rows: [] }));
    let selectCall = 0;

    const fakeTx = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              selectCall += 1;
              if (selectCall === 1) {
                return [{ id: 1, region: "eu-west" }]; // server lookup
              }
              return []; // no duplicate
            },
          }),
        }),
      }),
      insert: () => ({
        values: () => ({
          onConflictDoUpdate: async () => [],
          onConflictDoNothing: () => ({
            returning: async () => [{ id: 777 }],
          }),
          returning: async () => [{ id: 777 }],
        }),
      }),
      execute: executeSpy,
    };

    const fakeDb = {
      transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
        fn(fakeTx),
    } as unknown as Database;

    const unrankedMatch: MatchLog = {
      schemaVersion: 1,
      matchUuid: "notify_test_match_1",
      serverSlug: "eu-duel-1",
      gametype: "duel",
      gametypeVariant: "duel_ranked",
      map: "wfdm12",
      startedAt: "2026-12-23T01:00:00Z",
      endedAt: "2026-12-23T01:00:30Z",
      durationSeconds: 30, // too short -> unranked, avoids rating queries while still ingesting
      timeLimitSeconds: 600,
      overtimeSeconds: 0,
      forfeit: false,
      forfeitWinnerTeam: null,
      demoFilename: null,
      clips: [],
      teams: [
        {
          teamIndex: 0,
          score: 1,
          players: [
            {
              steamId: "76561198000000001",
              clientNum: 0,
              rawName: "P1",
              isBot: false,
              score: 1,
              frags: 1,
              deaths: 0,
              suicides: 0,
              damageGiven: 100,
              damageTaken: 0,
              healthTaken: 0,
              armorTaken: 0,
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
          score: 0,
          players: [
            {
              steamId: "76561198000000002",
              clientNum: 1,
              rawName: "P2",
              isBot: false,
              score: 0,
              frags: 0,
              deaths: 1,
              suicides: 0,
              damageGiven: 0,
              damageTaken: 100,
              healthTaken: 0,
              armorTaken: 0,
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
    };

    const res = await ingestMatch(fakeDb, unrankedMatch);
    expect(res.status).toBe("ingested");
    expect(executeSpy).toHaveBeenCalledTimes(3);

    // 1st call acquires shared global lock, 2nd acquires exclusive per-region lock, 3rd emits pg_notify
    const sqlArg = executeSpy.mock.calls[2]?.[0] as {
      queryChunks?: unknown[];
    };
    expect(sqlArg.queryChunks).toBeDefined();
    expect(sqlArg.queryChunks).toContain(MATCH_INGESTED_NOTIFY_CHANNEL);
    const payloadChunk = sqlArg.queryChunks?.find(
      (chunk): chunk is string =>
        typeof chunk === "string" && chunk.startsWith("{"),
    );
    expect(payloadChunk).toBeDefined();
    expect(JSON.parse(payloadChunk!)).toEqual({
      matchId: 777,
      region: "eu-west",
      gametype: "duel",
    });
  });
});

describe("Shared pickup/cup server reservations & /api/bot-internal/competitions/provision", () => {
  const botToken = "bot_internal_cup_test_token_0123456789abcdef";

  beforeEach(() => {
    resetBotServerLeasesForTests();
  });

  it("defaultLoadActiveReservedServerIds unions active pickup_matches, ready/in_progress cup_matches, and provisioned/in_progress cup_ceremonial_dm", async () => {
    let selectCall = 0;
    const db = {
      select: () => ({
        from: () => ({
          where: async () => {
            selectCall += 1;
            if (selectCall === 1) {
              return [{ serverId: 1 }, { serverId: 2 }];
            }
            if (selectCall === 2) {
              return [{ serverId: 2 }, { serverId: 5 }, { serverId: null }];
            }
            return [{ serverId: 5 }, { serverId: 9 }];
          },
        }),
      }),
    } as unknown as Database;

    const reserved = await defaultLoadActiveReservedServerIds(db, {
      excludePickupId: 10,
      excludeCupMatchId: 20,
      excludeCeremonialDmCompetitionId: 30,
    });
    expect(reserved.sort((a, b) => a - b)).toEqual([1, 2, 5, 9]);
  });

  it("prevents pickup #1 and cup match #1 from leasing the same server concurrently", async () => {
    const srv1 = makeCandidate({ id: 1, slug: "eu-duel-1", region: "eu-west" });
    const srv2 = makeCandidate({ id: 2, slug: "eu-duel-2", region: "eu-east" });
    const rconCalls: Array<{ serverSlug: string; command: unknown }> = [];

    const commonDeps = {
      loadActiveDuelMapSlugsFn: async () => new Set(["wfdm2", "wfdm12"]),
      loadRegionalServersFn: async (region: string) =>
        [srv1, srv2].filter((s) => s.region === region),
      queryServerStatusFn: async () => makeOnlineProbe([], 10),
      executeServerRconFn: async (
        srv: Pick<BotCandidateServer, "slug" | "host" | "udpPort" | "rconHost" | "rconPasswordEnc">,
        input: unknown,
      ): Promise<ServerControlResult> => {
        rconCalls.push({ serverSlug: srv.slug, command: input });
        return {
          ok: true,
          targetHost: srv.rconHost ?? srv.host,
          udpPort: srv.udpPort,
          wireCommand: "ok",
          response: "ok",
          latencyMs: 3,
        };
      },
      randomFn: () => 0,
    };

    // No DB passed so in-process leases remain active between calls
    const pickupRes = await provisionPickupServer(
      {
        pickupId: 1,
        region: "eu-west",
        mapSlug: "wfdm12",
        playerNames: ["Alpha", "Beta"],
        reservedServerIds: [],
      },
      commonDeps,
    );
    expect(pickupRes.status).toBe(200);
    if (pickupRes.status === 200) {
      expect(pickupRes.body.ok).toBe(true);
      expect(pickupRes.body.server?.id).toBe(1);
    }

    // Cup match #1 shares numeric ID 1 with pickup #1, spans eu-west + eu-east -> must skip leased server 1 and claim server 2!
    const cupRes = await provisionCupMatchServer(
      {
        competitionId: 9,
        cupMatchId: 1,
        poolSlug: "winter-cup-1",
        regions: ["eu-west", "eu-east"],
        mappoolSlugs: ["wfdm2", "wfdm12"],
        playerNames: ["Gamma", "Delta"],
        reservedServerIds: [],
      },
      commonDeps,
    );
    expect(cupRes.status).toBe(200);
    if (cupRes.status === 200) {
      expect(cupRes.body.ok).toBe(true);
      expect(cupRes.body.server?.id).toBe(2);
      expect(cupRes.body.poolSwitched).toBe(true);
      expect(cupRes.body.mapSwitched).toBe(true);
      expect(cupRes.body.mapSlug).toBe("wfdm2");
    }

    const cupRcon = rconCalls.filter((c) => c.serverSlug === "eu-duel-2");
    expect(cupRcon).toEqual([
      {
        serverSlug: "eu-duel-2",
        command: { command: "competition_mappool", poolSlug: "winter-cup-1" },
      },
      {
        serverSlug: "eu-duel-2",
        command: { command: "map", mapSlug: "wfdm2" },
      },
      {
        serverSlug: "eu-duel-2",
        command: { command: "competition_assign_refresh", cupMatchId: 1 },
      },
      {
        serverSlug: "eu-duel-2",
        command: {
          command: "say",
          message: expect.stringContaining("Warfork Ranked Cup #1"),
        },
      },
    ]);
  });

  it("handles POST /api/bot-internal/competitions/provision validation, ranking, claim retries, and RCON warnings", async () => {
    const srv1 = makeCandidate({ id: 1, slug: "eu-duel-1", region: "eu-west" });
    const srv2 = makeCandidate({ id: 2, slug: "eu-duel-2", region: "eu-east" });
    const srv3 = makeCandidate({ id: 3, slug: "eu-duel-3", region: "eu-east" });
    const claimedIds: number[] = [];
    let failPoolRcon = false;

    const srv = createInternalApiServer({
      botInternalApiToken: botToken,
      getRemoteAddressFn: () => "::ffff:172.18.0.5",
      botInternalDeps: {
        loadActiveDuelMapSlugsFn: async () => new Set(["wfdm2", "wfdm5"]),
        loadRegionalServersFn: async (region) =>
          [srv1, srv2, srv3].filter((s) => s.region === region),
        loadActiveCupReservedServerIdsFn: async () => [1], // server 1 reserved
        queryServerStatusFn: async (host) => {
          if (host === srv2.host) {
            return makeOnlineProbe([{ score: -9999, team: 0 }], 8); // spec-only
          }
          if (host === srv3.host) {
            return makeOnlineProbe([], 25); // empty -> preferred over spec-only
          }
          return { isOnline: false, error: "offline" };
        },
        claimCupMatchServerFn: async ({ serverId }) => {
          claimedIds.push(serverId);
          if (serverId === 3) {
            return "server_taken"; // force fallback to spec-only server 2
          }
          return "claimed";
        },
        executeServerRconFn: async (target, input): Promise<ServerControlResult> => {
          if (
            failPoolRcon &&
            (input as { command: string }).command === "competition_mappool"
          ) {
            return {
              ok: false,
              targetHost: target.rconHost ?? target.host,
              udpPort: target.udpPort,
              wireCommand: "set wf_ranked_mappool_req winter-cup",
              error: "timeout",
            };
          }
          return {
            ok: true,
            targetHost: target.rconHost ?? target.host,
            udpPort: target.udpPort,
            wireCommand: "ok",
            response: "ok",
            latencyMs: 5,
          };
        },
      },
    });
    const port = await startInternalApiServer(srv, "127.0.0.1", 0);
    const url = `http://127.0.0.1:${port}/api/bot-internal/competitions/provision`;

    try {
      // Cross-super-region rejected by Zod
      const badRegions = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          competitionId: 9,
          cupMatchId: 42,
          poolSlug: "winter-cup",
          regions: ["eu-west", "na-east"],
          mappoolSlugs: ["wfdm2"],
          playerNames: ["Alice", "Bob"],
        }),
      });
      expect(badRegions.status).toBe(400);

      // Injection pool slug rejected by Zod
      const badSlug = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          competitionId: 9,
          cupMatchId: 42,
          poolSlug: "winter;quit",
          regions: ["eu-west"],
          mappoolSlugs: ["wfdm2"],
          playerNames: ["Alice", "Bob"],
        }),
      });
      expect(badSlug.status).toBe(400);

      // No active Duel maps in mappool -> 400
      const noMaps = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          competitionId: 9,
          cupMatchId: 42,
          poolSlug: "winter-cup",
          regions: ["eu-west", "eu-east"],
          mappoolSlugs: ["unknownmap"],
          playerNames: ["Alice", "Bob"],
        }),
      });
      expect(noMaps.status).toBe(400);

      // Valid request skips reserved srv1, tries empty srv3 (server_taken), falls back to spec-only srv2, warns on failed mappool RCON
      failPoolRcon = true;
      const okRes = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          competitionId: 9,
          cupMatchId: 42,
          poolSlug: "winter-cup",
          regions: ["eu-west", "eu-east"],
          mappoolSlugs: ["wfdm2", "wfdm5"],
          playerNames: ["Alice", "Bob"],
        }),
      });
      expect(okRes.status).toBe(200);
      const body = (await okRes.json()) as {
        ok: boolean;
        server: { id: number } | null;
        poolSwitched: boolean;
        mapSwitched: boolean;
        warning?: string;
      };
      expect(claimedIds).toEqual([3, 2]);
      expect(body.ok).toBe(true);
      expect(body.server?.id).toBe(2);
      expect(body.poolSwitched).toBe(false);
      expect(body.mapSwitched).toBe(true);
      expect(body.warning).toContain("mappool");
    } finally {
      await stopInternalApiServer(srv);
    }
  });

  it("POST /api/bot-internal/community-servers/probe enforces auth/SSRF guards and aggregates parallel UDP probes", async () => {
    const probedTargets: string[] = [];
    let probeRemoteIp: string | undefined = "::ffff:172.18.0.5";
    const now = new Date();
    const srv = createInternalApiServer({
      botInternalApiToken: botToken,
      getRemoteAddressFn: () => probeRemoteIp,
      botInternalDeps: {
        loadCommunityServersFn: async (gametype) => [
          {
            id: 1,
            gametype,
            host: "5.78.129.42",
            udpPort: 44405,
            locationLabel: "US West",
            password: "itkpickup",
            sortOrder: 1,
            isActive: true,
            createdBySteamId: null,
            updatedBySteamId: null,
            createdAt: now,
            updatedAt: now,
          },
          {
            id: 2,
            gametype,
            host: "192.155.95.81",
            udpPort: 44400,
            locationLabel: "US East",
            password: null,
            sortOrder: 2,
            isActive: true,
            createdBySteamId: null,
            updatedBySteamId: null,
            createdAt: now,
            updatedAt: now,
          },
          {
            id: 3,
            gametype,
            host: "169.254.169.254",
            udpPort: 44405,
            locationLabel: "SSRF Blocked",
            password: null,
            sortOrder: 3,
            isActive: true,
            createdBySteamId: null,
            updatedBySteamId: null,
            createdAt: now,
            updatedAt: now,
          },
          {
            id: 4,
            gametype,
            host: "10.0.0.5",
            udpPort: 44405,
            locationLabel: "Private Blocked",
            password: null,
            sortOrder: 4,
            isActive: true,
            createdBySteamId: null,
            updatedBySteamId: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
        queryServerStatusFn: async (host, port) => {
          probedTargets.push(`${host}:${port}`);
          if (host === "5.78.129.42") {
            return makeOnlineProbe(
              [
                { score: 5, team: 1 },
                { score: -9999, team: 0 },
              ],
              25,
            );
          }
          return { isOnline: false, error: "timeout" };
        },
      },
    });

    const port = await startInternalApiServer(srv, "127.0.0.1", 0);
    const url = `http://127.0.0.1:${port}/api/bot-internal/community-servers/probe`;
    try {
      // Non-private remote IP -> 403
      probeRemoteIp = "203.0.113.99";
      const pubRes = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ gametype: "unranked-bomb" }),
      });
      expect(pubRes.status).toBe(403);

      // Proxied header -> 403
      probeRemoteIp = "::ffff:172.18.0.5";
      const proxiedRes = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json",
          "x-forwarded-for": "1.2.3.4",
        },
        body: JSON.stringify({ gametype: "unranked-bomb" }),
      });
      expect(proxiedRes.status).toBe(403);

      // Extra host field rejected by strict schema -> 400
      const extraFieldRes = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ gametype: "unranked-bomb", host: "127.0.0.1" }),
      });
      expect(extraFieldRes.status).toBe(400);

      // Valid request probes only public IPv4 rows, excludes spectators, skips private/link-local
      const okRes = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ gametype: "unranked-bomb" }),
      });
      expect(okRes.status).toBe(200);
      const body = (await okRes.json()) as {
        ok: boolean;
        servers: Array<{
          id: number;
          host: string;
          isOnline: boolean;
          activePlayers: number | null;
          clients: number | null;
          password: string | null;
        }>;
      };
      expect(body.ok).toBe(true);
      expect(body.servers).toHaveLength(4);
      expect(probedTargets.sort()).toEqual([
        "192.155.95.81:44400",
        "5.78.129.42:44405",
      ]);
      expect(body.servers[0]).toMatchObject({
        id: 1,
        isOnline: true,
        clients: 2,
        activePlayers: 1,
        password: "itkpickup",
      });
      expect(body.servers[1]).toMatchObject({
        id: 2,
        isOnline: false,
        password: null,
      });
      expect(body.servers[2]?.isOnline).toBe(false);
      expect(body.servers[3]?.isOnline).toBe(false);
    } finally {
      await stopInternalApiServer(srv);
    }
  });

  it("probeCommunityServers sanitizes untrusted UDP metadata, isolates thrown errors, and coalesces cached probes", async () => {
    resetCommunityProbeCacheForTests();
    const now = new Date();
    let probeCalls = 0;

    const loadCommunityServersFn = async (
      gametype: "unranked-duel" | "unranked-bomb",
    ) => [
      {
        id: 10,
        gametype,
        host: "5.78.129.42",
        udpPort: 44405,
        locationLabel: "US West",
        password: "itkpickup",
        sortOrder: 1,
        isActive: true,
        createdBySteamId: null,
        updatedBySteamId: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 11,
        gametype,
        host: "192.155.95.81",
        udpPort: 44400,
        locationLabel: "US East",
        password: null,
        sortOrder: 2,
        isActive: true,
        createdBySteamId: null,
        updatedBySteamId: null,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const queryServerStatusFn = async (
      host: string,
    ): Promise<UdpServerQueryResult> => {
      probeCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      if (host === "192.155.95.81") {
        throw new Error("simulated unexpected socket throw");
      }
      return {
        isOnline: true,
        latencyMs: 19.7,
        status: {
          info: {},
          hostnameRaw: "^1Evil\nHost\x07Name",
          hostnameClean: "Evil\nHost\x07Name",
          mapName: "^2wfbdm1`\n[Click](https://evil.example)",
          gametype: "bomb",
          maxPlayers: 999999,
          clients: 5000,
          players: [{ score: 1, ping: 20, rawName: "P1", cleanName: "P1", team: 1 }],
        },
      };
    };

    // Two simultaneous calls with cache enabled must coalesce into 1 probe wave (2 server calls total)
    const [r1, r2] = await Promise.all([
      probeCommunityServers(
        { gametype: "unranked-bomb" },
        {
          loadCommunityServersFn,
          queryServerStatusFn,
          enableCommunityProbeCache: true,
        },
      ),
      probeCommunityServers(
        { gametype: "unranked-bomb" },
        {
          loadCommunityServersFn,
          queryServerStatusFn,
          enableCommunityProbeCache: true,
        },
      ),
    ]);

    expect(probeCalls).toBe(2);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    if (r1.status === 200) {
      expect(r1.body.servers[0]).toMatchObject({
        id: 10,
        isOnline: true,
        hostname: "Evil Host Name",
        clients: 256,
        maxPlayers: 256,
        activePlayers: 1,
        latencyMs: 19,
      });
      expect(r1.body.servers[0]?.mapName).not.toContain("`");
      expect(r1.body.servers[0]?.mapName).not.toContain("\n");
      expect(r1.body.servers[0]?.mapName).not.toContain("^2");
      // Throwing server returns offline cleanly instead of 500
      expect(r1.body.servers[1]?.isOnline).toBe(false);
    }

    // Immediate subsequent call hits 3s TTL cache -> still 2 total probe calls
    const r3 = await probeCommunityServers(
      { gametype: "unranked-bomb" },
      {
        loadCommunityServersFn,
        queryServerStatusFn,
        enableCommunityProbeCache: true,
      },
    );
    expect(r3.status).toBe(200);
    expect(probeCalls).toBe(2);
    resetCommunityProbeCacheForTests();
  });
});
