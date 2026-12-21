import { describe, expect, it } from "vitest";
import { getWebEnv } from "../src/lib/env.js";
import {
  buildLivePlayerLookup,
  isLiveServerSpectator,
  resolveLivePlayerSteamId,
  resolveServerMapImageUrl,
  sortLiveServerPlayers,
  sortLiveServers,
  SPECTATOR_SCORE,
  type LiveServerView,
} from "../src/lib/queries/servers.js";

function makeServer(
  overrides: Partial<LiveServerView> & { id: number; slug: string; name: string },
): LiveServerView {
  return {
    host: "127.0.0.1",
    udpPort: 44400,
    region: "eu-west",
    connectAddress: "127.0.0.1:44400",
    snapshot: null,
    ...overrides,
  };
}

describe("resolveServerMapImageUrl", () => {
  const envWithR2 = getWebEnv({
    PUBLIC_SITE_URL: "https://warforkranked.com",
    R2_PUBLIC_BASE_URL: "https://files.warforkranked.com",
  });

  it("prefers R2 thumbnail URL when thumbnailR2Key is set", () => {
    expect(
      resolveServerMapImageUrl("wfdm12", "maps/thumbnails/wfdm12.webp", envWithR2),
    ).toBe("https://files.warforkranked.com/maps/thumbnails/wfdm12.webp");
  });

  it("normalizes uppercase and padded map names and falls back to local map assets", () => {
    expect(resolveServerMapImageUrl("  WFDM12 ", null, envWithR2)).toBe(
      "/maps/wfdm12.webp",
    );
  });

  it("returns null safely for empty, missing, unsafe, or unknown map names", () => {
    expect(resolveServerMapImageUrl(null, null, envWithR2)).toBeNull();
    expect(resolveServerMapImageUrl(undefined, null, envWithR2)).toBeNull();
    expect(resolveServerMapImageUrl("   ", null, envWithR2)).toBeNull();
    expect(
      resolveServerMapImageUrl("../etc/passwd", null, envWithR2),
    ).toBeNull();
    expect(
      resolveServerMapImageUrl("nonexistent_map_xyz", null, envWithR2),
    ).toBeNull();
  });
});

describe("sortLiveServers", () => {
  const now = new Date("2026-12-21T00:00:00Z");

  it("places populated online servers first alphabetically, followed by empty/offline servers alphabetically", () => {
    const input: LiveServerView[] = [
      makeServer({
        id: 1,
        slug: "empty-z",
        name: "Zebra Duel",
        snapshot: {
          isOnline: true,
          hostnameRaw: "Zebra Duel",
          gametype: "duel_ranked",
          mapName: "wfdm12",
          mapImageUrl: null,
          playerCount: 0,
          maxPlayers: 16,
          players: [],
          polledAt: now,
        },
      }),
      makeServer({
        id: 2,
        slug: "pop-10",
        name: "Warfork #10",
        snapshot: {
          isOnline: true,
          hostnameRaw: "^1Warfork #10",
          gametype: "duel_ranked",
          mapName: "wfdm2",
          mapImageUrl: null,
          playerCount: 2,
          maxPlayers: 16,
          players: [],
          polledAt: now,
        },
      }),
      makeServer({
        id: 3,
        slug: "empty-a",
        name: "Alpha Duel",
        snapshot: null,
      }),
      makeServer({
        id: 4,
        slug: "pop-2",
        name: "Warfork #2",
        snapshot: {
          isOnline: true,
          hostnameRaw: "^4Warfork #2",
          gametype: "duel_ranked",
          mapName: "wfdm5",
          mapImageUrl: null,
          playerCount: 1,
          maxPlayers: 16,
          players: [],
          polledAt: now,
        },
      }),
      makeServer({
        id: 5,
        slug: "offline-stale",
        name: "Bravo Offline",
        snapshot: {
          isOnline: false,
          hostnameRaw: "Bravo Offline",
          gametype: "duel_ranked",
          mapName: "wfdm2",
          mapImageUrl: null,
          playerCount: 4,
          maxPlayers: 16,
          players: [],
          polledAt: now,
        },
      }),
    ];

    const originalOrder = input.map((s) => s.slug);
    const sorted = sortLiveServers(input);

    expect(sorted.map((s) => s.slug)).toEqual([
      "pop-2",
      "pop-10",
      "empty-a",
      "offline-stale",
      "empty-z",
    ]);
    // Does not mutate input
    expect(input.map((s) => s.slug)).toEqual(originalOrder);
  });
});

describe("sortLiveServerPlayers & isLiveServerSpectator", () => {
  it("identifies spectators by -9999 score or team 0 while keeping negative real scores as players", () => {
    expect(isLiveServerSpectator({ score: SPECTATOR_SCORE, team: 0 })).toBe(true);
    expect(isLiveServerSpectator({ score: SPECTATOR_SCORE, team: null })).toBe(true);
    expect(isLiveServerSpectator({ score: 0, team: 0 })).toBe(true);
    expect(isLiveServerSpectator({ score: -1, team: 2 })).toBe(false);
    expect(isLiveServerSpectator({ score: 25, team: 3 })).toBe(false);
  });

  it("sorts active players by score descending and spectators after them alphabetically", () => {
    const input = [
      { score: -9999, ping: 30, nameRaw: "^1zeta", nameClean: "zeta", team: 0 },
      { score: 5, ping: 20, nameRaw: "Beta", nameClean: "Beta", team: 2 },
      { score: -9999, ping: 15, nameRaw: "^4Alpha", nameClean: "Alpha", team: 0 },
      { score: 25, ping: 40, nameRaw: "Kenner", nameClean: "Kenner", team: 2 },
      { score: 5, ping: 12, nameRaw: "^2Aaron", nameClean: "Aaron", team: 3 },
      { score: -1, ping: 50, nameRaw: "Suicider", nameClean: "Suicider", team: 3 },
      { score: -9999, ping: 31, nameRaw: "himejoshi#iwbd", nameClean: "himejoshi#iwbd", team: 0 },
    ];

    const originalNames = input.map((p) => p.nameClean);
    const sorted = sortLiveServerPlayers(input);

    expect(sorted.map((p) => p.nameClean)).toEqual([
      "Kenner",
      "Aaron",
      "Beta",
      "Suicider",
      "Alpha",
      "himejoshi#iwbd",
      "zeta",
    ]);
    // Does not mutate input
    expect(input.map((p) => p.nameClean)).toEqual(originalNames);
  });
});

describe("buildLivePlayerLookup & resolveLivePlayerSteamId", () => {
  const lookup = buildLivePlayerLookup(
    [
      {
        steamId: "76561198000000001",
        latestName: "Kenner",
        latestNameRaw: "^1Kenner",
      },
      {
        steamId: "76561198000000002",
        latestName: "Player",
        latestNameRaw: "Player",
      },
      {
        steamId: "76561198000000003",
        latestName: "Player",
        latestNameRaw: "^4Player",
      },
    ],
    [
      {
        steamId: "76561198000000004",
        name: "OldAlias",
        nameRaw: "^2OldAlias",
      },
      {
        steamId: "76561198000000004",
        name: "OldAlias",
        nameRaw: "^3OldAlias",
      },
    ],
  );

  it("matches exact latestNameRaw and case-insensitive latestName", () => {
    expect(
      resolveLivePlayerSteamId(
        { nameRaw: "^1Kenner", nameClean: "Kenner" },
        lookup,
      ),
    ).toBe("76561198000000001");
    expect(
      resolveLivePlayerSteamId(
        { nameRaw: "^7kenner", nameClean: "kenner" },
        lookup,
      ),
    ).toBe("76561198000000001");
  });

  it("falls back to unique alias matches even across multiple color variants for the same player", () => {
    expect(
      resolveLivePlayerSteamId(
        { nameRaw: "oldalias", nameClean: "oldalias" },
        lookup,
      ),
    ).toBe("76561198000000004");
  });

  it("uses exact raw match when clean name is ambiguous, and returns null when still ambiguous", () => {
    expect(
      resolveLivePlayerSteamId(
        { nameRaw: "^4Player", nameClean: "Player" },
        lookup,
      ),
    ).toBe("76561198000000003");
    expect(
      resolveLivePlayerSteamId(
        { nameRaw: "^2Player", nameClean: "Player" },
        lookup,
      ),
    ).toBeNull();
  });
});
