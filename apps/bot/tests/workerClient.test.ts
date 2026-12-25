import { describe, expect, it, vi } from "vitest";
import { createWorkerBotClient } from "../src/services/workerClient.js";

describe("WorkerBotClient (/api/bot-internal/*)", () => {
  it("sends Bearer token and JSON body for provisionServer", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          server: {
            id: 4,
            slug: "eu-duel-1",
            name: "Warfork Ranked EU Duel #1",
            host: "172.237.100.92",
            udpPort: 44400,
            connectAddress: "172.237.100.92:44400",
          },
          mapSwitched: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const client = createWorkerBotClient({
      baseUrl: "http://worker:4322/",
      token: "secret-bot-token",
      fetchFn: fetchMock,
    });

    const res = await client.provisionServer({
      pickupId: 12,
      region: "eu-west",
      mapSlug: "wfdm12",
      playerNames: ["Alice", "Bob"],
      reservedServerIds: [1, 2],
    });

    expect(res.ok).toBe(true);
    expect(res.mapSwitched).toBe(true);
    expect(res.server?.connectAddress).toBe("172.237.100.92:44400");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://worker:4322/api/bot-internal/servers/provision");
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      "Bearer secret-bot-token",
    );
    expect(JSON.parse(String(init?.body))).toEqual({
      pickupId: 12,
      region: "eu-west",
      mapSlug: "wfdm12",
      playerNames: ["Alice", "Bob"],
      reservedServerIds: [1, 2],
    });
  });

  it("sends reroll payload to /api/bot-internal/servers/reroll", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          server: {
            id: 4,
            slug: "eu-duel-1",
            name: "Warfork Ranked EU Duel #1",
            host: "172.237.100.92",
            udpPort: 44400,
            connectAddress: "172.237.100.92:44400",
          },
          mapSwitched: true,
        }),
        { status: 200 },
      ),
    );

    const client = createWorkerBotClient({
      baseUrl: "http://worker:4322",
      token: "secret-bot-token",
      fetchFn: fetchMock,
    });

    const res = await client.rerollServer({
      pickupId: 12,
      serverId: 4,
      mapSlug: "wfdm2",
      playerNames: ["Alice", "Bob"],
    });

    expect(res.ok).toBe(true);
    expect(res.mapSwitched).toBe(true);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "http://worker:4322/api/bot-internal/servers/reroll",
    );
  });

  it("falls back gracefully when token is unset or worker returns non-200 / network error", async () => {
    const noTokenClient = createWorkerBotClient({
      baseUrl: "http://worker:4322",
      token: "",
    });
    const noTokenRes = await noTokenClient.provisionServer({
      pickupId: 1,
      region: "eu-west",
      mapSlug: "wfdm12",
      playerNames: ["A", "B"],
      reservedServerIds: [],
    });
    expect(noTokenRes.ok).toBe(false);
    expect(noTokenRes.server).toBeNull();
    expect(noTokenRes.warning).toMatch(/token/i);

    const errorClient = createWorkerBotClient({
      baseUrl: "http://worker:4322",
      token: "tok",
      fetchFn: vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 }),
        ),
    });
    const errRes = await errorClient.provisionServer({
      pickupId: 1,
      region: "eu-west",
      mapSlug: "wfdm12",
      playerNames: ["A", "B"],
      reservedServerIds: [],
    });
    expect(errRes.ok).toBe(false);
    expect(errRes.warning).toMatch(/temporarily unavailable/i);
    expect(errRes.warning).not.toContain("Forbidden");

    const networkClient = createWorkerBotClient({
      baseUrl: "http://worker:4322",
      token: "tok",
      fetchFn: vi
        .fn<typeof fetch>()
        .mockRejectedValue(new Error("ECONNREFUSED")),
    });
    const netRes = await networkClient.provisionServer({
      pickupId: 1,
      region: "eu-west",
      mapSlug: "wfdm12",
      playerNames: ["A", "B"],
      reservedServerIds: [],
    });
    expect(netRes.ok).toBe(false);
    expect(netRes.warning).toMatch(/temporarily unavailable/i);
    expect(netRes.warning).not.toContain("ECONNREFUSED");
  });

  it("sends competition provision payload to /api/bot-internal/competitions/provision and normalizes pool/map fields", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          server: {
            id: 7,
            slug: "eu-duel-2",
            name: "Warfork EU Duel #2",
            host: "198.51.100.10",
            udpPort: 44401,
            connectAddress: "198.51.100.10:44401",
          },
          mapSwitched: true,
          poolSwitched: true,
          mapSlug: "wfdm5",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const client = createWorkerBotClient({
      baseUrl: "http://worker:4322/",
      token: "cup-bot-token",
      fetchFn: fetchMock,
    });

    const res = await client.provisionCupMatchServer({
      competitionId: 4,
      cupMatchId: 19,
      poolSlug: "winter-cup-1",
      regions: ["eu-west", "eu-east"],
      mappoolSlugs: ["wfdm2", "wfdm5", "wfdm12"],
      playerNames: ["Alice", "Bob"],
      reservedServerIds: [],
    });

    expect(res).toEqual({
      ok: true,
      server: {
        id: 7,
        slug: "eu-duel-2",
        name: "Warfork EU Duel #2",
        host: "198.51.100.10",
        udpPort: 44401,
        connectAddress: "198.51.100.10:44401",
      },
      mapSwitched: true,
      poolSwitched: true,
      mapSlug: "wfdm5",
    });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      "http://worker:4322/api/bot-internal/competitions/provision",
    );
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      "Bearer cup-bot-token",
    );
  });

  it("handles competition provision failures gracefully", async () => {
    const errorClient = createWorkerBotClient({
      baseUrl: "http://worker:4322",
      token: "tok",
      fetchFn: vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(JSON.stringify({ error: "boom" }), { status: 500 }),
        ),
    });

    const res = await errorClient.provisionCupMatchServer({
      competitionId: 4,
      cupMatchId: 19,
      poolSlug: "winter-cup-1",
      regions: ["eu-west"],
      mappoolSlugs: ["wfdm2"],
      playerNames: ["Alice", "Bob"],
      reservedServerIds: [],
    });

    expect(res).toEqual({
      ok: false,
      server: null,
      mapSwitched: false,
      poolSwitched: false,
      mapSlug: null,
      warning: "Server control service is temporarily unavailable.",
    });
  });

  it("forwards Phase 6B initialMapSlug/veto metadata and calls provision-dm for Ceremonial DM", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            server: {
              id: 8,
              slug: "eu-duel-3",
              name: "Warfork EU Duel #3",
              host: "198.51.100.11",
              udpPort: 44402,
              connectAddress: "198.51.100.11:44402",
            },
            mapSwitched: true,
            poolSwitched: true,
            mapSlug: "wfdm12",
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            server: {
              id: 9,
              slug: "eu-duel-4",
              name: "Warfork EU Duel #4",
              host: "198.51.100.12",
              udpPort: 44403,
              connectAddress: "198.51.100.12:44403",
            },
            mapSwitched: true,
            mapSlug: "wfdm2",
          }),
          { status: 200 },
        ),
      );

    const client = createWorkerBotClient({
      baseUrl: "http://worker:4322",
      token: "cup-bot-token",
      fetchFn: fetchMock,
    });

    const matchRes = await client.provisionCupMatchServer({
      competitionId: 4,
      cupMatchId: 20,
      poolSlug: "winter-cup-1",
      regions: ["eu-west"],
      mappoolSlugs: ["wfdm2", "wfdm5", "wfdm12"],
      playerNames: ["Alice", "Bob"],
      reservedServerIds: [],
      initialMapSlug: "wfdm12",
      bestOf: 5,
      player1MapAdvantage: 1,
      vetoMode: "ban_first",
      vetoVenue: "either",
    });

    expect(matchRes.ok).toBe(true);
    expect(matchRes.mapSlug).toBe("wfdm12");
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      initialMapSlug: "wfdm12",
      bestOf: 5,
      player1MapAdvantage: 1,
      vetoMode: "ban_first",
      vetoVenue: "either",
    });

    const dmRes = await client.provisionCeremonialDm!({
      competitionId: 4,
      regions: ["eu-west"],
      mapSlug: "wfdm2",
      timeLimitMin: 10,
      competitionTitle: "EU Winter Cup",
      reservedServerIds: [],
    });

    expect(dmRes).toEqual({
      ok: true,
      server: {
        id: 9,
        slug: "eu-duel-4",
        name: "Warfork EU Duel #4",
        host: "198.51.100.12",
        udpPort: 44403,
        connectAddress: "198.51.100.12:44403",
      },
      mapSwitched: true,
      mapSlug: "wfdm2",
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "http://worker:4322/api/bot-internal/competitions/provision-dm",
    );
  });
});
