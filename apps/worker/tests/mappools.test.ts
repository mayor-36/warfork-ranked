import type { Server } from "node:http";
import type { Database } from "@warfork-ranked/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  buildMappoolsSnapshot,
  computeMappoolsSnapshotVersion,
  getMappoolsSnapshot,
  type InternalMappoolsSnapshot,
} from "../src/competitions/mappools.js";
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

describe("Internal mappools snapshot builder", () => {
  it("formats default, competition, and pickup pools deterministically and skips slug collisions", () => {
    const snap = buildMappoolsSnapshot({
      defaultMaps: ["WFDM12", "wfdm2", "wfdm12", "#q3dm6", "bad map", 'quote"map', ""],
      competitions: [
        {
          slug: "winter-cup-1",
          title: "Winter Cup #1",
          mappoolSlugs: ["wfdm2", "wfdm5", "wfdm2", "wfdm12"],
        },
        {
          slug: "default",
          title: "Should Be Skipped",
          mappoolSlugs: ["wfdm6"],
        },
        {
          slug: "autumn-open",
          title: "Autumn Open",
          mappoolSlugs: ["36dm22", "36dm23"],
        },
        {
          slug: "autumn-open",
          title: "Duplicate Competition",
          mappoolSlugs: ["wfdm11"],
        },
        {
          slug: "empty-comp",
          title: "No Valid Maps",
          mappoolSlugs: ["bad map", "a//b"],
        },
      ],
      pickupPools: [
        {
          slug: "default",
          displayName: "Pickup Default Collision",
          mapSlugs: ["wfdm10"],
        },
        {
          slug: "winter-cup-1",
          displayName: "Collides With Active Cup",
          mapSlugs: ["wfdm10", "wfdm11"],
        },
        {
          slug: "classic_duel",
          displayName: "Classic Duel",
          mapSlugs: ["wfdm2", "wfdm5", "wfdm6"],
        },
        {
          slug: "aim-pack",
          displayName: "Aim Pack",
          mapSlugs: ["36dm22", "acidwdm2"],
        },
      ],
      generatedAt: "2026-12-25T12:00:00.000Z",
    });

    expect(snap.generatedAt).toBe("2026-12-25T12:00:00.000Z");
    expect(snap.version).toMatch(/^[0-9a-f]{16}$/);
    expect(snap.pools).toEqual([
      {
        slug: "default",
        displayName: "Default Ranked Duel",
        source: "default",
        maps: ["wfdm12", "wfdm2", "#q3dm6"],
      },
      {
        slug: "autumn-open",
        displayName: "Autumn Open",
        source: "competition",
        maps: ["36dm22", "36dm23"],
      },
      {
        slug: "winter-cup-1",
        displayName: "Winter Cup #1",
        source: "competition",
        maps: ["wfdm2", "wfdm5", "wfdm12"],
      },
      {
        slug: "aim-pack",
        displayName: "Aim Pack",
        source: "pickup",
        maps: ["36dm22", "acidwdm2"],
      },
      {
        slug: "classic_duel",
        displayName: "Classic Duel",
        source: "pickup",
        maps: ["wfdm2", "wfdm5", "wfdm6"],
      },
    ]);

    const otherTimestamp = buildMappoolsSnapshot({
      defaultMaps: ["wfdm12", "wfdm2", "#q3dm6"],
      competitions: [
        { slug: "winter-cup-1", title: "Winter Cup #1", mappoolSlugs: ["wfdm2", "wfdm5", "wfdm12"] },
        { slug: "autumn-open", title: "Autumn Open", mappoolSlugs: ["36dm22", "36dm23"] },
      ],
      pickupPools: [
        { slug: "classic_duel", displayName: "Classic Duel", mapSlugs: ["wfdm2", "wfdm5", "wfdm6"] },
        { slug: "aim-pack", displayName: "Aim Pack", mapSlugs: ["36dm22", "acidwdm2"] },
      ],
      generatedAt: "2026-12-26T00:00:00.000Z",
    });

    expect(otherTimestamp.version).toBe(snap.version);
    expect(computeMappoolsSnapshotVersion(snap.pools)).toBe(snap.version);

    const changed = buildMappoolsSnapshot({
      defaultMaps: ["wfdm12", "wfdm2"],
      competitions: [],
      pickupPools: [],
    });
    expect(changed.version).not.toBe(snap.version);
  });

  it("queries maps, competitions, and pickup_mappools through getMappoolsSnapshot", async () => {
    const queryResults = [
      [{ slug: "wfdm2" }, { slug: "wfdm12" }],
      [{ slug: "spring-cup", title: "Spring Cup", mappoolSlugs: ["wfdm2", "wfdm5"] }],
      [
        { slug: "spring-cup", displayName: "Colliding Pickup", mapSlugs: ["wfdm6"] },
        { slug: "retro", displayName: "Retro", mapSlugs: ["acidwdm2", "wfdm11"] },
      ],
    ];
    let callIdx = 0;

    const mockDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: async () => queryResults[callIdx++] ?? [],
          }),
        }),
      }),
    } as unknown as Database;

    const snapshot = await getMappoolsSnapshot(mockDb);
    expect(callIdx).toBe(3);
    expect(snapshot.pools).toEqual([
      {
        slug: "default",
        displayName: "Default Ranked Duel",
        source: "default",
        maps: ["wfdm2", "wfdm12"],
      },
      {
        slug: "spring-cup",
        displayName: "Spring Cup",
        source: "competition",
        maps: ["wfdm2", "wfdm5"],
      },
      {
        slug: "retro",
        displayName: "Retro",
        source: "pickup",
        maps: ["acidwdm2", "wfdm11"],
      },
    ]);
  });
});

describe("GET /api/internal/mappools", () => {
  const token = generateApiToken();
  const serverRecord: AuthenticatedServer = {
    id: 1,
    slug: "eu-duel-1",
    name: "EU Duel 1",
    region: "eu-west",
    isActive: true,
    apiTokenHash: hashApiToken(token),
  };

  let currentSnapshot: InternalMappoolsSnapshot = {
    version: "abcdef0123456789",
    generatedAt: "2026-12-25T17:00:00.000Z",
    pools: [
      {
        slug: "default",
        displayName: "Default Ranked Duel",
        source: "default",
        maps: ["wfdm2", "wfdm5", "wfdm12"],
      },
      {
        slug: "winter-cup-1",
        displayName: "Winter Cup #1",
        source: "competition",
        maps: ["wfdm2", "wfdm12"],
      },
    ],
  };

  const getMappoolsSpy = vi.fn(async () => currentSnapshot);
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = createInternalApiServer({
      findServerByTokenHashFn: async (hash) =>
        hash === serverRecord.apiTokenHash ? serverRecord : null,
      getMappoolsSnapshotFn: getMappoolsSpy,
      mappoolsCacheTtlMs: 0,
    });
    const port = await startInternalApiServer(server, "127.0.0.1", 0);
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await stopInternalApiServer(server);
  });

  it("requires valid Bearer server token and GET method", async () => {
    const unauth = await fetch(`${baseUrl}/api/internal/mappools`);
    expect(unauth.status).toBe(401);

    const wrongToken = await fetch(`${baseUrl}/api/internal/mappools`, {
      headers: { Authorization: "Bearer wfr_invalid_token" },
    });
    expect(wrongToken.status).toBe(401);

    const wrongMethod = await fetch(`${baseUrl}/api/internal/mappools`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("GET");
  });

  it("serves mappools JSON with ETag and responds 304 on matching If-None-Match", async () => {
    const res1 = await fetch(`${baseUrl}/api/internal/mappools`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get("etag")).toBe('"abcdef0123456789"');
    expect(res1.headers.get("cache-control")).toBe("no-store");
    expect(await res1.json()).toEqual(currentSnapshot);

    const res304 = await fetch(`${baseUrl}/api/internal/mappools`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "If-None-Match": '"abcdef0123456789"',
      },
    });
    expect(res304.status).toBe(304);
    expect(res304.headers.get("etag")).toBe('"abcdef0123456789"');
    expect(await res304.text()).toBe("");

    const resWeak304 = await fetch(`${baseUrl}/api/internal/mappools`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "If-None-Match": 'W/"abcdef0123456789"',
      },
    });
    expect(resWeak304.status).toBe(304);

    currentSnapshot = {
      ...currentSnapshot,
      version: "9988776655443322",
      pools: [
        ...currentSnapshot.pools,
        {
          slug: "retro",
          displayName: "Retro",
          source: "pickup",
          maps: ["acidwdm2"],
        },
      ],
    };

    const resUpdated = await fetch(`${baseUrl}/api/internal/mappools`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "If-None-Match": '"abcdef0123456789"',
      },
    });
    expect(resUpdated.status).toBe(200);
    expect(resUpdated.headers.get("etag")).toBe('"9988776655443322"');
    expect(await resUpdated.json()).toEqual(currentSnapshot);
  });
});
