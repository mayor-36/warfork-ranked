import { describe, expect, it, vi } from "vitest";
import type { Message } from "discord.js";
import type { BotRuntimeContext } from "../src/handlers/context.js";
import {
  handleTextMessage,
  invalidateChannelConfigCache,
  parseTextPickupCommand,
  parseWhoTextArgs,
} from "../src/handlers/textRouter.js";

describe("parseTextPickupCommand (PUBobot2-safe text router)", () => {
  const defaultCfg = { textPrefix: "!", shorthandEnabled: true };

  it("parses ++ / -- and +<region> / -<region> shorthand when enabled", () => {
    expect(parseTextPickupCommand("++", defaultCfg)).toEqual({
      type: "add",
      args: "",
    });
    expect(parseTextPickupCommand("++ eu wintercup", defaultCfg)).toEqual({
      type: "add",
      args: "eu wintercup",
    });
    expect(parseTextPickupCommand("--", defaultCfg)).toEqual({
      type: "remove",
      args: "",
    });
    expect(parseTextPickupCommand("+eu", defaultCfg)).toEqual({
      type: "add",
      args: "eu",
    });
    expect(parseTextPickupCommand("+eu wintercup", defaultCfg)).toEqual({
      type: "add",
      args: "eu wintercup",
    });
    expect(parseTextPickupCommand("-na", defaultCfg)).toEqual({
      type: "remove",
      args: "na",
    });
  });

  it("ignores pure numeric chat reactions like +1 or -1", () => {
    expect(parseTextPickupCommand("+1", defaultCfg)).toBeNull();
    expect(parseTextPickupCommand("-10", defaultCfg)).toBeNull();
    expect(parseTextPickupCommand("+100", defaultCfg)).toBeNull();
  });

  it("ignores shorthand when shorthandEnabled is false", () => {
    const noShort = { textPrefix: "!", shorthandEnabled: false };
    expect(parseTextPickupCommand("++", noShort)).toBeNull();
    expect(parseTextPickupCommand("--", noShort)).toBeNull();
    expect(parseTextPickupCommand("+eu", noShort)).toBeNull();
    expect(parseTextPickupCommand("!add eu", noShort)).toEqual({
      type: "add",
      args: "eu",
    });
  });

  it("supports custom prefixes for coexisting with PUBobot2", () => {
    const dotCfg = { textPrefix: ".", shorthandEnabled: false };
    expect(parseTextPickupCommand("!add eu", dotCfg)).toBeNull();
    expect(parseTextPickupCommand(".add duel eu wintercup", dotCfg)).toEqual({
      type: "add",
      args: "duel eu wintercup",
    });

    const wfrCfg = { textPrefix: "wfr!", shorthandEnabled: false };
    expect(parseTextPickupCommand("wfr!rem eu", wfrCfg)).toEqual({
      type: "remove",
      args: "eu",
    });
    expect(parseTextPickupCommand("wfr!who na", wfrCfg)).toEqual({
      type: "who",
      args: "na",
    });
    expect(parseTextPickupCommand("wfr!expire 90", wfrCfg)).toEqual({
      type: "expire",
      args: "90",
    });
    expect(parseTextPickupCommand("wfr!cancel", wfrCfg)).toEqual({
      type: "cancel",
    });
  });

  it("parses Milestone 4.5 community stats, servers, maps, and promote aliases", () => {
    expect(parseTextPickupCommand("!top eu wfdm12", defaultCfg)).toEqual({
      type: "top",
      args: "eu wfdm12",
    });
    expect(parseTextPickupCommand("!stats Alice", defaultCfg)).toEqual({
      type: "stats",
      args: "Alice",
    });
    expect(parseTextPickupCommand("!lastgame", defaultCfg)).toEqual({
      type: "lastgame",
      args: "",
    });
    expect(parseTextPickupCommand("!lastgames Bob", defaultCfg)).toEqual({
      type: "lastgames",
      args: "Bob",
    });
    expect(parseTextPickupCommand("!h2h Alice Bob", defaultCfg)).toEqual({
      type: "h2h",
      args: "Alice Bob",
    });
    expect(parseTextPickupCommand("!servers eu", defaultCfg)).toEqual({
      type: "servers",
      args: "eu",
    });
    expect(parseTextPickupCommand("!maps wintercup", defaultCfg)).toEqual({
      type: "maps",
      args: "wintercup",
    });
    expect(parseTextPickupCommand("!promote eu", defaultCfg)).toEqual({
      type: "promote",
      args: "eu",
    });
  });

  it("silently ignores unrecognized prefixed commands (PUBobot2 coexistence)", () => {
    expect(parseTextPickupCommand("!pubobot", defaultCfg)).toBeNull();
    expect(parseTextPickupCommand("!help", defaultCfg)).toBeNull();
    expect(parseTextPickupCommand("!cap", defaultCfg)).toBeNull();
    expect(parseTextPickupCommand("!", defaultCfg)).toBeNull();
    expect(parseTextPickupCommand("hello world", defaultCfg)).toBeNull();
  });

  it("rejects shorthand false positives like '- na is lagging' and '+ eu anyone?'", () => {
    expect(parseTextPickupCommand("- na is lagging", defaultCfg)).toBeNull();
    expect(parseTextPickupCommand("+ eu anyone?", defaultCfg)).toBeNull();
    expect(parseTextPickupCommand("+eu anyone?", defaultCfg)).toBeNull();
    expect(parseTextPickupCommand("+hello", defaultCfg)).toBeNull();
    expect(parseTextPickupCommand("-world", defaultCfg)).toBeNull();
    expect(parseTextPickupCommand("+duel eu wintercup", defaultCfg)).toEqual({
      type: "add",
      args: "duel eu wintercup",
    });
  });

  it("parses Phase 4B unranked shorthand aliases (+bomb, +uduel, +unranked bomb, -ubomb)", () => {
    expect(parseTextPickupCommand("+bomb", defaultCfg)).toEqual({
      type: "add",
      args: "bomb",
    });
    expect(parseTextPickupCommand("+ubomb", defaultCfg)).toEqual({
      type: "add",
      args: "ubomb",
    });
    expect(parseTextPickupCommand("+uduel", defaultCfg)).toEqual({
      type: "add",
      args: "uduel",
    });
    expect(parseTextPickupCommand("+unranked-duel", defaultCfg)).toEqual({
      type: "add",
      args: "unranked-duel",
    });
    expect(parseTextPickupCommand("+unranked-bomb", defaultCfg)).toEqual({
      type: "add",
      args: "unranked-bomb",
    });
    expect(parseTextPickupCommand("+unranked duel", defaultCfg)).toEqual({
      type: "add",
      args: "unranked duel",
    });
    expect(parseTextPickupCommand("+unranked bomb", defaultCfg)).toEqual({
      type: "add",
      args: "unranked bomb",
    });
    expect(parseTextPickupCommand("-bomb", defaultCfg)).toEqual({
      type: "remove",
      args: "bomb",
    });
    expect(parseTextPickupCommand("-uduel", defaultCfg)).toEqual({
      type: "remove",
      args: "uduel",
    });
    expect(parseTextPickupCommand("-unranked-bomb", defaultCfg)).toEqual({
      type: "remove",
      args: "unranked-bomb",
    });
    // Still ignores space after + or -
    expect(parseTextPickupCommand("+ bomb anyone?", defaultCfg)).toBeNull();
    expect(parseTextPickupCommand("- bomb later", defaultCfg)).toBeNull();
  });

  it("validates !who text arguments strictly without treating arbitrary words as mappools", () => {
    const allModes = ["duel", "unranked-duel", "unranked-bomb"] as const;

    expect(parseWhoTextArgs("", allModes, null)).toEqual({
      ok: true,
      gametypeFilter: null,
      regionFilter: null,
    });
    expect(parseWhoTextArgs("eu", allModes, null)).toEqual({
      ok: true,
      gametypeFilter: null,
      regionFilter: "eu-west",
    });
    expect(parseWhoTextArgs("bomb", allModes, null)).toEqual({
      ok: true,
      gametypeFilter: "unranked-bomb",
      regionFilter: null,
    });
    expect(parseWhoTextArgs("duel na", allModes, null)).toEqual({
      ok: true,
      gametypeFilter: "duel",
      regionFilter: "na-east",
    });

    // Arbitrary words must NOT be accepted as mappool slugs
    const bogus = parseWhoTextArgs("banana", allModes, null);
    expect(bogus.ok).toBe(false);

    // Disallowed mode in single-mode channel returns a clear mode-not-allowed error
    const disallowed = parseWhoTextArgs("duel", ["unranked-bomb"], null);
    expect(disallowed.ok).toBe(false);
    if (!disallowed.ok) {
      expect(disallowed.error).toContain("not enabled in this channel");
    }
  });
});

describe("handleTextMessage resilience, filtering & channel config caching (H5)", () => {
  it("catches DB errors during channel-config lookup without throwing", async () => {
    invalidateChannelConfigCache();
    const errorLog = vi.fn();
    const failingDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              throw new Error("connection terminated unexpectedly");
            },
          }),
        }),
      }),
    };
    const ctx = {
      db: failingDb,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: errorLog },
    } as unknown as BotRuntimeContext;

    const msg = {
      author: { bot: false, id: "123" },
      webhookId: null,
      system: false,
      guildId: "guild1",
      channelId: "chan_err",
      content: "++",
    } as unknown as Message;

    await expect(handleTextMessage(msg, ctx)).resolves.toBeUndefined();
    expect(errorLog).toHaveBeenCalledTimes(1);
  });

  it("ignores webhook and system messages and caches channel configs", async () => {
    invalidateChannelConfigCache();
    const limitSpy = vi.fn(async () => []);
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: limitSpy,
          }),
        }),
      }),
    };
    const ctx = {
      db,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as BotRuntimeContext;

    const webhookMsg = {
      author: { bot: false, id: "1" },
      webhookId: "wh1",
      system: false,
      guildId: "g1",
      channelId: "ch_cache",
      content: "++",
    } as unknown as Message;
    const systemMsg = {
      author: { bot: false, id: "1" },
      webhookId: null,
      system: true,
      guildId: "g1",
      channelId: "ch_cache",
      content: "++",
    } as unknown as Message;

    await handleTextMessage(webhookMsg, ctx);
    await handleTextMessage(systemMsg, ctx);
    expect(limitSpy).toHaveBeenCalledTimes(0);

    const normalMsg = {
      author: { bot: false, id: "1" },
      webhookId: null,
      system: false,
      guildId: "g1",
      channelId: "ch_cache",
      content: "hello",
    } as unknown as Message;
    await handleTextMessage(normalMsg, ctx);
    await handleTextMessage(normalMsg, ctx);
    expect(limitSpy).toHaveBeenCalledTimes(1);

    invalidateChannelConfigCache("ch_cache");
    await handleTextMessage(normalMsg, ctx);
    expect(limitSpy).toHaveBeenCalledTimes(2);
  });
});
