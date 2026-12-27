import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MessageFlags,
  type ChatInputCommandInteraction,
  type Interaction,
} from "discord.js";
import type { BotRuntimeContext } from "../src/handlers/context.js";

const mockState = vi.hoisted(() => ({
  resolveChannelContext: vi.fn(),
  joinQueue: vi.fn(),
  removeFromQueue: vi.fn(),
  resolvePlayerContexts: vi.fn(),
  resolvePlayerRegionPreferences: vi.fn(),
}));

vi.mock("../src/services/pickupEngine.js", async () => {
  const actual = await vi.importActual<
    typeof import("../src/services/pickupEngine.js")
  >("../src/services/pickupEngine.js");
  return {
    ...actual,
    resolveChannelContext: mockState.resolveChannelContext,
    joinQueue: mockState.joinQueue,
    removeFromQueue: mockState.removeFromQueue,
  };
});

vi.mock("../src/services/playerContext.js", async () => {
  const actual = await vi.importActual<
    typeof import("../src/services/playerContext.js")
  >("../src/services/playerContext.js");
  return {
    ...actual,
    resolvePlayerContexts: mockState.resolvePlayerContexts,
    resolvePlayerRegionPreferences: mockState.resolvePlayerRegionPreferences,
  };
});

import { handleInteraction } from "../src/handlers/interactions.js";
import {
  executeJoinQueueAction,
  executeRemoveQueueAction,
  handleAddCommand,
  handleRemoveCommand,
} from "../src/handlers/pickupCommands.js";
import { BANNED_PLAYER_NOTICE } from "../src/services/playerContext.js";

function createMockDb(linkRow: { steamId: string; discordUsername: string } | null) {
  return {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => (linkRow ? [linkRow] : [])),
        })),
      })),
    })),
  };
}

function createMockCtx(linkRow: { steamId: string; discordUsername: string } | null) {
  return {
    db: createMockDb(linkRow),
    env: {
      publicSiteUrl: "https://warforkranked.com",
      r2PublicBaseUrl: null,
      adminOwnerSteamIds: new Set<string>(),
    },
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    stickyPanels: {
      scheduleRefreshForScopes: vi.fn(async () => {}),
    },
  } as unknown as BotRuntimeContext;
}

function createMockSlashInteraction(params: {
  commandName?: string;
  guildId?: string | null;
  channelId?: string;
  userId?: string;
  region?: string | null;
  pool?: string | null;
}) {
  const deferReply = vi.fn(async (_opts?: unknown) => {});
  const editReply = vi.fn(async (_opts?: unknown) => {});
  const deleteReply = vi.fn(async () => {});
  const followUp = vi.fn(async (_opts?: unknown) => {});
  const reply = vi.fn(async (_opts?: unknown) => {});

  const interaction = {
    type: 2,
    commandName: params.commandName ?? "add",
    guildId: params.guildId === undefined ? "guild_1" : params.guildId,
    channelId: params.channelId ?? "chan_1",
    user: { id: params.userId ?? "user_1", username: "val" },
    deferred: false,
    replied: false,
    ephemeral: false,
    options: {
      getString: vi.fn((name: string) => {
        if (name === "region") return params.region ?? null;
        if (name === "pool") return params.pool ?? null;
        return null;
      }),
    },
    deferReply,
    editReply,
    deleteReply,
    followUp,
    reply,
    isAutocomplete: () => false,
    isButton: () => false,
    isChatInputCommand: () => true,
    isRepliable: () => true,
  } as unknown as ChatInputCommandInteraction;

  return { interaction, deferReply, editReply, deleteReply, followUp, reply };
}

describe("Pickup commands: public slash replies & region default fallback", () => {
  const STEAM_VAL = "76561198000000123";

  beforeEach(() => {
    vi.clearAllMocks();
    mockState.resolveChannelContext.mockResolvedValue({
      channelConfig: null,
      serverConfig: null,
      poolScope: "global",
      scopeLabel: "global",
      allowedGametypes: ["duel"],
      allowedRegions: null,
      mode: "pickup",
      configuredLockedMappool: null,
      effectiveLockedMappool: null,
      lockedMappoolDisplayName: null,
      lockedMappoolFallback: false,
    });
    mockState.resolvePlayerContexts.mockResolvedValue(
      new Map([
        [
          STEAM_VAL,
          {
            steamId: STEAM_VAL,
            displayName: "val",
            escapedDisplayName: "val",
            rconName: "val",
            defaultRegion: null,
            regionalRating: 1620,
            isProvisional: false,
            regionalBadge: "1620",
            mapRating: null,
            mapIsProvisional: null,
            mapBadge: null,
          },
        ],
      ]),
    );
  });

  it("posts /add publicly when a player joins a queue and defaults to most-played region when profile default is unset", async () => {
    mockState.resolvePlayerRegionPreferences.mockResolvedValue({
      playerDefaultRegion: null,
      playerMostPlayedRegions: ["eu-west"],
    });
    mockState.joinQueue.mockResolvedValue({
      ok: true,
      outcome: "queued",
      steamId: STEAM_VAL,
      gametype: "duel",
      poolScope: "global",
      region: "eu-west",
      mappoolSlug: null,
      expiresAt: new Date("2026-12-25T19:00:00Z"),
      queueSize: 1,
      requiredPlayers: 2,
      affectedScopes: ["global"],
    });

    const ctx = createMockCtx({ steamId: STEAM_VAL, discordUsername: "val" });
    const { interaction, deferReply, editReply, deleteReply, followUp } =
      createMockSlashInteraction({ commandName: "add" });

    await handleAddCommand(interaction, ctx);

    // Public defer (no Ephemeral flag)
    expect(deferReply).toHaveBeenCalledWith();
    // Joined EU (most-played) rather than NA
    expect(mockState.joinQueue).toHaveBeenCalledWith(
      ctx.db,
      expect.objectContaining({ region: "eu-west", mappoolSlug: null }),
    );
    // Public editReply with player name, queue label, rating
    expect(editReply).toHaveBeenCalledTimes(1);
    const replyArg = editReply.mock.calls[0]?.[0] as { content: string };
    expect(replyArg.content).toContain("**val** joined **Ranked Duel EU** (1/2)");
    expect(replyArg.content).toContain("Rating: **1620**");
    expect(deleteReply).not.toHaveBeenCalled();
    expect(followUp).not.toHaveBeenCalled();
  });

  it("skips player region preference DB queries when an explicit region is provided", async () => {
    mockState.joinQueue.mockResolvedValue({
      ok: true,
      outcome: "queued",
      steamId: STEAM_VAL,
      poolScope: "global",
      region: "eu-west",
      mappoolSlug: null,
      expiresAt: new Date("2026-12-25T19:00:00Z"),
      queueSize: 1,
      affectedScopes: ["global"],
    });

    const ctx = createMockCtx({ steamId: STEAM_VAL, discordUsername: "val" });
    const res = await executeJoinQueueAction(ctx, {
      discordUserId: "user_1",
      guildId: "guild_1",
      channelId: "chan_1",
      rawQueueInput: "eu-west",
    });

    expect(res.ok).toBe(true);
    expect(res.ephemeral).toBe(false);
    expect(mockState.resolvePlayerRegionPreferences).not.toHaveBeenCalled();
  });

  it("keeps banned player, unlinked player, and already_queued /add responses strictly ephemeral", async () => {
    // 1. Banned player
    mockState.resolvePlayerRegionPreferences.mockResolvedValue({
      playerDefaultRegion: "eu-west",
      playerMostPlayedRegions: [],
    });
    mockState.joinQueue.mockResolvedValue({
      ok: false,
      code: "banned",
    });

    const ctx = createMockCtx({ steamId: STEAM_VAL, discordUsername: "val" });
    const bannedCall = createMockSlashInteraction({ commandName: "add" });
    await handleAddCommand(bannedCall.interaction, ctx);

    expect(bannedCall.deleteReply).toHaveBeenCalledTimes(1);
    expect(bannedCall.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        content: BANNED_PLAYER_NOTICE,
        flags: MessageFlags.Ephemeral,
      }),
    );
    expect(bannedCall.editReply).not.toHaveBeenCalled();

    // 2. Unlinked player
    const unlinkedCtx = createMockCtx(null);
    const unlinkedCall = createMockSlashInteraction({ commandName: "add" });
    await handleAddCommand(unlinkedCall.interaction, unlinkedCtx);

    expect(unlinkedCall.deleteReply).toHaveBeenCalledTimes(1);
    expect(unlinkedCall.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        flags: MessageFlags.Ephemeral,
      }),
    );
    expect(unlinkedCall.editReply).not.toHaveBeenCalled();

    // 3. already_queued refresh
    mockState.joinQueue.mockResolvedValue({
      ok: true,
      outcome: "already_queued",
      steamId: STEAM_VAL,
      poolScope: "global",
      region: "eu-west",
      mappoolSlug: null,
      expiresAt: new Date("2026-12-25T19:00:00Z"),
      queueSize: 1,
      affectedScopes: ["global"],
    });
    const refreshCall = createMockSlashInteraction({ commandName: "add" });
    await handleAddCommand(refreshCall.interaction, ctx);

    expect(refreshCall.deleteReply).toHaveBeenCalledTimes(1);
    expect(refreshCall.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        flags: MessageFlags.Ephemeral,
      }),
    );
    expect(refreshCall.editReply).not.toHaveBeenCalled();
  });

  it("posts /remove publicly when removedCount > 0 and keeps no-op /remove ephemeral", async () => {
    mockState.removeFromQueue.mockResolvedValue({
      removedCount: 1,
      removedRegions: ["eu-west"],
      removedQueues: [{ gametype: "duel", region: "eu-west", mappoolSlug: null }],
      steamId: STEAM_VAL,
      discordDisplayName: null,
      affectedScopes: ["global"],
    });

    const ctx = createMockCtx({ steamId: STEAM_VAL, discordUsername: "val" });
    const leaveCall = createMockSlashInteraction({ commandName: "remove" });
    await handleRemoveCommand(leaveCall.interaction, ctx);

    expect(leaveCall.deferReply).toHaveBeenCalledWith();
    expect(leaveCall.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "👋 **val** left **Ranked Duel EU**.",
      }),
    );
    expect(leaveCall.deleteReply).not.toHaveBeenCalled();

    // No-op /remove -> ephemeral
    mockState.removeFromQueue.mockResolvedValue({
      removedCount: 0,
      removedRegions: [],
      removedQueues: [],
      steamId: null,
      affectedScopes: [],
    });
    const noopCall = createMockSlashInteraction({ commandName: "remove" });
    await handleRemoveCommand(noopCall.interaction, ctx);

    expect(noopCall.deleteReply).toHaveBeenCalledTimes(1);
    expect(noopCall.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "You are not currently in any matching pickup queue.",
        flags: MessageFlags.Ephemeral,
      }),
    );
    expect(noopCall.editReply).not.toHaveBeenCalled();
  });

  it("resolves omitted region for -duel using profile default -> most-played fallback", async () => {
    mockState.resolvePlayerRegionPreferences.mockResolvedValue({
      playerDefaultRegion: null,
      playerMostPlayedRegions: ["eu-west"],
    });
    mockState.removeFromQueue.mockResolvedValue({
      removedCount: 1,
      removedRegions: ["eu-west"],
      removedQueues: [{ region: "eu-west", mappoolSlug: null }],
      steamId: STEAM_VAL,
      affectedScopes: ["global"],
    });

    const ctx = createMockCtx({ steamId: STEAM_VAL, discordUsername: "val" });
    const res = await executeRemoveQueueAction(ctx, {
      discordUserId: "user_1",
      guildId: "guild_1",
      channelId: "chan_1",
      rawQueueInput: "duel",
    });

    expect(res.ok).toBe(true);
    expect(res.ephemeral).toBe(false);
    expect(mockState.removeFromQueue).toHaveBeenCalledWith(
      ctx.db,
      expect.objectContaining({ region: "eu-west", mappoolSlug: null }),
    );
  });

  it("deletes public deferred reply and sends ephemeral fallback on unexpected interaction errors", async () => {
    mockState.resolveChannelContext.mockRejectedValueOnce(
      new Error("unexpected db failure"),
    );

    const ctx = createMockCtx({ steamId: STEAM_VAL, discordUsername: "val" });
    const mock = createMockSlashInteraction({ commandName: "add" });
    mock.deferReply.mockImplementation(async () => {
      (mock.interaction as { deferred: boolean }).deferred = true;
    });

    await handleInteraction(mock.interaction as unknown as Interaction, ctx);

    expect(mock.deleteReply).toHaveBeenCalledTimes(1);
    expect(mock.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        flags: MessageFlags.Ephemeral,
      }),
    );
    expect(mock.editReply).not.toHaveBeenCalled();
  });

  it("allows unlinked users to join Unranked Bomb in an unranked channel without ratings or Steam link prompt", async () => {
    mockState.resolveChannelContext.mockResolvedValue({
      channelConfig: null,
      serverConfig: null,
      poolScope: "global",
      scopeLabel: "global",
      allowedGametypes: ["unranked-bomb"],
      allowedRegions: null,
      mode: "pickup",
      configuredLockedMappool: null,
      effectiveLockedMappool: null,
      lockedMappoolDisplayName: null,
      lockedMappoolFallback: false,
    });
    mockState.joinQueue.mockResolvedValue({
      ok: true,
      outcome: "queued",
      steamId: null,
      gametype: "unranked-bomb",
      poolScope: "global",
      region: "any",
      mappoolSlug: null,
      expiresAt: new Date("2026-12-25T19:00:00Z"),
      queueSize: 3,
      requiredPlayers: 6,
      affectedScopes: ["global"],
    });

    const unlinkedCtx = createMockCtx(null);
    // Mock slur_rules / slur_allowlist load for resolveSanitizedDiscordDisplayName
    (unlinkedCtx.db as unknown as { select: ReturnType<typeof vi.fn> }).select = vi.fn(() => ({
      from: vi.fn(() => {
        const res = Promise.resolve([]);
        return Object.assign(res, {
          where: vi.fn(() => Object.assign(Promise.resolve([]), {
            limit: vi.fn(async () => []),
          })),
        });
      }),
    }));

    const res = await executeJoinQueueAction(unlinkedCtx, {
      discordUserId: "unlinked_user",
      guildId: "guild_1",
      channelId: "chan_1",
      rawQueueInput: "",
      discordDisplayName: "UnlinkedPlayer",
    });

    expect(res.ok).toBe(true);
    expect(res.ephemeral).toBe(false);
    expect(res.replyText).toContain("**UnlinkedPlayer** joined **Unranked Bomb** (3/6)");
    expect(res.replyText).not.toContain("Rating:");
    expect(mockState.joinQueue).toHaveBeenCalledWith(
      unlinkedCtx.db,
      expect.objectContaining({
        gametype: "unranked-bomb",
        region: "any",
        mappoolSlug: null,
        discordDisplayName: "UnlinkedPlayer",
      }),
    );
  });
});
