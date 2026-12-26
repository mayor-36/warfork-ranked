import { describe, expect, it, vi } from "vitest";
import type { APIEmbed, Interaction } from "discord.js";
import {
  adminUsers,
  discordLinks,
  maps,
  pickupMappools,
  playerBans,
} from "@warfork-ranked/db";
import { executeMapsAction } from "../src/handlers/communityCommands.js";
import type { BotRuntimeContext } from "../src/handlers/context.js";
import { handleInteraction } from "../src/handlers/interactions.js";
import { buildMappoolListEmbed } from "../src/handlers/staffCommands.js";

function createMockDb(options: {
  activeDuelMaps?: Array<{ slug: string; displayName: string }>;
  mappoolRows?: Array<{
    slug: string;
    displayName: string;
    isActive: boolean;
    mapSlugs: string[];
  }>;
  staffSteamId?: string;
}) {
  const activeDuelMaps = options.activeDuelMaps ?? [];
  const mappoolRows = options.mappoolRows ?? [];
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
        if (table === pickupMappools) {
          return {
            where: vi.fn(() => ({
              orderBy: vi.fn(async () => mappoolRows),
              limit: vi.fn(async () => mappoolRows.slice(0, 1)),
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

describe("Default mappool visibility & selection", () => {
  it("buildMappoolListEmbed displays default Warfork Ranked maps even when no custom pools exist", () => {
    const embed = buildMappoolListEmbed(
      [
        { slug: "wfdm1", displayName: "flew over" },
        { slug: "wfdm12", displayName: "courtyard" },
      ],
      [],
    );
    const json = embed.toJSON() as APIEmbed;
    expect(json.title).toBe("Pickup Mappools");
    expect(json.description).toContain(
      "Default — Warfork Ranked Active Duel Pool (2 maps)",
    );
    expect(json.description).toContain("`wfdm1`, `wfdm12`");
    expect(json.description).toContain("Custom Cup Mappools (0)");
    expect(json.description).toContain("No custom cup mappools configured yet");
  });

  it("buildMappoolListEmbed displays both default maps and custom cup mappools", () => {
    const embed = buildMappoolListEmbed(
      [{ slug: "wfdm2", displayName: "dream on" }],
      [
        {
          slug: "wintercup",
          displayName: "Winter Cup",
          isActive: true,
          mapSlugs: ["wfdm2", "wfdm12"],
        },
      ],
    );
    const json = embed.toJSON() as APIEmbed;
    expect(json.description).toContain(
      "Default — Warfork Ranked Active Duel Pool (1 maps)",
    );
    expect(json.description).toContain("Custom Cup Mappools (1)");
    expect(json.description).toContain("`wintercup` — **Winter Cup**");
  });

  it("executeMapsAction treats rawPool='default' as the default Warfork Ranked Duel map pool", async () => {
    const db = createMockDb({
      activeDuelMaps: [
        { slug: "wfdm1", displayName: "flew over" },
        { slug: "wfdm2", displayName: "dream on" },
      ],
      mappoolRows: [],
    });
    const ctx = createMockCtx(db);

    const payload = await executeMapsAction(ctx, { rawPool: "default" });
    expect(payload.content).toBeUndefined();
    expect(payload.embeds).toHaveLength(1);
    const json = payload.embeds![0]!.toJSON() as APIEmbed;
    expect(json.title).toBe("Warfork Ranked — Active Duel Map Pool");
    expect(json.fields?.[0]?.name).toBe("Default Duel Maps (2)");
    expect(json.fields?.[0]?.value).toContain("`wfdm1`");
    expect(json.fields?.[0]?.value).toContain("`wfdm2`");
  });

  it("autocomplete for 'pool' returns the built-in default choice when no custom pools exist and filters by query", async () => {
    const db = createMockDb({
      mappoolRows: [],
    });
    const ctx = createMockCtx(db);

    const respondEmpty = vi.fn(async () => {});
    await handleInteraction(
      {
        isAutocomplete: () => true,
        isButton: () => false,
        isChatInputCommand: () => false,
        isRepliable: () => false,
        options: {
          getFocused: () => ({ name: "pool", value: "" }),
        },
        user: { id: "12345" },
        respond: respondEmpty,
      } as unknown as Interaction,
      ctx,
    );
    expect(respondEmpty).toHaveBeenCalledWith([
      {
        name: "default — Warfork Ranked Active Duel Pool",
        value: "default",
      },
    ]);

    const respondFiltered = vi.fn(async () => {});
    await handleInteraction(
      {
        isAutocomplete: () => true,
        isButton: () => false,
        isChatInputCommand: () => false,
        isRepliable: () => false,
        options: {
          getFocused: () => ({ name: "pool", value: "winter" }),
        },
        user: { id: "12345" },
        respond: respondFiltered,
      } as unknown as Interaction,
      ctx,
    );
    expect(respondFiltered).toHaveBeenCalledWith([]);
  });

  it("autocomplete for 'slug' (/mappool edit|delete) does NOT include the built-in default choice", async () => {
    const db = createMockDb({
      mappoolRows: [
        {
          slug: "wintercup",
          displayName: "Winter Cup",
          isActive: true,
          mapSlugs: ["wfdm1"],
        },
      ],
    });
    const ctx = createMockCtx(db);

    const respond = vi.fn(async () => {});
    await handleInteraction(
      {
        isAutocomplete: () => true,
        isButton: () => false,
        isChatInputCommand: () => false,
        isRepliable: () => false,
        options: {
          getFocused: () => ({ name: "slug", value: "" }),
        },
        user: { id: "12345" },
        respond,
      } as unknown as Interaction,
      ctx,
    );
    expect(respond).toHaveBeenCalledWith([
      {
        name: "wintercup — Winter Cup",
        value: "wintercup",
      },
    ]);
  });
});
