import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import {
  applyVetoAction,
  initializeVetoState,
  type MatchLog,
} from "@warfork-ranked/shared";
import {
  competitions,
  cupCeremonialDm,
  cupCeremonialDmResults,
  cupMatches,
  cupMatchVetoes,
  type Database,
} from "@warfork-ranked/db";
import {
  buildAllowlistedRconCommand,
  buildCompetitionDmStartSequence,
  executeServerRcon,
  type ServerControlResult,
} from "../src/admin/rconControl.js";
import { encryptRconPassword, parseRconEncKey } from "../src/admin/rconCrypto.js";
import {
  extractEligibleDuelForCup,
  isCupCandidateEligibleForMatch,
  matchIngestedMatchToCups,
  recomputeCupSeriesWins,
  type CupCandidateRow,
  type MatchRecordForCup,
} from "../src/competitions/cupMatchMatcher.js";
import {
  CUP_DM_START_GRACE_MS,
  evaluateCupDmCandidate,
  extractEligibleDmForCup,
  matchIngestedDmToCups,
  rankDmParticipants,
  type CupDmCandidateRow,
} from "../src/competitions/cupDmMatcher.js";
import {
  computeCupAssignmentVersion,
  processInternalVetoEvent,
  validateCompletedVetoEvent,
  type CupAssignmentSnapshot,
  type CupServerAssignment,
} from "../src/competitions/cupVetoSync.js";
import { generateApiToken, hashApiToken } from "../src/http/auth.js";
import {
  provisionCeremonialDmServer,
  provisionCupMatchServer,
  provisionPickupServer,
  resetBotServerLeasesForTests,
  type BotCandidateServer,
} from "../src/http/botInternal.js";
import {
  createInternalApiServer,
  startInternalApiServer,
  stopInternalApiServer,
} from "../src/http/server.js";
import { ingestMatch } from "../src/ingest/processor.js";
import type { Logger } from "../src/logger.js";
import type { UdpServerQueryResult } from "../src/udp/query.js";

const P1 = "76561198000000001";
const P2 = "76561198000000002";
const P3 = "76561198000000003";
const P4 = "76561198000000004";

function createTestLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function makeCandidateServer(
  overrides: Partial<BotCandidateServer> & { id: number; slug: string },
): BotCandidateServer {
  return {
    name: `Server ${overrides.id}`,
    host: `203.0.113.${overrides.id}`,
    udpPort: 44400,
    region: "eu-west",
    rconHost: `10.99.0.${overrides.id}`,
    rconPasswordEnc: "dummy-enc",
    ...overrides,
  };
}

function makeOnlineProbe(latencyMs = 12): UdpServerQueryResult {
  return {
    isOnline: true,
    latencyMs,
    status: {
      info: {},
      hostnameRaw: "Warfork Ranked",
      hostnameClean: "Warfork Ranked",
      mapName: "wfdm12",
      gametype: "duel",
      maxPlayers: 16,
      clients: 0,
      players: [],
    },
  };
}

// ============================================================================
// 1. Hardened RCON allowlist (competition_assign_refresh + sequential DM start)
// ============================================================================
describe("Phase 6B Hardened RCON allowlist", () => {
  it("builds competition_assign_refresh and sequential DM commands with zero semicolon chaining", () => {
    expect(
      buildAllowlistedRconCommand({
        command: "competition_assign_refresh",
        cupMatchId: 42,
      }),
    ).toEqual({
      wireCommand: "set wf_ranked_assign_req 42",
      permission: "servers:rcon_basic",
    });

    expect(() =>
      buildAllowlistedRconCommand({
        command: "competition_assign_refresh",
        cupMatchId: 0,
      }),
    ).toThrow();

    const seq = buildCompetitionDmStartSequence(
      {
        command: "competition_dm_start",
        mapSlug: "wfdm2",
        timeLimitMin: 12,
      },
      { registeredMapSlugs: new Set(["wfdm2", "wfdm5"]) },
    );

    expect(seq.map((s) => s.wireCommand)).toEqual([
      "set wf_ranked_dm_timelimit 12",
      "set wf_ranked_dm_return duel_ranked",
      "gametype dm_ranked",
      "map wfdm2",
    ]);
    for (const step of seq) {
      expect(step.wireCommand).not.toContain(";");
      expect(step.permission).toBe("servers:rcon_basic");
    }

    // Rejects unregistered map and out-of-range timeLimitMin
    expect(() =>
      buildCompetitionDmStartSequence(
        { command: "competition_dm_start", mapSlug: "evil_map", timeLimitMin: 10 },
        { registeredMapSlugs: new Set(["wfdm2"]) },
      ),
    ).toThrow();
    expect(() =>
      buildAllowlistedRconCommand({
        command: "competition_dm_timelimit",
        timeLimitMin: 99,
      }),
    ).toThrow();
  });

  it("executeServerRcon sends 4 separate UDP packets for competition_dm_start", async () => {
    const keyHex = randomBytes(32).toString("hex");
    const enc = encryptRconPassword("dm-secret", parseRconEncKey(keyHex));
    const sentCommands: string[] = [];

    const res = await executeServerRcon(
      {
        slug: "eu-duel-1",
        host: "172.237.100.92",
        rconHost: "10.99.0.1",
        udpPort: 44400,
        rconPasswordEnc: enc,
      },
      {
        command: "competition_dm_start",
        mapSlug: "wfdm2",
        timeLimitMin: 10,
      },
      {
        rconEncKey: keyHex,
        registeredMapSlugs: new Set(["wfdm2"]),
        sendRconFn: async (_host, _port, _pass, cmd) => {
          sentCommands.push(cmd);
          return { ok: true, response: `ok:${cmd}`, latencyMs: 4 };
        },
      },
    );

    expect(res.ok).toBe(true);
    expect(sentCommands).toEqual([
      "set wf_ranked_dm_timelimit 10",
      "set wf_ranked_dm_return duel_ranked",
      "gametype dm_ranked",
      "map wfdm2",
    ]);
  });
});

// ============================================================================
// 2. Cup Match Auto-Pull: 1-Map Advantage, Bo7, & Completed-Veto pickedMaps
// ============================================================================
describe("Phase 6B Cup Match Auto-Pull (1-map advantage, Bo7, veto pickedMaps)", () => {
  it("enforces completed veto pickedMaps when allowAnyMapAutoPull is false", () => {
    const duelOnBannedMap = extractEligibleDuelForCup(
      {
        id: 10,
        gametype: "duel",
        region: "eu-west",
        mapName: "wfdm5",
        startedAt: new Date("2026-12-25T18:05:00Z"),
        endedAt: new Date("2026-12-25T18:15:00Z"),
        forfeit: false,
        winnerTeam: 0,
        isHidden: false,
        unrankedReason: null,
      },
      [
        { steamId: P1, teamIndex: 0, isBot: false, score: 10 },
        { steamId: P2, teamIndex: 1, isBot: false, score: 5 },
      ],
    )!;

    const candidate: CupCandidateRow = {
      cupMatchId: 50,
      competitionId: 7,
      matchKey: "W1-1",
      status: "ready",
      bestOf: 3,
      player1MapAdvantage: 0,
      player1SteamId: P1,
      player2SteamId: P2,
      readyAt: new Date("2026-12-25T18:00:00Z"),
      startedAt: null,
      competitionStatus: "in_progress",
      competitionGametype: "duel",
      competitionStartedAt: new Date("2026-12-25T17:50:00Z"),
      mappoolSlugs: ["wfdm2", "wfdm5", "wfdm12", "wfdm17", "36dm22"],
      allowAnyMapAutoPull: false,
      grandFinalMode: "bracket_reset",
      vetoStatus: "completed",
      vetoPickedMaps: ["wfdm2", "wfdm12", "36dm22"],
    };

    // wfdm5 is in mappoolSlugs but was banned in veto -> rejected
    expect(isCupCandidateEligibleForMatch(candidate, duelOnBannedMap)).toBe(false);

    // wfdm12 is in vetoPickedMaps -> accepted
    expect(
      isCupCandidateEligibleForMatch(candidate, {
        ...duelOnBannedMap,
        mapName: "wfdm12",
      }),
    ).toBe(true);

    // allowAnyMapAutoPull overrides vetoPickedMaps
    expect(
      isCupCandidateEligibleForMatch(
        { ...candidate, allowAnyMapAutoPull: true },
        duelOnBannedMap,
      ),
    ).toBe(true);
  });

  it("recomputes wins accurately for Bo7 and 1-map advantage", () => {
    const bo7 = recomputeCupSeriesWins(
      [
        { winnerSteamId: P1 },
        { winnerSteamId: P2 },
        { winnerSteamId: P1 },
        { winnerSteamId: P2 },
        { winnerSteamId: P1 },
      ],
      P1,
      P2,
      0,
    );
    expect(bo7.player1Wins).toBe(3);
    expect(bo7.player2Wins).toBe(2);
    expect(bo7.winsNeeded(7)).toBe(4);

    const ubAdv = recomputeCupSeriesWins(
      [{ winnerSteamId: P1 }, { winnerSteamId: P1 }],
      P1,
      P2,
      1,
    );
    expect(ubAdv.player1Wins).toBe(3);
    expect(ubAdv.player2Wins).toBe(0);
    expect(ubAdv.winsNeeded(5)).toBe(3);
  });

  it("completes upper_advantage Bo5 Grand Final on 2 UB wins (3-0) or 3 LB wins (1-3) without GF-2", async () => {
    const runGfScenario = async (params: {
      winnerTeam: 0 | 1;
      existingGames: Array<{ id: number; gameNumber: number; matchId: number; winnerSteamId: string }>;
    }) => {
      const matchRow: MatchRecordForCup = {
        id: 700,
        gametype: "duel",
        region: "eu-west",
        mapName: "wfdm2",
        startedAt: new Date("2026-12-25T18:10:00Z"),
        endedAt: new Date("2026-12-25T18:20:00Z"),
        forfeit: false,
        winnerTeam: params.winnerTeam,
        isHidden: false,
        unrankedReason: null,
      };
      const competitionUpdates: Array<Record<string, unknown>> = [];
      const cupMatchUpdates: Array<Record<string, unknown>> = [];
      const cupRows = [
        {
          id: 1,
          competitionId: 9,
          matchKey: "L1-1",
          bracketSection: "losers",
          roundNumber: 1,
          matchOrder: 1,
          stageLabel: "Losers Final",
          bestOf: 3,
          player1MapAdvantage: 0,
          status: "completed",
          player1SteamId: P2,
          player1Seed: 2,
          player1Wins: 2,
          player2SteamId: P3,
          player2Seed: 3,
          player2Wins: 1,
          winnerSteamId: P2,
          loserSteamId: P3,
          serverId: null,
          nextWinnerMatchId: 2,
          nextWinnerSlot: 2,
          nextLoserMatchId: null,
          nextLoserSlot: null,
          readyAt: new Date("2026-12-25T17:00:00Z"),
          startedAt: new Date("2026-12-25T17:05:00Z"),
          completedAt: new Date("2026-12-25T17:30:00Z"),
        },
        {
          id: 2,
          competitionId: 9,
          matchKey: "GF-1",
          bracketSection: "grand_final",
          roundNumber: 1,
          matchOrder: 1,
          stageLabel: "Grand Final",
          bestOf: 5,
          player1MapAdvantage: 1,
          status: "in_progress",
          player1SteamId: P1,
          player1Seed: 1,
          player1Wins: 1,
          player2SteamId: P2,
          player2Seed: 2,
          player2Wins: 0,
          winnerSteamId: null,
          loserSteamId: null,
          serverId: 4,
          nextWinnerMatchId: null,
          nextWinnerSlot: null,
          nextLoserMatchId: null,
          nextLoserSlot: null,
          readyAt: new Date("2026-12-25T18:00:00Z"),
          startedAt: new Date("2026-12-25T18:02:00Z"),
          completedAt: null,
        },
      ];

      let outerCall = 0;
      const db = {
        select: () => {
          outerCall += 1;
          if (outerCall === 1) {
            return { from: () => ({ where: () => ({ limit: async () => [matchRow] }) }) };
          }
          if (outerCall === 2) {
            return {
              from: () => ({
                where: async () => [
                  { steamId: P1, teamIndex: 0, isBot: false, score: params.winnerTeam === 0 ? 15 : 5 },
                  { steamId: P2, teamIndex: 1, isBot: false, score: params.winnerTeam === 1 ? 15 : 5 },
                ],
              }),
            };
          }
          if (outerCall === 3) {
            return { from: () => ({ where: () => ({ limit: async () => [] }) }) };
          }
          return {
            from: () => ({
              innerJoin: () => ({
                innerJoin: () => ({
                  leftJoin: () => ({
                    where: () => ({
                      orderBy: async () => [
                        {
                          cupMatchId: 2,
                          competitionId: 9,
                          matchKey: "GF-1",
                          status: "in_progress",
                          bestOf: 5,
                          player1MapAdvantage: 1,
                          player1SteamId: P1,
                          player2SteamId: P2,
                          readyAt: new Date("2026-12-25T18:00:00Z"),
                          startedAt: new Date("2026-12-25T18:02:00Z"),
                          competitionStatus: "in_progress",
                          competitionGametype: "duel",
                          competitionStartedAt: new Date("2026-12-25T17:00:00Z"),
                          mappoolSlugs: ["wfdm2", "wfdm5"],
                          allowAnyMapAutoPull: false,
                          grandFinalMode: "upper_advantage",
                          vetoStatus: null,
                          vetoPickedMaps: null,
                        },
                      ],
                    }),
                  }),
                }),
              }),
            }),
          };
        },
        transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
          let txCall = 0;
          const tx = {
            select: () => {
              txCall += 1;
              if (txCall === 1) {
                return {
                  from: () => ({
                    where: () => ({
                      for: async () => [
                        {
                          id: 9,
                          status: "in_progress",
                          gametype: "duel",
                          startedAt: new Date("2026-12-25T17:00:00Z"),
                          endsAt: null,
                          mappoolSlugs: ["wfdm2", "wfdm5"],
                        },
                      ],
                    }),
                  }),
                };
              }
              if (txCall === 2) {
                return {
                  from: () => ({
                    where: () => ({
                      limit: async () => [
                        {
                          allowAnyMapAutoPull: false,
                          grandFinalMode: "upper_advantage",
                        },
                      ],
                    }),
                  }),
                };
              }
              if (txCall === 3) {
                return {
                  from: () => ({
                    where: () => ({
                      orderBy: () => ({
                        for: async () => cupRows,
                      }),
                    }),
                  }),
                };
              }
              if (txCall === 4 || txCall === 5) {
                return { from: () => ({ where: () => ({ limit: async () => [] }) }) };
              }
              return {
                from: () => ({
                  where: () => ({
                    orderBy: async () => params.existingGames,
                  }),
                }),
              };
            },
            insert: () => ({
              values: () => ({
                onConflictDoNothing: () => ({
                  returning: async () => [{ id: 901 }],
                }),
              }),
            }),
            update: (table: unknown) => ({
              set: (vals: Record<string, unknown>) => ({
                where: async () => {
                  if (table === competitions) competitionUpdates.push(vals);
                  if (table === cupMatches) cupMatchUpdates.push(vals);
                  return [];
                },
              }),
            }),
            execute: async () => ({ rows: [] }),
          };
          return fn(tx);
        },
      } as unknown as Database;

      const res = await matchIngestedMatchToCups(db, 700, {
        logger: createTestLogger(),
      });
      return { res, competitionUpdates, cupMatchUpdates };
    };

    // Upper Bracket champ P1 wins 2nd played game -> 1 (adv) + 2 = 3 wins -> finishes immediately
    const ubWin = await runGfScenario({
      winnerTeam: 0,
      existingGames: [{ id: 1, gameNumber: 1, matchId: 699, winnerSteamId: P1 }],
    });
    expect(ubWin.res).toMatchObject({
      attached: true,
      player1Wins: 3,
      player2Wins: 0,
      matchCompleted: true,
      winnerSteamId: P1,
      activatedResetMatchKey: null,
      competitionCompleted: true,
    });
    expect(ubWin.competitionUpdates[0]).toMatchObject({
      status: "completed",
      winnerSteamId: P1,
      runnerUpSteamId: P2,
      thirdPlaceSteamId: P3,
    });

    // Lower Bracket champ P2 wins 3rd played game -> 1 (adv) vs 3 -> finishes immediately (no GF-2)
    const lbWin = await runGfScenario({
      winnerTeam: 1,
      existingGames: [
        { id: 1, gameNumber: 1, matchId: 698, winnerSteamId: P2 },
        { id: 2, gameNumber: 2, matchId: 699, winnerSteamId: P2 },
      ],
    });
    expect(lbWin.res).toMatchObject({
      attached: true,
      player1Wins: 1,
      player2Wins: 3,
      matchCompleted: true,
      winnerSteamId: P2,
      activatedResetMatchKey: null,
      competitionCompleted: true,
    });
    expect(lbWin.competitionUpdates[0]).toMatchObject({
      status: "completed",
      winnerSteamId: P2,
      runnerUpSteamId: P1,
      thirdPlaceSteamId: P3,
    });
  });
});

// ============================================================================
// 3. Unranked DM Ingestion & Ceremonial DM Auto-Pull (cupDmMatcher.ts)
// ============================================================================
describe("Phase 6B Ceremonial DM Ingestion & cupDmMatcher", () => {
  it("extracts eligible DM matches, ranks deterministically, and evaluates primary vs fallback candidates", () => {
    const dm = extractEligibleDmForCup(
      {
        id: 500,
        serverId: 3,
        gametype: "dm",
        mapName: "WFDM2",
        startedAt: new Date("2026-12-25T18:05:00Z"),
        endedAt: new Date("2026-12-25T18:15:00Z"),
        isHidden: false,
        unrankedReason: "unsupported_gametype",
      },
      [
        { steamId: P1, isBot: false, score: 20, frags: 21, deaths: 10, suicides: 1, damageGiven: 4000 },
        { steamId: P2, isBot: false, score: 20, frags: 20, deaths: 8, suicides: 0, damageGiven: 4500 },
        { steamId: P3, isBot: false, score: 20, frags: 20, deaths: 12, suicides: 0, damageGiven: 4500 },
        { steamId: null, isBot: true, score: 50, frags: 50, deaths: 0, suicides: 0, damageGiven: 9999 },
      ],
    );

    expect(dm).not.toBeNull();
    expect(dm!.participants).toHaveLength(3);

    // Ranked by score DESC -> damageGiven DESC -> deaths ASC -> steamId ASC
    const ranked = rankDmParticipants(dm!.participants);
    expect(ranked.map((r) => [r.placement, r.steamId])).toEqual([
      [1, P2], // score 20, dmg 4500, deaths 8
      [2, P3], // score 20, dmg 4500, deaths 12
      [3, P1], // score 20, dmg 4000
    ]);

    const candidate: CupDmCandidateRow = {
      competitionId: 12,
      competitionStatus: "ceremonial_dm",
      dmStatus: "provisioned",
      dmMapName: "wfdm2",
      serverId: 3,
      matchId: null,
      serverProvisionedAt: new Date("2026-12-25T18:04:00Z"),
      dmCreatedAt: new Date("2026-12-25T18:00:00Z"),
      allowAnyMapAutoPull: false,
    };

    // Primary match by serverId
    expect(
      evaluateCupDmCandidate(candidate, dm!, new Set([P1, P2, P4])),
    ).toMatchObject({ eligible: true, matchKind: "primary" });

    // Fallback match when serverId differs but map matches
    expect(
      evaluateCupDmCandidate(
        { ...candidate, serverId: 99 },
        dm!,
        new Set([P1, P2]),
      ),
    ).toMatchObject({ eligible: true, matchKind: "fallback" });

    // Rejected if < 2 checked-in registrants
    expect(
      evaluateCupDmCandidate(candidate, dm!, new Set([P1])),
    ).toEqual({ eligible: false });

    // Rejected if started before grace window
    expect(
      evaluateCupDmCandidate(
        candidate,
        {
          ...dm!,
          startedAt: new Date(
            candidate.dmCreatedAt.getTime() - CUP_DM_START_GRACE_MS - 1000,
          ),
        },
        new Set([P1, P2]),
      ),
    ).toEqual({ eligible: false });
  });

  it("matchIngestedDmToCups upserts results, clears server_id, and emits ceremonial_dm_completed", async () => {
    const upsertedResults: Array<Record<string, unknown>> = [];
    const dmUpdates: Array<Record<string, unknown>> = [];
    const notifyPayloads: string[] = [];

    let outerCall = 0;
    const db = {
      select: () => {
        outerCall += 1;
        if (outerCall === 1) {
          return {
            from: () => ({
              where: () => ({
                limit: async () => [
                  {
                    id: 500,
                    serverId: 3,
                    gametype: "dm",
                    mapName: "wfdm2",
                    startedAt: new Date("2026-12-25T18:05:00Z"),
                    endedAt: new Date("2026-12-25T18:15:00Z"),
                    isHidden: false,
                    unrankedReason: "unsupported_gametype",
                  },
                ],
              }),
            }),
          };
        }
        if (outerCall === 2) {
          return {
            from: () => ({
              where: async () => [
                { steamId: P1, isBot: false, score: 15, frags: 16, deaths: 5, suicides: 1, damageGiven: 3000 },
                { steamId: P2, isBot: false, score: 25, frags: 25, deaths: 4, suicides: 0, damageGiven: 5000 },
                { steamId: P4, isBot: false, score: 99, frags: 99, deaths: 0, suicides: 0, damageGiven: 9000 }, // not checked in
              ],
            }),
          };
        }
        if (outerCall === 3) {
          return { from: () => ({ where: () => ({ limit: async () => [] }) }) };
        }
        if (outerCall === 4) {
          return {
            from: () => ({
              innerJoin: () => ({
                innerJoin: () => ({
                  where: () => ({
                    orderBy: async () => [
                      {
                        competitionId: 12,
                        competitionStatus: "ceremonial_dm",
                        dmStatus: "provisioned",
                        dmMapName: "wfdm2",
                        serverId: 3,
                        matchId: null,
                        serverProvisionedAt: new Date("2026-12-25T18:04:00Z"),
                        dmCreatedAt: new Date("2026-12-25T18:00:00Z"),
                        allowAnyMapAutoPull: false,
                      },
                    ],
                  }),
                }),
              }),
            }),
          };
        }
        return {
          from: () => ({
            where: async () => [
              { competitionId: 12, steamId: P1 },
              { competitionId: 12, steamId: P2 },
            ],
          }),
        };
      },
      transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
        let txCall = 0;
        const tx = {
          select: () => {
            txCall += 1;
            if (txCall === 1) {
              return {
                from: () => ({
                  where: () => ({
                    for: async () => [{ id: 12, status: "ceremonial_dm" }],
                  }),
                }),
              };
            }
            if (txCall === 2) {
              return {
                from: () => ({
                  where: () => ({
                    for: async () => [
                      {
                        competitionId: 12,
                        status: "provisioned",
                        mapName: "wfdm2",
                        serverId: 3,
                        matchId: null,
                        serverProvisionedAt: new Date("2026-12-25T18:04:00Z"),
                        createdAt: new Date("2026-12-25T18:00:00Z"),
                      },
                    ],
                  }),
                }),
              };
            }
            if (txCall === 3) {
              return {
                from: () => ({
                  where: () => ({
                    limit: async () => [{ allowAnyMapAutoPull: false }],
                  }),
                }),
              };
            }
            if (txCall === 4) {
              return {
                from: () => ({
                  where: async () => [{ steamId: P1 }, { steamId: P2 }],
                }),
              };
            }
            return { from: () => ({ where: () => ({ limit: async () => [] }) }) };
          },
          delete: () => ({
            where: async () => [],
          }),
          insert: (table: unknown) => ({
            values: (
              vals: Record<string, unknown> | Record<string, unknown>[],
            ) => {
              const items = Array.isArray(vals) ? vals : [vals];
              if (table === cupCeremonialDmResults) {
                upsertedResults.push(...items);
              }
              const res = Promise.resolve([]) as unknown as Promise<unknown[]> & {
                onConflictDoUpdate: () => Promise<unknown[]>;
              };
              res.onConflictDoUpdate = async () => [];
              return res;
            },
          }),
          update: (table: unknown) => ({
            set: (vals: Record<string, unknown>) => ({
              where: async () => {
                if (table === cupCeremonialDm) {
                  dmUpdates.push(vals);
                }
                return [];
              },
            }),
          }),
          execute: async (query: { queryChunks?: unknown[] }) => {
            const chunks = query.queryChunks ?? [];
            const payload = chunks.find(
              (c): c is string => typeof c === "string" && c.startsWith("{"),
            );
            if (payload) notifyPayloads.push(payload);
            return { rows: [] };
          },
        };
        return fn(tx);
      },
    } as unknown as Database;

    const res = await matchIngestedDmToCups(db, 500, {
      logger: createTestLogger(),
    });
    expect(res).toMatchObject({
      attached: true,
      competitionId: 12,
      matchId: 500,
      matchKind: "primary",
      resultsCount: 2,
    });
    // Non-checked-in player P4 excluded; P2 placed #1, P1 placed #2
    expect(upsertedResults).toHaveLength(2);
    expect(upsertedResults[0]).toMatchObject({
      competitionId: 12,
      steamId: P2,
      placement: 1,
      score: 25,
      source: "auto_pulled",
    });
    expect(upsertedResults[1]).toMatchObject({
      competitionId: 12,
      steamId: P1,
      placement: 2,
      score: 15,
      source: "auto_pulled",
    });
    expect(dmUpdates[0]).toMatchObject({
      status: "completed",
      matchId: 500,
      serverId: null,
    });
    expect(notifyPayloads.map((p) => JSON.parse(p))).toEqual([
      {
        competitionType: "cup",
        eventType: "ceremonial_dm_completed",
        competitionId: 12,
      },
    ]);
  });

  it("ingestMatch ingests dm strictly unranked and calls matchCupDmFn (not matchCupFn)", async () => {
    let selectCall = 0;
    const fakeTx = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              selectCall += 1;
              if (selectCall === 1) return [{ id: 3, region: "eu-west" }];
              return [];
            },
          }),
        }),
      }),
      insert: () => ({
        values: () => ({
          onConflictDoUpdate: async () => [],
          onConflictDoNothing: () => ({
            returning: async () => [{ id: 555 }],
          }),
          returning: async () => [{ id: 555 }],
        }),
      }),
      execute: async () => ({ rows: [] }),
    };

    const fakeDb = {
      transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
        fn(fakeTx),
    } as unknown as Database;

    const dmLog: MatchLog = {
      schemaVersion: 1,
      matchUuid: "dm_test_1",
      serverSlug: "eu-duel-1",
      gametype: "dm",
      gametypeVariant: "dm_ranked",
      map: "wfdm2",
      startedAt: "2026-12-25T18:05:00Z",
      endedAt: "2026-12-25T18:15:00Z",
      durationSeconds: 600,
      timeLimitSeconds: 600,
      overtimeSeconds: 0,
      forfeit: false,
      forfeitWinnerTeam: null,
      demoFilename: null,
      clips: [],
      teams: [
        {
          teamIndex: 0,
          score: 25,
          players: [
            {
              steamId: P1,
              clientNum: 0,
              rawName: "P1",
              isBot: false,
              score: 25,
              frags: 25,
              deaths: 10,
              suicides: 0,
              damageGiven: 4000,
              damageTaken: 2000,
              healthTaken: 0,
              armorTaken: 0,
              items: { megaHealth: 0, redArmor: 0, yellowArmor: 0, greenArmor: 0, armorShards: 0 },
              weapons: {},
            },
            {
              steamId: P2,
              clientNum: 1,
              rawName: "P2",
              isBot: false,
              score: 18,
              frags: 18,
              deaths: 14,
              suicides: 0,
              damageGiven: 3200,
              damageTaken: 2500,
              healthTaken: 0,
              armorTaken: 0,
              items: { megaHealth: 0, redArmor: 0, yellowArmor: 0, greenArmor: 0, armorShards: 0 },
              weapons: {},
            },
          ],
        },
      ],
    };

    const matchCupFn = vi.fn();
    const matchCupDmFn = vi.fn(async () => ({
      attached: false as const,
      reason: "no_matching_cup_dm" as const,
    }));
    const logger = createTestLogger();

    const res = await ingestMatch(fakeDb, dmLog, {
      logger,
      matchCupFn,
      matchCupDmFn,
    });

    expect(res.status).toBe("ingested");
    if (res.status === "ingested") {
      expect(res.isRanked).toBe(false);
      expect(res.unrankedReason).toBe("unsupported_gametype");
      expect(res.ratingResult).toBeNull();
      expect(res.achievements).toEqual([]);
    }
    expect(matchCupFn).not.toHaveBeenCalled();
    expect(matchCupDmFn).toHaveBeenCalledWith(fakeDb, 555, { logger });
  });
});

// ============================================================================
// 4. Veto Sync (cupVetoSync.ts) + HTTP endpoints (/cup-assignment & /veto-events)
// ============================================================================
describe("Phase 6B Cup Veto Sync & Internal HTTP Endpoints", () => {
  const sidecarToken = generateApiToken();
  const sidecarTokenHash = hashApiToken(sidecarToken);
  const botToken = "bot_internal_phase6b_token_0123456789abcdef";

  let currentAssignment: CupServerAssignment | null = null;
  let server: Server;
  let baseUrl: string;
  const processedVetoEvents: Array<{ serverId: number; event: unknown }> = [];

  beforeAll(async () => {
    server = createInternalApiServer({
      botInternalApiToken: botToken,
      getRemoteAddressFn: () => "::ffff:172.18.0.5",
      findServerByTokenHashFn: async (hash) => {
        if (hash === sidecarTokenHash) {
          return {
            id: 10,
            slug: "eu-duel-1",
            name: "EU Duel 1",
            region: "eu-west",
            isActive: true,
            apiTokenHash: sidecarTokenHash,
          };
        }
        return null;
      },
      getCupAssignmentFn: async () => ({
        version: computeCupAssignmentVersion(currentAssignment),
        assignment: currentAssignment,
      }),
      processVetoEventFn: async (serverId, event) => {
        processedVetoEvents.push({ serverId, event });
        return {
          status: 200,
          body: {
            status: "recorded",
            eventType: event.eventType,
            cupMatchId: event.cupMatchId,
          },
        };
      },
    });
    const port = await startInternalApiServer(server, "127.0.0.1", 0);
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await stopInternalApiServer(server);
  });

  beforeEach(() => {
    currentAssignment = null;
    processedVetoEvents.length = 0;
  });

  it("GET /api/internal/cup-assignment enforces Bearer auth and ETag / If-None-Match 304", async () => {
    const unauth = await fetch(`${baseUrl}/api/internal/cup-assignment`);
    expect(unauth.status).toBe(401);

    currentAssignment = {
      cupMatchId: 42,
      competitionId: 7,
      bestOf: 3,
      player1MapAdvantage: 0,
      vetoMode: "ban_first",
      vetoVenue: "either",
      vetoStatus: "pending",
      player1SteamId: P1,
      player2SteamId: P2,
      poolMaps: ["wfdm2", "wfdm5", "wfdm12", "wfdm17", "36dm22"],
      pickedMaps: [],
    };

    const first = await fetch(`${baseUrl}/api/internal/cup-assignment`, {
      headers: { Authorization: `Bearer ${sidecarToken}` },
    });
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();
    const body = (await first.json()) as CupAssignmentSnapshot;
    expect(body.assignment?.cupMatchId).toBe(42);

    // Matching If-None-Match -> 304 Not Modified
    const cached = await fetch(`${baseUrl}/api/internal/cup-assignment`, {
      headers: {
        Authorization: `Bearer ${sidecarToken}`,
        "If-None-Match": etag!,
      },
    });
    expect(cached.status).toBe(304);

    // Assignment changes -> 200 with new ETag
    currentAssignment = { ...currentAssignment, vetoStatus: "completed", pickedMaps: ["wfdm2", "wfdm12", "36dm22"] };
    const updated = await fetch(`${baseUrl}/api/internal/cup-assignment`, {
      headers: {
        Authorization: `Bearer ${sidecarToken}`,
        "If-None-Match": etag!,
      },
    });
    expect(updated.status).toBe(200);
    expect(updated.headers.get("etag")).not.toBe(etag);
  });

  it("POST /api/internal/competitions/veto-events validates payloads and routes to processor", async () => {
    const badRes = await fetch(`${baseUrl}/api/internal/competitions/veto-events`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${sidecarToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ eventType: "veto_started", cupMatchId: -1 }),
    });
    expect(badRes.status).toBe(400);

    const okRes = await fetch(`${baseUrl}/api/internal/competitions/veto-events`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${sidecarToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        eventType: "veto_started",
        cupMatchId: 42,
        coinTossWinnerSteamId: P1,
        firstActorSteamId: P1,
        secondActorSteamId: P2,
      }),
    });
    expect(okRes.status).toBe(200);
    expect(processedVetoEvents).toHaveLength(1);
    expect(processedVetoEvents[0]?.serverId).toBe(10);
  });

  it("processInternalVetoEvent enforces Discord race lockout (409), deterministic step validation (422), and emits pg_notify", async () => {
    const poolMaps = ["wfdm2", "wfdm5", "wfdm12", "wfdm17", "36dm22"];
    // Build a valid Bo3 ban_first completed veto via @warfork-ranked/shared
    let state = initializeVetoState({
      mode: "ban_first",
      poolMaps,
      maxMaps: 3,
      player1SteamId: P1,
      player2SteamId: P2,
      coinTossWinnerSteamId: P1,
    });
    state = applyVetoAction(state, { actorSteamId: P1, mapSlug: "wfdm5" }); // ban A
    state = applyVetoAction(state, { actorSteamId: P2, mapSlug: "wfdm17" }); // ban B
    state = applyVetoAction(state, { actorSteamId: P1, mapSlug: "wfdm2" }); // pick A
    state = applyVetoAction(state, { actorSteamId: P2, mapSlug: "wfdm12" }); // pick B -> decider 36dm22

    const makeVetoDb = (opts: {
      matchServerId?: number;
      vetoVenue?: string;
      existingVeto?: {
        cupMatchId: number;
        venue: string | null;
        status: string;
        poolMaps: string[];
        pickedMaps: string[];
        startedAt: Date | null;
      } | null;
    }) => {
      const upserts: Array<Record<string, unknown>> = [];
      const notifies: string[] = [];
      const db = {
        transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
          let call = 0;
          const tx = {
            select: () => {
              call += 1;
              if (call === 1) {
                return {
                  from: () => ({
                    where: () => ({
                      for: async () => [
                        {
                          id: 42,
                          competitionId: 7,
                          status: "ready",
                          bestOf: 3,
                          player1MapAdvantage: 0,
                          player1SteamId: P1,
                          player2SteamId: P2,
                          serverId: opts.matchServerId ?? 10,
                        },
                      ],
                    }),
                  }),
                };
              }
              if (call === 2) {
                return {
                  from: () => ({
                    where: () => ({
                      limit: async () => [
                        { id: 7, status: "in_progress", mappoolSlugs: poolMaps },
                      ],
                    }),
                  }),
                };
              }
              if (call === 3) {
                return {
                  from: () => ({
                    where: () => ({
                      limit: async () => [
                        {
                          vetoMode: "ban_first",
                          vetoVenue: opts.vetoVenue ?? "either",
                        },
                      ],
                    }),
                  }),
                };
              }
              return {
                from: () => ({
                  where: () => ({
                    for: async () => (opts.existingVeto ? [opts.existingVeto] : []),
                  }),
                }),
              };
            },
            insert: (table: unknown) => ({
              values: (vals: Record<string, unknown>) => ({
                onConflictDoUpdate: async () => {
                  if (table === cupMatchVetoes) upserts.push(vals);
                  return [];
                },
              }),
            }),
            execute: async (query: { queryChunks?: unknown[] }) => {
              const payload = (query.queryChunks ?? []).find(
                (c): c is string => typeof c === "string" && c.startsWith("{"),
              );
              if (payload) notifies.push(payload);
              return { rows: [] };
            },
          };
          return fn(tx);
        },
      } as unknown as Database;
      return { db, upserts, notifies };
    };

    // 1. Race lockout: Discord veto already in_progress -> 409 Conflict
    const raceMock = makeVetoDb({
      existingVeto: {
        cupMatchId: 42,
        venue: "discord",
        status: "in_progress",
        poolMaps,
        pickedMaps: [],
        startedAt: new Date(),
      },
    });
    const raceRes = await processInternalVetoEvent(
      raceMock.db,
      10,
      {
        eventType: "veto_started",
        cupMatchId: 42,
        coinTossWinnerSteamId: P1,
        firstActorSteamId: P1,
        secondActorSteamId: P2,
      },
      { logger: createTestLogger() },
    );
    expect(raceRes.status).toBe(409);

    // 2. Wrong server -> 403 Forbidden
    const wrongSrvMock = makeVetoDb({ matchServerId: 99 });
    const wrongSrvRes = await processInternalVetoEvent(
      wrongSrvMock.db,
      10,
      {
        eventType: "veto_started",
        cupMatchId: 42,
        coinTossWinnerSteamId: P1,
        firstActorSteamId: P1,
        secondActorSteamId: P2,
      },
      { logger: createTestLogger() },
    );
    expect(wrongSrvRes.status).toBe(403);

    // 3. discord_only -> 409 Conflict
    const discordOnlyMock = makeVetoDb({ vetoVenue: "discord_only" });
    const discordOnlyRes = await processInternalVetoEvent(
      discordOnlyMock.db,
      10,
      {
        eventType: "veto_started",
        cupMatchId: 42,
        coinTossWinnerSteamId: P1,
        firstActorSteamId: P1,
        secondActorSteamId: P2,
      },
      { logger: createTestLogger() },
    );
    expect(discordOnlyRes.status).toBe(409);

    // 4. Tampered pickedMaps on veto_completed -> 422 Unprocessable
    const tamperedValidation = validateCompletedVetoEvent({
      mode: "ban_first",
      poolMaps,
      maxMaps: 3,
      player1SteamId: P1,
      player2SteamId: P2,
      event: {
        eventType: "veto_completed",
        cupMatchId: 42,
        coinTossWinnerSteamId: P1,
        firstActorSteamId: P1,
        secondActorSteamId: P2,
        steps: state.steps,
        pickedMaps: ["wfdm5", "wfdm12", "36dm22"], // wfdm5 was banned!
        bannedMaps: state.bannedMaps,
      },
    });
    expect(tamperedValidation.ok).toBe(false);

    // 5. Valid veto_completed -> 200, upserts cup_match_vetoes, emits veto_completed notify
    const okMock = makeVetoDb({ existingVeto: null });
    const okRes = await processInternalVetoEvent(
      okMock.db,
      10,
      {
        eventType: "veto_completed",
        cupMatchId: 42,
        coinTossWinnerSteamId: P1,
        firstActorSteamId: P1,
        secondActorSteamId: P2,
        steps: state.steps,
        pickedMaps: state.pickedMaps,
        bannedMaps: state.bannedMaps,
      },
      { logger: createTestLogger() },
    );
    expect(okRes).toEqual({
      status: 200,
      body: {
        status: "recorded",
        eventType: "veto_completed",
        cupMatchId: 42,
        pickedMaps: ["wfdm2", "wfdm12", "36dm22"],
      },
    });
    expect(okMock.upserts[0]).toMatchObject({
      cupMatchId: 42,
      venue: "ingame",
      status: "completed",
      pickedMaps: ["wfdm2", "wfdm12", "36dm22"],
      bannedMaps: ["wfdm5", "wfdm17"],
    });
    expect(okMock.notifies.map((p) => JSON.parse(p))).toEqual([
      {
        competitionType: "cup",
        eventType: "veto_completed",
        competitionId: 7,
        cupMatchId: 42,
      },
    ]);
  });
});

// ============================================================================
// 5. Provisioning: initialMapSlug, provision-dm & Shared Lease Locks
// ============================================================================
describe("Phase 6B Provisioning (initialMapSlug, provisionCeremonialDmServer, shared locks)", () => {
  const botToken = "bot_internal_dm_provision_token_0123456789";

  beforeEach(() => {
    resetBotServerLeasesForTests();
  });

  it("provisionCupMatchServer honors initialMapSlug and executes competition_assign_refresh", async () => {
    const srv1 = makeCandidateServer({ id: 1, slug: "eu-duel-1" });
    const rconCalls: unknown[] = [];

    const res = await provisionCupMatchServer(
      {
        competitionId: 7,
        cupMatchId: 88,
        poolSlug: "spring-cup",
        regions: ["eu-west"],
        mappoolSlugs: ["wfdm2", "wfdm5", "wfdm12"],
        initialMapSlug: "wfdm12",
        playerNames: ["Alice", "Bob"],
        reservedServerIds: [],
      },
      {
        loadActiveDuelMapSlugsFn: async () => new Set(["wfdm2", "wfdm5", "wfdm12"]),
        loadRegionalServersFn: async () => [srv1],
        queryServerStatusFn: async () => makeOnlineProbe(10),
        randomFn: () => 0, // would pick wfdm2 if initialMapSlug were ignored
        executeServerRconFn: async (_srv, input): Promise<ServerControlResult> => {
          rconCalls.push(input);
          return {
            ok: true,
            targetHost: "10.99.0.1",
            udpPort: 44400,
            wireCommand: "ok",
            response: "ok",
            latencyMs: 3,
          };
        },
      },
    );

    expect(res.status).toBe(200);
    if (res.status === 200) {
      expect(res.body.ok).toBe(true);
      expect(res.body.mapSlug).toBe("wfdm12");
    }
    expect(rconCalls).toEqual([
      { command: "competition_mappool", poolSlug: "spring-cup" },
      { command: "map", mapSlug: "wfdm12" },
      { command: "competition_assign_refresh", cupMatchId: 88 },
      { command: "say", message: expect.stringContaining("wfdm12") },
    ]);
  });

  it("POST /api/bot-internal/competitions/provision-dm executes sequential DM RCON commands and shares server leases", async () => {
    const srv1 = makeCandidateServer({ id: 1, slug: "eu-duel-1", region: "eu-west" });
    const srv2 = makeCandidateServer({ id: 2, slug: "eu-duel-2", region: "eu-west" });
    const rconCalls: Array<{ serverSlug: string; command: unknown }> = [];

    const commonDeps = {
      loadActiveDuelMapSlugsFn: async () => new Set(["wfdm2", "wfdm12"]),
      loadActiveDmMapSlugsFn: async () => new Set(["wfdm2", "wfdm12"]),
      loadRegionalServersFn: async () => [srv1, srv2],
      queryServerStatusFn: async () => makeOnlineProbe(10),
      executeServerRconFn: async (
        srv: Pick<BotCandidateServer, "slug" | "host" | "udpPort" | "rconHost" | "rconPasswordEnc">,
        input: unknown,
      ): Promise<ServerControlResult> => {
        rconCalls.push({ serverSlug: srv.slug, command: input });
        return {
          ok: true,
          targetHost: srv.rconHost ?? srv.host,
          udpPort: srv.udpPort,
          wireCommand: "ok",
          response: "ok",
          latencyMs: 4,
        };
      },
    };

    const httpServer = createInternalApiServer({
      botInternalApiToken: botToken,
      getRemoteAddressFn: () => "::ffff:172.18.0.5",
      botInternalDeps: commonDeps,
    });
    const port = await startInternalApiServer(httpServer, "127.0.0.1", 0);
    const dmUrl = `http://127.0.0.1:${port}/api/bot-internal/competitions/provision-dm`;

    try {
      const dmRes = await fetch(dmUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          competitionId: 15,
          regions: ["eu-west"],
          mapSlug: "wfdm2",
          timeLimitMin: 10,
          competitionTitle: "Winter Duel Cup",
        }),
      });
      expect(dmRes.status).toBe(200);
      const dmBody = (await dmRes.json()) as {
        ok: boolean;
        server: { id: number; slug: string } | null;
        mapSwitched: boolean;
        mapSlug: string | null;
      };
      expect(dmBody.ok).toBe(true);
      expect(dmBody.server?.id).toBe(1);
      expect(dmBody.mapSwitched).toBe(true);
      expect(dmBody.mapSlug).toBe("wfdm2");

      // Verify exact 4 sequential DM RCON packets + say (zero semicolon chaining)
      expect(rconCalls.filter((c) => c.serverSlug === "eu-duel-1")).toEqual([
        {
          serverSlug: "eu-duel-1",
          command: { command: "competition_dm_timelimit", timeLimitMin: 10 },
        },
        {
          serverSlug: "eu-duel-1",
          command: { command: "competition_dm_return", gametype: "duel_ranked" },
        },
        {
          serverSlug: "eu-duel-1",
          command: { command: "competition_dm_gametype", gametype: "dm_ranked" },
        },
        {
          serverSlug: "eu-duel-1",
          command: { command: "map", mapSlug: "wfdm2" },
        },
        {
          serverSlug: "eu-duel-1",
          command: {
            command: "say",
            message: expect.stringContaining("Ceremonial DM"),
          },
        },
      ]);

      // Subsequent pickup provision must skip leased server #1 and select server #2
      const pickupRes = await provisionPickupServer(
        {
          pickupId: 15,
          region: "eu-west",
          mapSlug: "wfdm12",
          playerNames: ["Alpha", "Beta"],
          reservedServerIds: [],
        },
        commonDeps,
      );
      expect(pickupRes.status).toBe(200);
      if (pickupRes.status === 200) {
        expect(pickupRes.body.ok).toBe(true);
        expect(pickupRes.body.server?.id).toBe(2);
      }

      // Invalid DM map returns 400
      const badDmRes = await provisionCeremonialDmServer(
        {
          competitionId: 16,
          regions: ["eu-west"],
          mapSlug: "nonexistent_map",
          timeLimitMin: 10,
          competitionTitle: "Test Cup",
          reservedServerIds: [],
        },
        commonDeps,
      );
      expect(badDmRes.status).toBe(400);
    } finally {
      await stopInternalApiServer(httpServer);
    }
  });

  it("POST /api/internal/server-maps validates and persists installed maps for authenticated server", async () => {
    const saved: Array<{ serverId: number; maps: readonly string[] }> = [];
    const serverToken = "wfr_server_maps_token_1234567890abcdef";
    const expectedHash = hashApiToken(serverToken);
    const httpServer = createInternalApiServer({
      findServerByTokenHashFn: async (hash) =>
        hash === expectedHash
          ? {
              id: 7,
              slug: "eu-lon-duel-1",
              name: "EU London Duel #1",
              region: "eu-west",
              apiTokenHash: expectedHash,
              isActive: true,
            }
          : null,
      updateServerInstalledMapsFn: async (serverId, installedMaps) => {
        saved.push({ serverId, maps: installedMaps });
      },
    });
    const port = await startInternalApiServer(httpServer, "127.0.0.1", 0);
    const url = `http://127.0.0.1:${port}/api/internal/server-maps`;

    try {
      const okRes = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${serverToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ maps: ["WFDM17", "wfdm2", "wfdm17", "big_ffa"] }),
      });
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({
        ok: true,
        serverSlug: "eu-lon-duel-1",
        mapCount: 3,
      });
      expect(saved).toEqual([
        { serverId: 7, maps: ["big_ffa", "wfdm17", "wfdm2"] },
      ]);

      const badRes = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${serverToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ maps: ["../bad"] }),
      });
      expect(badRes.status).toBe(400);
    } finally {
      await stopInternalApiServer(httpServer);
    }
  });

  it("provisionCeremonialDmServer allows server-installed non-mappool maps and skips servers lacking the map", async () => {
    const srvWithoutBigMap: BotCandidateServer = {
      ...makeCandidateServer({ id: 21, slug: "eu-duel-a", region: "eu-west" }),
      installedMaps: ["wfdm2", "wfdm12"],
    };
    const srvWithBigMap: BotCandidateServer = {
      ...makeCandidateServer({ id: 22, slug: "eu-duel-b", region: "eu-west" }),
      installedMaps: ["wfdm2", "wfdm12", "big_ffa_map"],
    };
    const rconCalls: Array<{ serverSlug: string; command: unknown }> = [];

    const res = await provisionCeremonialDmServer(
      {
        competitionId: 99,
        regions: ["eu-west"],
        mapSlug: "big_ffa_map",
        timeLimitMin: 12,
        competitionTitle: "Big FFA Cup",
        reservedServerIds: [],
      },
      {
        loadActiveDmMapSlugsFn: async () => new Set(["wfdm2", "wfdm12"]),
        loadRegionalServersFn: async () => [srvWithoutBigMap, srvWithBigMap],
        queryServerStatusFn: async () => makeOnlineProbe(5),
        executeServerRconFn: async (srv, input): Promise<ServerControlResult> => {
          rconCalls.push({ serverSlug: srv.slug, command: input });
          return {
            ok: true,
            targetHost: srv.rconHost ?? srv.host,
            udpPort: srv.udpPort,
            wireCommand: "ok",
            response: "ok",
            latencyMs: 3,
          };
        },
      },
    );

    expect(res.status).toBe(200);
    if (res.status === 200) {
      expect(res.body.ok).toBe(true);
      expect(res.body.server?.slug).toBe("eu-duel-b");
      expect(res.body.mapSlug).toBe("big_ffa_map");
    }
    expect(rconCalls.every((c) => c.serverSlug === "eu-duel-b")).toBe(true);
  });

  it("provisionCeremonialDmServer allows stock wfdm maps even when servers have not synced installedMaps", async () => {
    const unsyncedServer: BotCandidateServer = {
      ...makeCandidateServer({ id: 31, slug: "eu-duel-unsynced", region: "eu-west" }),
      installedMaps: null,
    };
    const rconCalls: Array<{ serverSlug: string; command: unknown }> = [];

    const okRes = await provisionCeremonialDmServer(
      {
        competitionId: 101,
        regions: ["eu-west"],
        mapSlug: "wfdm17",
        timeLimitMin: 10,
        competitionTitle: "Stock DM Cup",
        reservedServerIds: [],
      },
      {
        loadActiveDmMapSlugsFn: async () => new Set(["wfdm2", "wfdm12"]),
        loadRegionalServersFn: async () => [unsyncedServer],
        queryServerStatusFn: async () => makeOnlineProbe(5),
        executeServerRconFn: async (srv, input): Promise<ServerControlResult> => {
          rconCalls.push({ serverSlug: srv.slug, command: input });
          return {
            ok: true,
            targetHost: srv.rconHost ?? srv.host,
            udpPort: srv.udpPort,
            wireCommand: "ok",
            response: "ok",
            latencyMs: 3,
          };
        },
      },
    );

    expect(okRes.status).toBe(200);
    if (okRes.status === 200) {
      expect(okRes.body.ok).toBe(true);
      expect(okRes.body.server?.slug).toBe("eu-duel-unsynced");
      expect(okRes.body.mapSlug).toBe("wfdm17");
    }
    expect(rconCalls.some((c) => JSON.stringify(c.command).includes("wfdm17"))).toBe(true);

    const badRes = await provisionCeremonialDmServer(
      {
        competitionId: 102,
        regions: ["eu-west"],
        mapSlug: "nonexistent_map",
        timeLimitMin: 10,
        competitionTitle: "Stock DM Cup",
        reservedServerIds: [],
      },
      {
        loadActiveDmMapSlugsFn: async () => new Set(["wfdm2", "wfdm12"]),
        loadRegionalServersFn: async () => [unsyncedServer],
        queryServerStatusFn: async () => makeOnlineProbe(5),
      },
    );
    expect(badRes.status).toBe(400);
  });
});
