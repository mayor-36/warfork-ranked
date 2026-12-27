import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatInputCommandInteraction } from "discord.js";
import type { BotRuntimeContext } from "../src/handlers/context.js";

const mockStaffState = vi.hoisted(() => ({
  resolveDiscordStaffActor: vi.fn(),
  writeBotAuditLog: vi.fn(),
}));

vi.mock("../src/services/playerContext.js", async () => {
  const actual = await vi.importActual<
    typeof import("../src/services/playerContext.js")
  >("../src/services/playerContext.js");
  return {
    ...actual,
    resolveDiscordStaffActor: mockStaffState.resolveDiscordStaffActor,
  };
});

vi.mock("../src/audit.js", async () => {
  const actual = await vi.importActual<typeof import("../src/audit.js")>(
    "../src/audit.js",
  );
  return {
    ...actual,
    writeBotAuditLog: mockStaffState.writeBotAuditLog,
  };
});

import { handlePickupServerCommand } from "../src/handlers/staffCommands.js";

function makeStaffInteraction(
  subcommand: "list" | "add" | "edit" | "remove",
  opts: {
    strings?: Record<string, string | null>;
    integers?: Record<string, number | null>;
    booleans?: Record<string, boolean | null>;
  } = {},
) {
  const deferReply = vi.fn(async () => {});
  const editReply = vi.fn(async () => {});
  const interaction = {
    commandName: "pickup-server",
    user: { id: "discord_owner_1", username: "Owner" },
    guildId: "guild_1",
    options: {
      getSubcommand: vi.fn(() => subcommand),
      getString: vi.fn((name: string) => opts.strings?.[name] ?? null),
      getInteger: vi.fn((name: string) => opts.integers?.[name] ?? null),
      getBoolean: vi.fn((name: string) => opts.booleans?.[name] ?? null),
    },
    deferReply,
    editReply,
  } as unknown as ChatInputCommandInteraction;

  return { interaction, deferReply, editReply };
}

describe("/pickup-server staff RBAC, validation & audited CRUD", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStaffState.resolveDiscordStaffActor.mockResolvedValue({
      ok: true,
      steamId: "76561198000000001",
      role: "owner",
    });
    mockStaffState.writeBotAuditLog.mockResolvedValue(undefined);
  });

  it("rejects non-owner / unauthorized users before touching DB", async () => {
    mockStaffState.resolveDiscordStaffActor.mockResolvedValue({
      ok: false,
      error: "Missing required Warfork Ranked staff permission (`servers:manage`).",
    });

    const ctx = {
      db: {},
      env: { adminOwnerSteamIds: new Set<string>() },
    } as unknown as BotRuntimeContext;

    const { interaction, editReply } = makeStaffInteraction("list");
    await handlePickupServerCommand(interaction, ctx);

    expect(mockStaffState.resolveDiscordStaffActor).toHaveBeenCalledWith(
      ctx.db,
      "discord_owner_1",
      ctx.env.adminOwnerSteamIds,
      "servers:manage",
    );
    expect(editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("servers:manage"),
      }),
    );
  });

  it("rejects private IPv4 and unsafe passwords on /pickup-server add", async () => {
    const ctx = {
      db: {},
      env: { adminOwnerSteamIds: new Set<string>() },
    } as unknown as BotRuntimeContext;

    const badIp = makeStaffInteraction("add", {
      strings: {
        mode: "unranked-bomb",
        host: "192.168.1.50",
        location: "LAN",
      },
      integers: { port: 44405, sort_order: 1 },
    });
    await handlePickupServerCommand(badIp.interaction, ctx);
    expect(badIp.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Invalid community server configuration"),
      }),
    );

    const badPw = makeStaffInteraction("add", {
      strings: {
        mode: "unranked-duel",
        host: "5.78.129.42",
        location: "US West",
        password: "bad`tick",
      },
      integers: { port: 44405, sort_order: 1 },
    });
    await handlePickupServerCommand(badPw.interaction, ctx);
    expect(badPw.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Invalid community server configuration"),
      }),
    );
  });

  it("adds a valid community server and records hasPassword (never plaintext password) in admin_audit_logs", async () => {
    const insertedRow = {
      id: 42,
      gametype: "unranked-bomb",
      host: "5.78.129.42",
      udpPort: 44405,
      locationLabel: "US West",
      password: "secretpassword",
      sortOrder: 1,
      isActive: true,
    };

    const tx = {
      insert: vi.fn(() => ({
        values: vi.fn(() => ({
          returning: vi.fn(async () => [insertedRow]),
        })),
      })),
    };

    const ctx = {
      db: {
        transaction: vi.fn(async (fn: (t: unknown) => Promise<unknown>) =>
          fn(tx),
        ),
      },
      env: { adminOwnerSteamIds: new Set<string>() },
    } as unknown as BotRuntimeContext;

    const { interaction, editReply } = makeStaffInteraction("add", {
      strings: {
        mode: "unranked-bomb",
        host: "5.78.129.42",
        location: "US West",
        password: "secretpassword",
      },
      integers: { port: 44405, sort_order: 1 },
    });

    await handlePickupServerCommand(interaction, ctx);

    expect(mockStaffState.writeBotAuditLog).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        action: "pickup_server.create",
        targetType: "pickup_community_server",
        targetId: "42",
        payload: expect.objectContaining({
          hasPassword: true,
          host: "5.78.129.42",
          udpPort: 44405,
        }),
      }),
    );
    const auditPayload = mockStaffState.writeBotAuditLog.mock.calls[0]?.[1]
      ?.payload as Record<string, unknown>;
    expect(auditPayload).not.toHaveProperty("password");
    expect(JSON.stringify(auditPayload)).not.toContain("secretpassword");

    expect(editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Added community server **#42**"),
      }),
    );
  });

  it("edits and removes community servers with audit logging", async () => {
    const existingRow = {
      id: 42,
      gametype: "unranked-duel",
      host: "5.78.129.42",
      udpPort: 44405,
      locationLabel: "US West",
      password: "oldpw",
      sortOrder: 1,
      isActive: true,
    };

    const tx = {
      update: vi.fn(() => ({
        set: vi.fn(() => ({
          where: vi.fn(async () => []),
        })),
      })),
      delete: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn(async () => [existingRow]),
        })),
      })),
    };

    const ctx = {
      db: {
        select: vi.fn(() => ({
          from: vi.fn(() => ({
            where: vi.fn(() => ({
              limit: vi.fn(async () => [existingRow]),
            })),
          })),
        })),
        transaction: vi.fn(async (fn: (t: unknown) => Promise<unknown>) =>
          fn(tx),
        ),
      },
      env: { adminOwnerSteamIds: new Set<string>() },
    } as unknown as BotRuntimeContext;

    const editCall = makeStaffInteraction("edit", {
      integers: { id: 42 },
      booleans: { clear_password: true, active: false },
    });
    await handlePickupServerCommand(editCall.interaction, ctx);
    expect(mockStaffState.writeBotAuditLog).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        action: "pickup_server.update",
        targetId: "42",
        payload: expect.objectContaining({
          hasPassword: false,
          isActive: false,
        }),
      }),
    );

    const removeCall = makeStaffInteraction("remove", {
      integers: { id: 42 },
    });
    await handlePickupServerCommand(removeCall.interaction, ctx);
    expect(mockStaffState.writeBotAuditLog).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        action: "pickup_server.delete",
        targetId: "42",
      }),
    );
    expect(removeCall.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Removed community server **#42**"),
      }),
    );
  });
});
