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
});
