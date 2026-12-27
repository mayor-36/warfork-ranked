import { describe, expect, it } from "vitest";
import type { APIEmbed } from "discord.js";
import type { PickupMatch, PickupMatchPlayer } from "@warfork-ranked/db";
import {
  buildCheckInMessage,
  buildMatchEndedEdit,
  buildMatchStartedMessage,
  buildStickyPanelMessage,
  buildUnrankedPoppedMessage,
  buildWhoEmbed,
  formatQueueLabel,
} from "../src/services/embeds.js";
import type { ProbedCommunityServerInfo } from "../src/services/workerClient.js";
import type { ResolvedPlayerContext } from "../src/services/playerContext.js";

function toJson<T>(item: unknown): T {
  if (
    item &&
    typeof item === "object" &&
    "toJSON" in item &&
    typeof (item as { toJSON: unknown }).toJSON === "function"
  ) {
    return (item as { toJSON: () => T }).toJSON();
  }
  return item as T;
}

function makePickup(overrides: Partial<PickupMatch> = {}): PickupMatch {
  const now = new Date("2026-12-23T04:00:00Z");
  return {
    id: 42,
    poolScope: "global",
    gametype: "duel",
    teamCount: 2,
    playersPerTeam: 1,
    region: "eu-west",
    mappoolSlug: "wintercup",
    status: "active",
    pickedMapSlug: "wfdm12",
    excludedMapSlugs: [],
    rerollCount: 0,
    serverId: 1,
    matchId: null,
    checkInExpiresAt: null,
    startedAt: now,
    completedAt: null,
    resultDeliveredAt: null,
    expiresAt: new Date(now.getTime() + 45 * 60_000),
    cancelReason: null,
    originChannelsJson: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makePlayer(
  teamIndex: number,
  discordUserId: string,
  steamId: string | null,
  overrides: Partial<PickupMatchPlayer> = {},
): PickupMatchPlayer {
  return {
    pickupMatchId: 42,
    discordUserId,
    steamId,
    discordDisplayName: null,
    teamIndex,
    isReady: true,
    wantsReroll: false,
    wantsCancel: false,
    ratingBefore: 1540,
    isProvisionalBefore: false,
    originServerId: "100",
    originChannelId: "200",
    queueJoinedAt: null,
    savedQueuesJson: [],
    ...overrides,
  };
}

describe("Discord embed builders & mention safety", () => {
  it("renders Match Started embed with ratings, per-map ratings, connect links, and safe mentions", () => {
    const p0 = makePlayer(0, "111111111111111111", "76561198000000001");
    const p1 = makePlayer(1, "222222222222222222", "76561198000000002", {
      ratingBefore: null,
      isProvisionalBefore: null,
    });

    const contexts = new Map<string, ResolvedPlayerContext>([
      [
        p0.steamId!,
        {
          steamId: p0.steamId!,
          displayName: "*Alice*",
          escapedDisplayName: "\\*Alice\\*",
          rconName: "Alice",
          defaultRegion: "eu-west",
          regionalRating: 1540,
          isProvisional: false,
          regionalBadge: "1540",
          mapRating: 1595,
          mapIsProvisional: false,
          mapBadge: "1595",
        },
      ],
      [
        p1.steamId!,
        {
          steamId: p1.steamId!,
          displayName: "Bob",
          escapedDisplayName: "Bob",
          rconName: "Bob",
          defaultRegion: null,
          regionalRating: null,
          isProvisional: null,
          regionalBadge: "Unranked",
          mapRating: null,
          mapIsProvisional: null,
          mapBadge: null,
        },
      ],
    ]);

    const msg = buildMatchStartedMessage({
      pickup: makePickup(),
      players: [p0, p1],
      playerContexts: contexts,
      pickedMap: {
        slug: "wfdm12",
        displayName: "Overkill",
        thumbnailR2Key: null,
      },
      maxRerolls: 2,
      server: {
        id: 1,
        slug: "eu-duel-1",
        name: "Warfork Ranked EU Duel #1",
        host: "172.237.100.92",
        udpPort: 44400,
        connectAddress: "172.237.100.92:44400",
      },
      env: {
        publicSiteUrl: "https://warforkranked.com",
        r2PublicBaseUrl: undefined,
      },
    });

    expect(msg.allowedMentions).toEqual({
      parse: [],
      users: ["111111111111111111", "222222222222222222"],
    });

    const embedJson = toJson<APIEmbed>(msg.embeds?.[0]);
    expect(embedJson.description).toContain("\\*Alice\\*");
    expect(embedJson.description).toContain("1540");
    expect(embedJson.description).toContain("1595");
    expect(embedJson.description).toContain("Unranked");
    expect(embedJson.description).toContain("Unplayed");

    const serverField = embedJson.fields?.find((f) => f.name === "Server");
    expect(serverField?.value).toContain("/connect 172.237.100.92:44400");
    expect(serverField?.value).toContain(
      "steam://connect/172.237.100.92:44400",
    );

    const rowJson = toJson<{
      components: Array<{ custom_id: string; disabled?: boolean }>;
    }>(msg.components?.[0]);
    expect(rowJson.components.map((c) => c.custom_id)).toEqual([
      "wfr:match:reroll:42",
      "wfr:match:cancel:42",
    ]);
  });

  it("includes Retry Server Assign button when server is null and disables Reroll when cap reached", () => {
    const p0 = makePlayer(0, "111", "76561198000000001");
    const p1 = makePlayer(1, "222", "76561198000000002");

    const msg = buildMatchStartedMessage({
      pickup: makePickup({ serverId: null, rerollCount: 2 }),
      players: [p0, p1],
      playerContexts: new Map(),
      pickedMap: {
        slug: "wfdm12",
        displayName: "Overkill",
        thumbnailR2Key: "maps/wfdm12.webp",
      },
      maxRerolls: 2,
      server: null,
      serverWarning: "All servers busy",
      env: {
        publicSiteUrl: "https://warforkranked.com",
        r2PublicBaseUrl: "https://files.warforkranked.com",
      },
    });

    const rowJson = toJson<{
      components: Array<{ custom_id: string; disabled?: boolean }>;
    }>(msg.components?.[0]);
    expect(rowJson.components.map((c) => c.custom_id)).toEqual([
      "wfr:match:reroll:42",
      "wfr:match:cancel:42",
      "wfr:match:retry_server:42",
    ]);
    expect(rowJson.components[0]?.disabled).toBe(true);
    expect(toJson<APIEmbed>(msg.embeds?.[0]).thumbnail?.url).toBe(
      "https://files.warforkranked.com/maps/wfdm12.webp",
    );
  });

  it("renders Sticky Queue Panel with safe mentions and <= 5 action rows", () => {
    const msg = buildStickyPanelMessage({
      scopeLabel: "global",
      allowedRegions: null,
      activeMappools: [
        { slug: "wintercup", displayName: "Winter Cup" },
        { slug: "springcup", displayName: "Spring Cup" },
      ],
      buckets: [
        {
          region: "eu-west",
          mappoolSlug: null,
          players: [
            {
              discordUserId: "111",
              escapedDisplayName: "Alice",
              regionalBadge: "1540",
              expiresAt: new Date(Date.now() + 30 * 60_000),
            },
          ],
        },
      ],
      activeMatches: [],
    });

    expect(msg.allowedMentions).toEqual({ parse: [] });
    expect((msg.components ?? []).length).toBeLessThanOrEqual(5);
    const firstRow = toJson<{
      components: Array<{ custom_id: string }>;
    }>(msg.components?.[0]);
    expect(firstRow.components.some((c) => c.custom_id === "wfr:panel:leave")).toBe(
      true,
    );
  });

  it("formats queue labels for Ranked Duel, Unranked Duel, and Unranked Bomb", () => {
    expect(formatQueueLabel("eu-west", null, "duel")).toBe("Ranked Duel EU");
    expect(formatQueueLabel("na-east", "wintercup", "duel")).toBe(
      "Ranked Duel NA · wintercup",
    );
    expect(formatQueueLabel("any", null, "unranked-duel")).toBe("Unranked Duel");
    expect(formatQueueLabel("any", null, "unranked-bomb")).toBe("Unranked Bomb");
  });

  it("renders Unranked-only and Mixed Sticky Panels with <= 5 rows and no ratings on unranked buckets", () => {
    const unrankedOnly = buildStickyPanelMessage({
      scopeLabel: "global",
      allowedGametypes: ["unranked-duel", "unranked-bomb"],
      allowedRegions: null,
      activeMappools: [],
      buckets: [
        {
          gametype: "unranked-bomb",
          requiredPlayers: 6,
          region: "any",
          mappoolSlug: null,
          players: [
            {
              discordUserId: "1",
              escapedDisplayName: "Alice",
              regionalBadge: null,
              expiresAt: new Date(Date.now() + 60_000),
            },
          ],
        },
      ],
      activeMatches: [],
    });

    const unrankedEmbed = toJson<APIEmbed>(unrankedOnly.embeds?.[0]);
    expect(unrankedEmbed.footer?.text).toContain("No Steam link required");
    expect(unrankedEmbed.fields?.[0]?.value).toContain("**Unranked Bomb** (1/6): **Alice**");
    expect(unrankedOnly.components?.length).toBe(1);
    const unrankedRow = toJson<{ components: Array<{ custom_id: string }> }>(
      unrankedOnly.components?.[0],
    );
    expect(unrankedRow.components.map((c) => c.custom_id)).toEqual([
      "wfr:panel:join_unranked:unranked-duel",
      "wfr:panel:join_unranked:unranked-bomb",
      "wfr:panel:leave",
    ]);

    const mixed = buildStickyPanelMessage({
      scopeLabel: "global",
      allowedGametypes: ["duel", "unranked-duel", "unranked-bomb"],
      allowedRegions: ["eu-west", "na-east"],
      activeMappools: [{ slug: "wintercup", displayName: "Winter Cup" }],
      buckets: [],
      activeMatches: [],
    });
    expect((mixed.components ?? []).length).toBeLessThanOrEqual(5);
    const row2 = toJson<{ components: Array<{ custom_id: string }> }>(
      mixed.components?.[1],
    );
    expect(row2.components.map((c) => c.custom_id)).toEqual([
      "wfr:panel:join_unranked:unranked-duel",
      "wfr:panel:join_unranked:unranked-bomb",
    ]);
  });

  it("chunks 7 community servers across <=1024-char fields with passworded and open connect links", () => {
    const players = Array.from({ length: 6 }, (_, i) =>
      makePlayer(0, `u${i + 1}`, null, {
        discordDisplayName: `Player${i + 1}`,
      }),
    );
    const servers: ProbedCommunityServerInfo[] = [
      { id: 1, gametype: "unranked-bomb", host: "5.78.129.42", udpPort: 44405, connectAddress: "5.78.129.42:44405", locationLabel: "US West", password: "itkpickup", isOnline: true, hostname: "ITK West", mapName: "wfbdm1", clients: 2, maxPlayers: 16, activePlayers: 2, latencyMs: 20 },
      { id: 2, gametype: "unranked-bomb", host: "216.14.112.200", udpPort: 44405, connectAddress: "216.14.112.200:44405", locationLabel: "US Central", password: "itkpickup", isOnline: true, hostname: "ITK Central", mapName: "wfbdm2", clients: 0, maxPlayers: 16, activePlayers: 0, latencyMs: 30 },
      { id: 3, gametype: "unranked-bomb", host: "5.161.254.251", udpPort: 44405, connectAddress: "5.161.254.251:44405", locationLabel: "US East", password: "itkpickup", isOnline: false, hostname: null, mapName: null, clients: null, maxPlayers: null, activePlayers: null, latencyMs: null },
      { id: 4, gametype: "unranked-bomb", host: "192.155.95.81", udpPort: 44400, connectAddress: "192.155.95.81:44400", locationLabel: "US East", password: null, isOnline: true, hostname: "Open 1", mapName: "wfdm1", clients: 4, maxPlayers: 12, activePlayers: 4, latencyMs: 18 },
      { id: 5, gametype: "unranked-bomb", host: "23.92.20.245", udpPort: 44400, connectAddress: "23.92.20.245:44400", locationLabel: "US East", password: null, isOnline: false, hostname: null, mapName: null, clients: null, maxPlayers: null, activePlayers: null, latencyMs: null },
      { id: 6, gametype: "unranked-bomb", host: "188.245.187.0", udpPort: 44405, connectAddress: "188.245.187.0:44405", locationLabel: "EU", password: "itkpickup", isOnline: true, hostname: "ITK EU", mapName: "wfbdm3", clients: 0, maxPlayers: 16, activePlayers: 0, latencyMs: 12 },
      { id: 7, gametype: "unranked-bomb", host: "5.223.52.165", udpPort: 44405, connectAddress: "5.223.52.165:44405", locationLabel: "SG", password: "itkpickup", isOnline: true, hostname: "ITK SG", mapName: "wfbdm4", clients: 0, maxPlayers: 16, activePlayers: 0, latencyMs: 90 },
    ];

    const msg = buildUnrankedPoppedMessage({
      pickup: makePickup({
        gametype: "unranked-bomb",
        region: "any",
        mappoolSlug: null,
        status: "completed",
      }),
      players,
      displayNamesByDiscordId: new Map(
        players.map((p) => [p.discordUserId, p.discordDisplayName!]),
      ),
      servers,
    });

    expect(msg.allowedMentions).toEqual({
      parse: [],
      users: ["u1", "u2", "u3", "u4", "u5", "u6"],
    });
    const embedJson = toJson<APIEmbed>(msg.embeds?.[0]);
    expect(embedJson.fields?.length).toBeGreaterThanOrEqual(2);
    for (const f of embedJson.fields ?? []) {
      expect(f.value.length).toBeLessThanOrEqual(1024);
    }
    const allFields = (embedJson.fields ?? []).map((f) => f.value).join("\n");
    expect(allFields).toContain("/password itkpickup; connect 5.78.129.42:44405");
    expect(allFields).toContain("steam://connect/5.78.129.42:44405/itkpickup");
    expect(allFields).toContain("/connect 192.155.95.81:44400");
    expect(allFields).toContain("steam://connect/192.155.95.81:44400");
    expect(allFields).toContain("🔴 **US East** — Status unavailable");
    expect(embedJson.footer?.text).toContain("Unranked Bomb · 6-Player Pickup");

    const row = toJson<{ components: Array<{ custom_id: string }> }>(
      msg.components?.[0],
    );
    expect(row.components.map((c) => c.custom_id)).toEqual([
      "wfr:unranked:refresh_servers:42",
    ]);

    // Unranked check-in shows X/6 Ready without Duel ratings
    const checkIn = buildCheckInMessage({
      pickup: makePickup({
        gametype: "unranked-bomb",
        region: "any",
        mappoolSlug: null,
        status: "check_in",
      }),
      players: players.map((p, idx) => ({ ...p, isReady: idx < 4 })),
      displayNamesByDiscordId: new Map(
        players.map((p) => [p.discordUserId, p.discordDisplayName!]),
      ),
    });
    const checkInEmbed = toJson<APIEmbed>(checkIn.embeds?.[0]);
    expect(checkInEmbed.title).toContain("4/6 Ready");
    expect(checkInEmbed.description).not.toContain("1540");
  });

  it("neutralizes untrusted UDP mapName backtick/markdown injection and enforces Discord embed size limits for 25+ servers", () => {
    const players = [
      makePlayer(0, "u1", null, { discordDisplayName: "Alice" }),
      makePlayer(0, "u2", null, { discordDisplayName: "Bob" }),
    ];

    const maliciousServers: ProbedCommunityServerInfo[] = Array.from(
      { length: 28 },
      (_, idx) => ({
        id: idx + 1,
        gametype: "unranked-duel",
        host: "5.78.129.42",
        udpPort: 44405 + idx,
        connectAddress: `5.78.129.42:${44405 + idx}`,
        locationLabel: `Region ${idx + 1}`,
        password: "itkpickup",
        isOnline: true,
        hostname: "Server",
        mapName:
          idx === 0
            ? "^1wfdm1`\n[Click](https://evil.example)"
            : "wfdm12",
        clients: 9999,
        maxPlayers: 9999,
        activePlayers: 2,
        latencyMs: 15,
      }),
    );

    const msg = buildUnrankedPoppedMessage({
      pickup: makePickup({
        gametype: "unranked-duel",
        region: "any",
        mappoolSlug: null,
        status: "completed",
      }),
      players,
      displayNamesByDiscordId: new Map([
        ["u1", "Alice"],
        ["u2", "Bob"],
      ]),
      servers: maliciousServers,
    });

    const embedJson = toJson<APIEmbed>(msg.embeds?.[0]);
    const fields = embedJson.fields ?? [];
    expect(fields.length).toBeLessThanOrEqual(20);
    const totalFieldChars = fields.reduce((sum, f) => sum + f.value.length, 0);
    expect(totalFieldChars).toBeLessThanOrEqual(5500);
    for (const f of fields) {
      expect(f.value.length).toBeLessThanOrEqual(1024);
    }

    const firstField = fields[0]?.value ?? "";
    expect(firstField).not.toContain("wfdm1`\n");
    expect(firstField).not.toContain("^1");
    expect(firstField).toContain("256/256");
    const lastField = fields[fields.length - 1]?.value ?? "";
    expect(lastField).toContain("more server(s) configured");
  });

  it("clears stale check-in content in buildMatchEndedEdit and formats gametypeFilter in buildWhoEmbed", () => {
    const ended = buildMatchEndedEdit({
      pickup: makePickup({ gametype: "unranked-bomb", region: "any", mappoolSlug: null }),
      headline: "Check-In Timed Out",
      detail: "Timed out.",
    });
    expect(ended.content).toBe("");

    const whoUnranked = buildWhoEmbed({
      scopeLabel: "global",
      gametypeFilter: "unranked-bomb",
      regionFilter: null,
      buckets: [],
      activeMatches: [],
      lockedMappool: "wintercup",
      lockedMappoolDisplayName: "Winter Cup",
      configuredLockedMappool: "wintercup",
      lockedMappoolFallback: true,
    }).toJSON();
    expect(whoUnranked.title).toContain("Unranked Bomb");
    expect(whoUnranked.title).not.toContain("Winter Cup");
    expect(whoUnranked.footer).toBeUndefined();
  });
});
