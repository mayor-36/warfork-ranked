import { describe, expect, it, vi } from "vitest";
import { maps, matches, matchParticipants } from "@warfork-ranked/db";
import type {
  AppliedPlayerRating,
  applyDuelMatchRatingsForScopes,
  DbTransaction,
  DualScopeDuelRatingResult,
} from "../src/ingest/applyDuelRating.js";
import { recalculateRegionRatingsTx } from "../src/ingest/replayRegion.js";

type ApplyScopesParams = Parameters<typeof applyDuelMatchRatingsForScopes>[1];

function makeApplied(
  steamId: string,
  displayBefore: number,
  displayAfter: number,
  matchesBefore: number,
): AppliedPlayerRating {
  return {
    steamId,
    before: {
      mu: 25,
      sigma: 5,
      matchesPlayed: matchesBefore,
      lastMatchAt: new Date("2026-08-27T17:00:00Z"),
    },
    displayBefore,
    after: {
      mu: 26,
      sigma: 4.8,
      ordinal: 11.6,
      displayRating: displayAfter,
      displayDelta: displayAfter - displayBefore,
      matchesPlayed: matchesBefore + 1,
      isProvisional: false,
    },
    peakDisplayRating: Math.max(displayBefore, displayAfter),
    wins: 4,
    losses: 2,
    draws: 0,
  };
}

function createMockReplayTx(params: {
  registeredMapSlugs: string[];
  rankedMatches: Array<{
    id: number;
    matchUuid: string;
    region: string;
    gametype: string;
    mapName: string;
    endedAt: Date;
    winnerTeam: number | null;
  }>;
  participants: Array<{
    id: number;
    matchId: number;
    steamId: string;
    teamIndex: number;
  }>;
}): DbTransaction {
  const mockTx = {
    delete: () => ({
      where: async () => [],
    }),
    select: () => ({
      from: (table: unknown) => {
        if (table === maps) {
          return {
            where: async () =>
              params.registeredMapSlugs.map((slug) => ({ slug })),
          };
        }
        if (table === matches) {
          return {
            where: () => ({
              orderBy: async () => params.rankedMatches,
            }),
          };
        }
        if (table === matchParticipants) {
          return {
            where: () => ({
              orderBy: async () => params.participants,
            }),
          };
        }
        throw new Error(`Unexpected table queried in mockTx`);
      },
    }),
  };

  return mockTx as unknown as DbTransaction;
}

describe("P1B-06: Out-of-order regional replay historical rank capture", () => {
  it("captures targetRanksBefore immediately before targetMatchId and targetRanksAfter immediately after targetMatchId (before newer matches replay)", async () => {
    const pA = "76561198000000001";
    const pB = "76561198000000002";

    const tx = createMockReplayTx({
      registeredMapSlugs: ["wfdm12"],
      rankedMatches: [
        {
          id: 10,
          matchUuid: "m0_earlier",
          region: "eu-west",
          gametype: "duel",
          mapName: "wfdm12",
          endedAt: new Date("2026-08-27T17:00:00Z"),
          winnerTeam: 0,
        },
        {
          id: 20, // targetMatchId (arrived out of order after match 30)
          matchUuid: "m1_target",
          region: "eu-west",
          gametype: "duel",
          mapName: "wfdm12",
          endedAt: new Date("2026-08-27T17:10:00Z"),
          winnerTeam: 0,
        },
        {
          id: 30, // newer match that shifts ranks significantly after M1
          matchUuid: "m2_newer",
          region: "eu-west",
          gametype: "duel",
          mapName: "wfdm12",
          endedAt: new Date("2026-08-27T17:20:00Z"),
          winnerTeam: 1,
        },
      ],
      participants: [
        { id: 1, matchId: 10, steamId: pA, teamIndex: 0 },
        { id: 2, matchId: 10, steamId: pB, teamIndex: 1 },
        { id: 3, matchId: 20, steamId: pA, teamIndex: 0 },
        { id: 4, matchId: 20, steamId: pB, teamIndex: 1 },
        { id: 5, matchId: 30, steamId: pA, teamIndex: 0 },
        { id: 6, matchId: 30, steamId: pB, teamIndex: 1 },
      ],
    });

    // Simulated leaderboard ranks evolving step-by-step across M0 -> M1 -> M2
    let currentStep = 0;
    const overallRanksByStep: Record<number, Map<string, number>> = {
      0: new Map([
        [pA, 5],
        [pB, 4],
      ]),
      1: new Map([
        // After M0 (before M1): pA=#4, pB=#5
        [pA, 4],
        [pB, 5],
      ]),
      2: new Map([
        // After M1 (before M2): pA=#2, pB=#6
        [pA, 2],
        [pB, 6],
      ]),
      3: new Map([
        // After M2 (final post-replay state): pA=#7, pB=#1
        [pA, 7],
        [pB, 1],
      ]),
    };

    const mapRanksByStep: Record<number, Map<string, number>> = {
      0: new Map([
        [pA, 3],
        [pB, 2],
      ]),
      1: new Map([
        // After M0 (before M1)
        [pA, 2],
        [pB, 3],
      ]),
      2: new Map([
        // After M1 (before M2)
        [pA, 1],
        [pB, 4],
      ]),
      3: new Map([
        // After M2 (final post-replay state)
        [pA, 5],
        [pB, 1],
      ]),
    };

    const callOrder: string[] = [];

    const applyMatchRatingsFn = vi.fn(
      async (
        _tx: DbTransaction,
        p: ApplyScopesParams,
      ): Promise<DualScopeDuelRatingResult> => {
        callOrder.push(`apply:${p.matchId}`);
        currentStep += 1;
        return {
          overall: {
            outcome: "team0_win",
            playerA: makeApplied(p.team0SteamId, 1600, 1620, 6),
            playerB: makeApplied(p.team1SteamId, 1600, 1580, 6),
          },
          map: p.isMapRegistered
            ? {
                outcome: "team0_win",
                playerA: makeApplied(p.team0SteamId, 1650, 1670, 4),
                playerB: makeApplied(p.team1SteamId, 1650, 1630, 4),
              }
            : null,
        };
      },
    );

    const queryRanksFn = vi.fn(
      async (
        _tx: DbTransaction,
        p: { mapName: string; steamIds: readonly string[] },
      ): Promise<Map<string, number>> => {
        callOrder.push(`query:${p.mapName}:step${currentStep}`);
        const source =
          p.mapName === "all"
            ? overallRanksByStep[currentStep]!
            : mapRanksByStep[currentStep]!;
        return new Map(source);
      },
    );

    const replay = await recalculateRegionRatingsTx(tx, {
      gametype: "duel",
      seasonId: "all-time",
      region: "eu-west",
      targetMatchId: 20,
      captureTargetRanksBefore: true,
      captureTargetRanksAfter: true,
      applyMatchRatingsFn,
      queryRanksFn,
    });

    expect(replay.matchesReplayed).toBe(3);
    expect(replay.targetResult).not.toBeNull();

    // Verify exact historical ranks captured around M1 (step 1 -> step 2), NOT post-M2 (step 3)
    expect(replay.targetRanksBeforeOverall.get(pA)).toBe(4);
    expect(replay.targetRanksBeforeOverall.get(pB)).toBe(5);
    expect(replay.targetRanksAfterOverall.get(pA)).toBe(2);
    expect(replay.targetRanksAfterOverall.get(pB)).toBe(6);

    expect(replay.targetRanksBeforeMap.get(pA)).toBe(2);
    expect(replay.targetRanksBeforeMap.get(pB)).toBe(3);
    expect(replay.targetRanksAfterMap.get(pA)).toBe(1);
    expect(replay.targetRanksAfterMap.get(pB)).toBe(4);

    // Verify execution order: apply M0 -> query before M1 -> apply M1 -> query after M1 -> apply M2
    expect(callOrder).toEqual([
      "apply:10",
      "query:all:step1",
      "query:wfdm12:step1",
      "apply:20",
      "query:all:step2",
      "query:wfdm12:step2",
      "apply:30",
    ]);
    expect(currentStep).toBe(3);
  });

  it("skips map rank queries when the target match map is unregistered", async () => {
    const pA = "76561198000000001";
    const pB = "76561198000000002";

    const tx = createMockReplayTx({
      registeredMapSlugs: ["wfdm12"],
      rankedMatches: [
        {
          id: 20,
          matchUuid: "m1_custom",
          region: "eu-west",
          gametype: "duel",
          mapName: "custom_unregistered",
          endedAt: new Date("2026-08-27T17:10:00Z"),
          winnerTeam: 0,
        },
      ],
      participants: [
        { id: 1, matchId: 20, steamId: pA, teamIndex: 0 },
        { id: 2, matchId: 20, steamId: pB, teamIndex: 1 },
      ],
    });

    const queryRanksFn = vi.fn(async () => new Map([[pA, 1], [pB, 2]]));
    const applyMatchRatingsFn = vi.fn(
      async (
        _tx: DbTransaction,
        p: ApplyScopesParams,
      ): Promise<DualScopeDuelRatingResult> => ({
        overall: {
          outcome: "team0_win",
          playerA: makeApplied(p.team0SteamId, 1600, 1610, 5),
          playerB: makeApplied(p.team1SteamId, 1600, 1590, 5),
        },
        map: null,
      }),
    );

    const replay = await recalculateRegionRatingsTx(tx, {
      gametype: "duel",
      seasonId: "all-time",
      region: "eu-west",
      targetMatchId: 20,
      captureTargetRanksBefore: true,
      captureTargetRanksAfter: true,
      applyMatchRatingsFn,
      queryRanksFn,
    });

    expect(queryRanksFn).toHaveBeenCalledTimes(2); // overall before + overall after only
    expect(replay.targetRanksBeforeMap.size).toBe(0);
    expect(replay.targetRanksAfterMap.size).toBe(0);
  });
});
