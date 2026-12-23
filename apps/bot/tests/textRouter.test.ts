import { describe, expect, it } from "vitest";
import { parseTextPickupCommand } from "../src/handlers/textRouter.js";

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
});
