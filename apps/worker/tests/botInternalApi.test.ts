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
  isAllowedBotSourceIp,
  resetBotServerLeasesForTests,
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
