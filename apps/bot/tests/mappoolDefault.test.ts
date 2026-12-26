import { describe, expect, it, vi } from "vitest";
import type { APIEmbed, Interaction } from "discord.js";
import {
  adminUsers,
  competitions,
  discordChannelConfigs,
  discordLinks,
  discordServerConfigs,
  maps,
  pickupMappools,
  playerBans,
  type Database,
} from "@warfork-ranked/db";
import { executeMapsAction } from "../src/handlers/communityCommands.js";
import type { BotRuntimeContext } from "../src/handlers/context.js";
import { handleInteraction } from "../src/handlers/interactions.js";
import { buildMappoolListEmbed } from "../src/handlers/staffCommands.js";
import { buildStickyPanelMessage } from "../src/services/embeds.js";
import {
  applyChannelMappoolLock,
  loadActivePickupMappools,
  loadCandidateDuelMaps,
  resolveEffectiveLockedMappool,
} from "../src/services/pickupEngine.js";

function createMockDb(options: {
  activeDuelMaps?: Array<{ slug: string; displayName: string }>;
  liveCupRows?: Array<{
    slug: string;
    title: string;
    mappoolSlugs: string[];
  }>;
  mappoolRows?: Array<{
    slug: string;
    displayName: string;
    isActive: boolean;
    mapSlugs: string[];
  }>;
  channelConfig?: {
    channelId: string;
    discordServerId: string;
    mode: string;
    queueScope: string;
    allowedRegions: string[] | null;
    lockedMappool: string | null;
  } | null;
  staffSteamId?: string;
}) {
  const activeDuelMaps = options.activeDuelMaps ?? [];
  const liveCupRows = options.liveCupRows ?? [];
  const mappoolRows = options.mappoolRows ?? [];
  const channelConfig = options.channelConfig ?? null;
  const staffSteamId = options.staffSteamId ?? "76561198000000001";

  return {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => {
        if (table === maps) {
          return {
            where: vi.fn(() => ({
              orderBy: vi.fn(async () => activeDuelMaps),
            })),
          };
        }
        if (table === competitions) {
          return {
            where: vi.fn(() => ({
              orderBy: vi.fn(async () => liveCupRows),
              limit: vi.fn(async () => liveCupRows.slice(0, 1)),
            })),
          };
        }
        if (table === pickupMappools) {
          return {
            where: vi.fn(() => ({
              orderBy: vi.fn(async () => mappoolRows),
              limit: vi.fn(async () => mappoolRows.slice(0, 1)),
            })),
          };
        }
        if (table === discordChannelConfigs) {
          return {
            where: vi.fn(() => ({
              limit: vi.fn(async () => (channelConfig ? [channelConfig] : [])),
            })),
          };
        }
        if (table === discordServerConfigs) {
          return {
            where: vi.fn(() => ({
              limit: vi.fn(async () => []),
            })),
          };
        }
        if (table === discordLinks) {
          return {
            where: vi.fn(() => ({
              limit: vi.fn(async () => [{ steamId: staffSteamId }]),
            })),
          };
        }
        if (table === playerBans) {
          return {
            where: vi.fn(() => ({
              limit: vi.fn(async () => []),
            })),
          };
        }
        if (table === adminUsers) {
          return {
            where: vi.fn(() => ({
              limit: vi.fn(async () => [{ role: "owner", isActive: true }]),
            })),
          };
        }
        return {
          where: vi.fn(() => ({
            orderBy: vi.fn(async () => []),
            limit: vi.fn(async () => []),
          })),
        };
      }),
    })),
  };
}

function createMockCtx(db: unknown): BotRuntimeContext {
  return {
    db,
    env: {
      publicSiteUrl: "https://warforkranked.com",
      adminOwnerSteamIds: new Set(["76561198000000001"]),
    },
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  } as unknown as BotRuntimeContext;
}

describe("Default mappool, live cup mappools, and channel mappool locks", () => {
  it("buildMappoolListEmbed displays default maps, live cup mappools, and custom pickup mappools", () => {
    const emptyEmbed = buildMappoolListEmbed(
      [
        { slug: "wfdm1", displayName: "flew over" },
        { slug: "wfdm12", displayName: "courtyard" },
      ],
      [],
      [],
    ).toJSON() as APIEmbed;
    expect(emptyEmbed.title).toBe("Pickup Mappools");
    expect(emptyEmbed.description).toContain(
      "Default — Warfork Ranked Active Duel Pool (2 maps)",
    );
    expect(emptyEmbed.description).toContain("`wfdm1`, `wfdm12`");
    expect(emptyEmbed.description).toContain("Active Live Cup Mappools (0)");
    expect(emptyEmbed.description).toContain("Custom Pickup Mappools (0)");

    const fullEmbed = buildMappoolListEmbed(
      [{ slug: "wfdm2", displayName: "dream on" }],
      [
        {
          slug: "wintercup",
          displayName: "Winter Cup",
          isActive: true,
          mapSlugs: ["wfdm2", "wfdm12"],
        },
      ],
      [
        {
          slug: "spring-duel-cup",
          displayName: "Spring Duel Cup",
          mapSlugs: ["wfdm2"],
        },
      ],
    ).toJSON() as APIEmbed;
    expect(fullEmbed.description).toContain("Active Live Cup Mappools (1)");
    expect(fullEmbed.description).toContain(
      "`spring-duel-cup` — **Spring Duel Cup** (auto-synced, 1 maps)",
    );
    expect(fullEmbed.description).toContain("Custom Pickup Mappools (1)");
    expect(fullEmbed.description).toContain("`wintercup` — **Winter Cup**");
  });

  it("loadActivePickupMappools merges live cups and custom pools with live cup precedence on collision", async () => {
    const db = createMockDb({
      activeDuelMaps: [
        { slug: "wfdm1", displayName: "flew over" },
        { slug: "wfdm2", displayName: "dream on" },
        { slug: "wfdm12", displayName: "courtyard" },
      ],
      liveCupRows: [
        {
          slug: "wintercup",
          title: "Official Winter Cup",
          mappoolSlugs: ["wfdm1", "inactive_map"],
        },
      ],
      mappoolRows: [
        {
          slug: "wintercup",
          displayName: "Manual Winter Cup",
          isActive: true,
          mapSlugs: ["wfdm2"],
        },
        {
          slug: "classic",
          displayName: "Classic Pool",
          isActive: true,
          mapSlugs: ["wfdm2", "wfdm12"],
        },
      ],
    }) as unknown as Database;

    const result = await loadActivePickupMappools(db);
    expect(result.pools).toHaveLength(2);
    expect(result.pools[0]).toMatchObject({
      slug: "wintercup",
      displayName: "Official Winter Cup",
      source: "competition",
      mapSlugs: ["wfdm1"],
    });
    expect(result.pools[1]).toMatchObject({
      slug: "classic",
      displayName: "Classic Pool",
      source: "pickup",
      mapSlugs: ["wfdm2", "wfdm12"],
    });
  });

  it("loadCandidateDuelMaps resolves live cup slugs before manual pickup_mappools", async () => {
    const db = createMockDb({
      activeDuelMaps: [
        { slug: "wfdm1", displayName: "flew over" },
        { slug: "wfdm12", displayName: "courtyard" },
      ],
      liveCupRows: [
        {
          slug: "spring-cup-2026",
          title: "Spring Cup 2026",
          mappoolSlugs: ["wfdm12"],
        },
      ],
      mappoolRows: [],
    }) as unknown as Database;

    const loaded = await loadCandidateDuelMaps(db, "spring-cup-2026");
    expect(loaded.mappoolNotFound).toBe(false);
    expect(loaded.source).toBe("competition");
    expect(loaded.displayName).toBe("Spring Cup 2026");
    expect(loaded.maps.map((m) => m.slug)).toEqual(["wfdm12"]);
  });

  it("applyChannelMappoolLock enforces unlocked, default-locked, and pool-locked channels", () => {
    expect(
      applyChannelMappoolLock({
        parsedMappoolSlug: "wintercup",
        explicitDefaultPool: false,
        effectiveLockedMappool: null,
      }),
    ).toEqual({ ok: true, mappoolSlug: "wintercup" });

    expect(
      applyChannelMappoolLock({
        parsedMappoolSlug: null,
        explicitDefaultPool: false,
        effectiveLockedMappool: "default",
      }),
    ).toEqual({ ok: true, mappoolSlug: null });

    expect(
      applyChannelMappoolLock({
        parsedMappoolSlug: "wintercup",
        explicitDefaultPool: false,
        effectiveLockedMappool: "default",
      }).ok,
    ).toBe(false);

    // Locked to a specific pool auto-targets it when pool is omitted
    expect(
      applyChannelMappoolLock({
        parsedMappoolSlug: null,
        explicitDefaultPool: false,
        effectiveLockedMappool: "wintercup",
      }),
    ).toEqual({ ok: true, mappoolSlug: "wintercup" });

    // Explicit "default" or another pool is rejected in a pool-locked channel
    expect(
      applyChannelMappoolLock({
        parsedMappoolSlug: null,
        explicitDefaultPool: true,
        effectiveLockedMappool: "wintercup",
      }).ok,
    ).toBe(false);
    expect(
      applyChannelMappoolLock({
        parsedMappoolSlug: "othercup",
        explicitDefaultPool: false,
        effectiveLockedMappool: "wintercup",
      }).ok,
    ).toBe(false);
  });

  it("resolveEffectiveLockedMappool falls back to default when a configured cup/custom pool becomes inactive", async () => {
    const db = createMockDb({
      activeDuelMaps: [{ slug: "wfdm1", displayName: "flew over" }],
      liveCupRows: [],
      mappoolRows: [],
    }) as unknown as Database;

    const info = await resolveEffectiveLockedMappool(db, "ended-cup-2026");
    expect(info).toEqual({
      configuredLockedMappool: "ended-cup-2026",
      effectiveLockedMappool: "default",
      lockedMappoolDisplayName: "Warfork Ranked Active Duel Pool",
      lockedMappoolFallback: true,
    });
  });

  it("buildStickyPanelMessage renders appropriate buttons for unlocked, default-locked, pool-locked, and fallback panels", () => {
    const unlocked = buildStickyPanelMessage({
      scopeLabel: "global",
      allowedRegions: ["eu-west"],
      activeMappools: [{ slug: "spring-cup", displayName: "Spring Cup" }],
      buckets: [],
      activeMatches: [],
    });
    expect(unlocked.components).toHaveLength(2);

    const lockedDefault = buildStickyPanelMessage({
      scopeLabel: "global",
      allowedRegions: ["eu-west"],
      activeMappools: [{ slug: "spring-cup", displayName: "Spring Cup" }],
      buckets: [],
      activeMatches: [],
      lockedMappool: "default",
      configuredLockedMappool: "ended-cup",
      lockedMappoolFallback: true,
    });
    expect(lockedDefault.components).toHaveLength(1);
    const fallbackEmbed = (lockedDefault.embeds![0] as { toJSON: () => APIEmbed }).toJSON();
    expect(fallbackEmbed.footer?.text).toContain('Locked pool "ended-cup" is inactive');

    const lockedCup = buildStickyPanelMessage({
      scopeLabel: "global",
      allowedRegions: ["eu-west"],
      activeMappools: [{ slug: "spring-cup", displayName: "Spring Cup" }],
      buckets: [],
      activeMatches: [],
      lockedMappool: "spring-cup",
      lockedMappoolDisplayName: "Spring Cup",
    });
    expect(lockedCup.components).toHaveLength(1);
    const lockedButtons = (
      lockedCup.components![0] as { toJSON: () => { components: Array<{ custom_id: string }> } }
    ).toJSON().components;
    expect(lockedButtons.map((b) => b.custom_id)).toEqual([
      "wfr:panel:join:eu-west:spring-cup",
      "wfr:panel:leave",
    ]);
  });

  it("executeMapsAction supports rawPool='default' and live cup slugs", async () => {
    const db = createMockDb({
      activeDuelMaps: [
        { slug: "wfdm1", displayName: "flew over" },
        { slug: "wfdm2", displayName: "dream on" },
      ],
      liveCupRows: [
        {
          slug: "spring-cup",
          title: "Spring Cup",
          mappoolSlugs: ["wfdm2"],
        },
      ],
      mappoolRows: [],
    });
    const ctx = createMockCtx(db);

    const defaultPayload = await executeMapsAction(ctx, { rawPool: "default" });
    expect(defaultPayload.embeds).toHaveLength(1);
    const defaultJson = defaultPayload.embeds![0]!.toJSON() as APIEmbed;
    expect(defaultJson.title).toBe("Warfork Ranked — Active Duel Map Pool");
    expect(defaultJson.fields?.[1]?.value).toContain("`spring-cup`");
    expect(defaultJson.fields?.[1]?.value).toContain("(live cup)");

    const cupPayload = await executeMapsAction(ctx, { rawPool: "spring-cup" });
    expect(cupPayload.embeds).toHaveLength(1);
    const cupJson = cupPayload.embeds![0]!.toJSON() as APIEmbed;
    expect(cupJson.title).toBe("Live Cup Mappool: Spring Cup (`spring-cup`)");
    expect(cupJson.description).toContain("`wfdm2`");
  });

  it("autocomplete handles pool (locked vs unlocked), setup mappool, and staff slug cleanly", async () => {
    const db = createMockDb({
      activeDuelMaps: [{ slug: "wfdm1", displayName: "flew over" }],
      liveCupRows: [
        {
          slug: "spring-cup",
          title: "Spring Cup",
          mappoolSlugs: ["wfdm1"],
        },
      ],
      mappoolRows: [
        {
          slug: "wintercup",
          displayName: "Winter Cup",
          isActive: true,
          mapSlugs: ["wfdm1"],
        },
      ],
      channelConfig: {
        channelId: "ch_locked",
        discordServerId: "guild_1",
        mode: "pickup",
        queueScope: "global",
        allowedRegions: null,
        lockedMappool: "spring-cup",
      },
    });
    const ctx = createMockCtx(db);

    // /add pool in a locked channel returns ONLY the locked pool
    const respondLocked = vi.fn(async () => {});
    await handleInteraction(
      {
        isAutocomplete: () => true,
        isButton: () => false,
        isChatInputCommand: () => false,
        isRepliable: () => false,
        commandName: "add",
        guildId: "guild_1",
        channelId: "ch_locked",
        options: { getFocused: () => ({ name: "pool", value: "" }) },
        user: { id: "12345" },
        respond: respondLocked,
      } as unknown as Interaction,
      ctx,
    );
    expect(respondLocked).toHaveBeenCalledWith([
      {
        name: "spring-cup — Spring Cup (live cup)",
        value: "spring-cup",
      },
    ]);

    // /setup channel mappool returns any + default + live cups + custom pools
    const respondSetup = vi.fn(async () => {});
    await handleInteraction(
      {
        isAutocomplete: () => true,
        isButton: () => false,
        isChatInputCommand: () => false,
        isRepliable: () => false,
        commandName: "setup",
        guildId: "guild_1",
        channelId: "ch_locked",
        options: { getFocused: () => ({ name: "mappool", value: "" }) },
        user: { id: "12345" },
        respond: respondSetup,
      } as unknown as Interaction,
      ctx,
    );
    expect(respondSetup).toHaveBeenCalledWith([
      {
        name: "any — Allow Default + all active cup/custom mappools",
        value: "any",
      },
      {
        name: "default — Warfork Ranked Active Duel Pool only",
        value: "default",
      },
      {
        name: "spring-cup — Spring Cup (live cup)",
        value: "spring-cup",
      },
      {
        name: "wintercup — Winter Cup",
        value: "wintercup",
      },
    ]);

    // /mappool edit slug returns ONLY custom pickup_mappools (never default or live cups)
    const respondSlug = vi.fn(async () => {});
    await handleInteraction(
      {
        isAutocomplete: () => true,
        isButton: () => false,
        isChatInputCommand: () => false,
        isRepliable: () => false,
        commandName: "mappool",
        options: { getFocused: () => ({ name: "slug", value: "" }) },
        user: { id: "12345" },
        respond: respondSlug,
      } as unknown as Interaction,
      ctx,
    );
    expect(respondSlug).toHaveBeenCalledWith([
      {
        name: "wintercup — Winter Cup",
        value: "wintercup",
      },
    ]);
  });
});
