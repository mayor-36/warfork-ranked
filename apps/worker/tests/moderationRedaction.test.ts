import { describe, expect, it } from "vitest";
import {
  playerBans,
  playerModeration,
  slurAllowlist,
  slurRules,
  type Database,
} from "@warfork-ranked/db";
import type { UnlockedMatchAchievement } from "../src/ingest/achievements.js";
import { redactMatchIngestNames } from "../src/ingest/moderation.js";
import type { PlayerMatchRatingDelta } from "../src/ingest/ranks.js";

function createMockModerationDb(data: {
  slurRules?: Array<{ id: number; normalizedTerm: string; matchMode: string }>;
  slurAllowlist?: Array<{ normalizedTerm: string }>;
  playerModeration?: Array<{
    steamId: string;
    obscureName: boolean;
    displayNameOverride: string | null;
  }>;
  hiddenBans?: Array<{ steamId: string }>;
}): Database {
  const mockDb = {
    select: () => ({
      from: (table: unknown) => {
        if (table === slurRules) {
          return {
            where: async () => data.slurRules ?? [],
          };
        }
        if (table === slurAllowlist) {
          return Promise.resolve(data.slurAllowlist ?? []);
        }
        if (table === playerModeration) {
          return {
            where: async () => data.playerModeration ?? [],
          };
        }
        if (table === playerBans) {
          return {
            where: async () => data.hiddenBans ?? [],
          };
        }
        throw new Error("Unexpected table queried in mockModerationDb");
      },
    }),
  };

  return mockDb as unknown as Database;
}

function makePlayerDelta(
  steamId: string,
  rawName: string,
  cleanName: string,
): PlayerMatchRatingDelta {
  return {
    steamId,
    rawName,
    cleanName,
    teamIndex: 0,
    score: 10,
    overall: {
      scope: "all",
      provisionalThreshold: 5,
      displayBefore: 1500,
      displayAfter: 1520,
      displayDelta: 20,
      rankBefore: 5,
      rankAfter: 4,
      rankDelta: 1,
      wasProvisional: false,
      isProvisional: false,
      matchesPlayedBefore: 10,
      matchesPlayedAfter: 11,
    },
    map: null,
  };
}

function makeAchievement(
  steamId: string,
  rawName: string,
  cleanName: string,
): UnlockedMatchAchievement {
  return {
    steamId,
    rawName,
    cleanName,
    id: "first_win",
    name: "First Blood",
    tier: "bronze",
    category: "ladder",
    detail: "Won first duel",
  };
}

describe("P1B-12.4: redactMatchIngestNames active hide_profile ban parity", () => {
  it("redacts both players and achievements to [Redacted] for active hide_profile=true bans even without player_moderation.obscure_name", async () => {
    const bannedSteam = "76561198000000099";
    const cleanSteam = "76561198000000001";

    const db = createMockModerationDb({
      slurRules: [],
      slurAllowlist: [],
      playerModeration: [],
      hiddenBans: [{ steamId: bannedSteam }],
    });

    const result = await redactMatchIngestNames(
      db,
      [
        makePlayerDelta(bannedSteam, "^1BannedGuy", "BannedGuy"),
        makePlayerDelta(cleanSteam, "^2CleanPlayer", "CleanPlayer"),
      ],
      [
        makeAchievement(bannedSteam, "^1BannedGuy", "BannedGuy"),
        makeAchievement(cleanSteam, "^2CleanPlayer", "CleanPlayer"),
      ],
    );

    expect(result.players[0]).toMatchObject({
      steamId: bannedSteam,
      rawName: "[Redacted]",
      cleanName: "[Redacted]",
    });
    expect(result.players[1]).toMatchObject({
      steamId: cleanSteam,
      rawName: "^2CleanPlayer",
      cleanName: "CleanPlayer",
    });

    expect(result.achievements[0]).toMatchObject({
      steamId: bannedSteam,
      rawName: "[Redacted]",
      cleanName: "[Redacted]",
    });
    expect(result.achievements[1]).toMatchObject({
      steamId: cleanSteam,
      rawName: "^2CleanPlayer",
      cleanName: "CleanPlayer",
    });
  });

  it("still applies player_moderation overrides and slur rules for non-hidden-banned players", async () => {
    const obscuredSteam = "76561198000000010";
    const slurSteam = "76561198000000011";

    const db = createMockModerationDb({
      slurRules: [
        { id: 1, normalizedTerm: "badslur", matchMode: "substring" },
      ],
      slurAllowlist: [],
      playerModeration: [
        {
          steamId: obscuredSteam,
          obscureName: true,
          displayNameOverride: "Anonymous Duelist",
        },
      ],
      hiddenBans: [],
    });

    const result = await redactMatchIngestNames(
      db,
      [
        makePlayerDelta(obscuredSteam, "^1Original", "Original"),
        makePlayerDelta(slurSteam, "^1BadSlurUser", "BadSlurUser"),
      ],
      [],
    );

    expect(result.players[0]).toMatchObject({
      rawName: "Anonymous Duelist",
      cleanName: "Anonymous Duelist",
    });
    expect(result.players[1]).toMatchObject({
      rawName: "[Redacted]",
      cleanName: "[Redacted]",
    });
  });
});
