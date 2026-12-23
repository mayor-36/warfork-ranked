import { describe, expect, it } from "vitest";
import type { APIEmbed } from "discord.js";
import type { PickupMatch, PickupMatchPlayer } from "@warfork-ranked/db";
import {
  buildMatchStartedMessage,
  buildStickyPanelMessage,
} from "../src/services/embeds.js";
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
  steamId: string,
  overrides: Partial<PickupMatchPlayer> = {},
): PickupMatchPlayer {
  return {
    pickupMatchId: 42,
    discordUserId,
    steamId,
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
        p0.steamId,
        {
          steamId: p0.steamId,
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
        p1.steamId,
        {
          steamId: p1.steamId,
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
});
