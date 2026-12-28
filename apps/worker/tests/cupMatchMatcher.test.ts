import { describe, expect, it, vi } from "vitest";
import {
  COMPETITION_EVENT_NOTIFY_CHANNEL,
  type CupGrandFinalMode,
  type MatchLog,
} from "@warfork-ranked/shared";
import {
  competitions,
  cupMatches,
  cupMatchGames,
  type Database,
} from "@warfork-ranked/db";
import {
  CUP_MATCH_START_GRACE_MS,
  extractEligibleDuelForCup,
  isCupCandidateEligibleForMatch,
  matchIngestedMatchToCups,
  recomputeCupSeriesWins,
  reconcilePendingCupMatches,
  type CupCandidateRow,
  type MatchRecordForCup,
} from "../src/competitions/cupMatchMatcher.js";
import { ingestMatch } from "../src/ingest/processor.js";
import type { Logger } from "../src/logger.js";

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

function makeMatchRow(overrides: Partial<MatchRecordForCup> = {}): MatchRecordForCup {
  return {
    id: 100,
    gametype: "duel",
    region: "na-east",
    mapName: "wfdm2",
    startedAt: new Date("2026-12-25T18:05:00Z"),
    endedAt: new Date("2026-12-25T18:15:00Z"),
    forfeit: false,
    winnerTeam: 0,
    isHidden: false,
    unrankedReason: null,
    ...overrides,
  };
}

function makeCandidate(overrides: Partial<CupCandidateRow> = {}): CupCandidateRow {
  return {
    cupMatchId: 42,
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
    competitionStartedAt: new Date("2026-12-25T17:55:00Z"),
    mappoolSlugs: ["wfdm2", "wfdm5"],
    allowAnyMapAutoPull: false,
    grandFinalMode: "bracket_reset",
    vetoStatus: null,
    vetoPickedMaps: null,
    ...overrides,
  };
}

interface MockCupRow {
  id: number;
  competitionId: number;
  matchKey: string;
  bracketSection: string;
  roundNumber: number;
  matchOrder: number;
  stageLabel: string;
  bestOf: number;
  player1MapAdvantage?: number;
  status: string;
  player1SteamId: string | null;
  player1Seed: number | null;
  player1Wins: number;
  player2SteamId: string | null;
  player2Seed: number | null;
  player2Wins: number;
  winnerSteamId: string | null;
  loserSteamId: string | null;
  serverId: number | null;
  nextWinnerMatchId: number | null;
  nextWinnerSlot: number | null;
  nextLoserMatchId: number | null;
  nextLoserSlot: number | null;
  readyAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
}

interface MockMatcherDbState {
  matchRow: MatchRecordForCup | null;
  participants: Array<{
    steamId: string | null;
    teamIndex: number;
    isBot: boolean;
    score: number;
  }>;
  competition: {
    id: number;
    status: string;
    gametype: string;
    startedAt: Date | null;
    endsAt: Date | null;
    mappoolSlugs: string[];
    winnerSteamId?: string | null;
    runnerUpSteamId?: string | null;
    thirdPlaceSteamId?: string | null;
  };
  settings: {
    allowAnyMapAutoPull: boolean;
    grandFinalMode: CupGrandFinalMode;
  };
  veto?: {
    status: string;
    pickedMaps: string[];
  } | null;
  cupMatchRows: MockCupRow[];
  existingGames: Array<{
    id: number;
    cupMatchId: number;
    gameNumber: number;
    matchId: number | null;
    winnerSteamId: string;
  }>;
  conflictOnInsert?: boolean;
}

function createMockMatcherDb(state: MockMatcherDbState) {
  const insertedGames: Array<Record<string, unknown>> = [];
  const cupMatchUpdates: Array<{ values: Record<string, unknown> }> = [];
  const competitionUpdates: Array<{ values: Record<string, unknown> }> = [];
  const notifyCalls: Array<{ channel: string; payload: string }> = [];
  const forUpdateCalls: number[] = [];

  const getOuterSelectResults = () => {
    let call = 0;
    return () => {
      call += 1;
      if (call === 1) {
        return {
          from: () => ({
            where: () => ({
              limit: async () => (state.matchRow ? [state.matchRow] : []),
            }),
          }),
        };
      }
      if (call === 2) {
        return {
          from: () => ({
            where: async () => state.participants,
          }),
        };
      }
      if (call === 3) {
        const already = state.existingGames.find(
          (g) => state.matchRow && g.matchId === state.matchRow.id,
        );
        return {
          from: () => ({
            where: () => ({
              limit: async () => (already ? [{ id: already.id }] : []),
            }),
          }),
        };
      }
      // Candidate query (innerJoin x2 + leftJoin cupMatchVetoes)
      const candidates: CupCandidateRow[] = state.cupMatchRows
        .filter((r) => r.status === "ready" || r.status === "in_progress")
        .map((r) => ({
          cupMatchId: r.id,
          competitionId: r.competitionId,
          matchKey: r.matchKey,
          status: r.status,
          bestOf: r.bestOf,
          player1MapAdvantage: r.player1MapAdvantage ?? 0,
          player1SteamId: r.player1SteamId,
          player2SteamId: r.player2SteamId,
          readyAt: r.readyAt,
          startedAt: r.startedAt,
          competitionStatus: state.competition.status,
          competitionGametype: state.competition.gametype,
          competitionStartedAt: state.competition.startedAt,
          mappoolSlugs: state.competition.mappoolSlugs,
          allowAnyMapAutoPull: state.settings.allowAnyMapAutoPull,
          grandFinalMode: state.settings.grandFinalMode,
          vetoStatus: state.veto?.status ?? null,
          vetoPickedMaps: state.veto?.pickedMaps ?? null,
        }));
      return {
        from: () => ({
          innerJoin: () => ({
            innerJoin: () => ({
              leftJoin: () => ({
                where: () => ({
                  orderBy: async () => candidates,
                }),
              }),
            }),
          }),
        }),
      };
    };
  };

  const makeTx = () => {
    let txSelectCall = 0;
    return {
      select: () => {
        txSelectCall += 1;
        const idx = txSelectCall;
        if (idx === 1) {
          // Lock competition FOR UPDATE
          return {
            from: () => ({
              where: () => ({
                for: async () => {
                  forUpdateCalls.push(1);
                  return [state.competition];
                },
              }),
            }),
          };
        }
        if (idx === 2) {
          // Load cup_settings
          return {
            from: () => ({
              where: () => ({
                limit: async () => [state.settings],
              }),
            }),
          };
        }
        if (idx === 3) {
          // Lock all cup_matches ORDER BY id ASC FOR UPDATE
          return {
            from: () => ({
              where: () => ({
                orderBy: () => ({
                  for: async () => {
                    forUpdateCalls.push(2);
                    return state.cupMatchRows.map((r) => ({
                      ...r,
                      player1MapAdvantage: r.player1MapAdvantage ?? 0,
                    }));
                  },
                }),
              }),
            }),
          };
        }
        if (idx === 4) {
          // Load cup_match_vetoes for current cupMatchId
          return {
            from: () => ({
              where: () => ({
                limit: async () => (state.veto ? [state.veto] : []),
              }),
            }),
          };
        }
        if (idx === 5) {
          // Recheck existing cup_match_games for match_id
          const already = state.existingGames.find(
            (g) => state.matchRow && g.matchId === state.matchRow.id,
          );
          return {
            from: () => ({
              where: () => ({
                limit: async () => (already ? [{ id: already.id }] : []),
              }),
            }),
          };
        }
        // Load existing games for cup_match_id
        return {
          from: () => ({
            where: () => ({
              orderBy: async () =>
                state.existingGames.map((g) => ({
                  gameNumber: g.gameNumber,
                  winnerSteamId: g.winnerSteamId,
                })),
            }),
          }),
        };
      },
      insert: (table: unknown) => ({
        values: (vals: Record<string, unknown>) => ({
          onConflictDoNothing: () => ({
            returning: async () => {
              if (state.conflictOnInsert) {
                return [];
              }
              if (table === cupMatchGames) {
                insertedGames.push(vals);
              }
              return [{ id: 900 + insertedGames.length }];
            },
          }),
        }),
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: async () => {
            if (table === cupMatches) {
              cupMatchUpdates.push({ values });
            } else if (table === competitions) {
              competitionUpdates.push({ values });
            }
            return [];
          },
        }),
      }),
      execute: async (query: { queryChunks?: unknown[] }) => {
        const chunks = query.queryChunks ?? [];
        const stringChunks = chunks.filter(
          (c): c is string => typeof c === "string",
        );
        const paramChunks = chunks.filter(
          (c): c is { value?: unknown } =>
            c !== null && typeof c === "object" && "value" in c,
        );
        const payloadObj =
          paramChunks.find(
            (p) => typeof p.value === "string" && p.value.startsWith("{"),
          )?.value ??
          stringChunks.find((s) => s.startsWith("{")) ??
          "";
        const channelVal =
          paramChunks.find(
            (p) => p.value === COMPETITION_EVENT_NOTIFY_CHANNEL,
          )?.value ??
          stringChunks.find((s) => s === COMPETITION_EVENT_NOTIFY_CHANNEL) ??
          "";
        if (channelVal || payloadObj) {
          notifyCalls.push({
            channel: String(channelVal),
            payload: String(payloadObj),
          });
        }
        return { rows: [] };
      },
    };
  };

  const outerSelect = getOuterSelectResults();
  const db = {
    select: outerSelect,
    transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
      fn(makeTx()),
  } as unknown as Database;

  return {
    db,
    insertedGames,
    cupMatchUpdates,
    competitionUpdates,
    notifyCalls,
    forUpdateCalls,
  };
}

describe("extractEligibleDuelForCup", () => {
  it("accepts decisive human duels across any region including forfeits", () => {
    const regular = extractEligibleDuelForCup(
      makeMatchRow({ region: "na-east" }),
      [
        { steamId: P1, teamIndex: 0, isBot: false, score: 15 },
        { steamId: P2, teamIndex: 1, isBot: false, score: 8 },
      ],
    );
    expect(regular).toMatchObject({
      matchId: 100,
      region: "na-east",
      mapName: "wfdm2",
      winnerSteamId: P1,
      forfeit: false,
    });

    const forfeit = extractEligibleDuelForCup(
      makeMatchRow({
        forfeit: true,
        winnerTeam: 1,
        unrankedReason: "too_short",
      }),
      [
        { steamId: P1, teamIndex: 0, isBot: false, score: 0 },
        { steamId: P2, teamIndex: 1, isBot: false, score: 0 },
      ],
    );
    expect(forfeit).toMatchObject({
      forfeit: true,
      winnerSteamId: P2,
    });
  });

  it("rejects bots, draws, hidden/voided matches, non-duel gametypes, and invalid teams", () => {
    // Bot participant
    expect(
      extractEligibleDuelForCup(makeMatchRow(), [
        { steamId: P1, teamIndex: 0, isBot: false, score: 10 },
        { steamId: null, teamIndex: 1, isBot: true, score: 2 },
      ]),
    ).toBeNull();

    // unrankedReason = bot_present
    expect(
      extractEligibleDuelForCup(
        makeMatchRow({ unrankedReason: "bot_present" }),
        [
          { steamId: P1, teamIndex: 0, isBot: false, score: 10 },
          { steamId: P2, teamIndex: 1, isBot: false, score: 2 },
        ],
      ),
    ).toBeNull();

    // Draw
    expect(
      extractEligibleDuelForCup(makeMatchRow({ winnerTeam: null }), [
        { steamId: P1, teamIndex: 0, isBot: false, score: 10 },
        { steamId: P2, teamIndex: 1, isBot: false, score: 10 },
      ]),
    ).toBeNull();

    // Hidden / admin_voided
    expect(
      extractEligibleDuelForCup(makeMatchRow({ isHidden: true }), [
        { steamId: P1, teamIndex: 0, isBot: false, score: 10 },
        { steamId: P2, teamIndex: 1, isBot: false, score: 2 },
      ]),
    ).toBeNull();
    expect(
      extractEligibleDuelForCup(
        makeMatchRow({ unrankedReason: "admin_voided" }),
        [
          { steamId: P1, teamIndex: 0, isBot: false, score: 10 },
          { steamId: P2, teamIndex: 1, isBot: false, score: 2 },
        ],
      ),
    ).toBeNull();

    // Non-duel
    expect(
      extractEligibleDuelForCup(makeMatchRow({ gametype: "tdm" }), [
        { steamId: P1, teamIndex: 0, isBot: false, score: 10 },
        { steamId: P2, teamIndex: 1, isBot: false, score: 2 },
      ]),
    ).toBeNull();

    // Same team / duplicate steamId
    expect(
      extractEligibleDuelForCup(makeMatchRow(), [
        { steamId: P1, teamIndex: 0, isBot: false, score: 10 },
        { steamId: P1, teamIndex: 1, isBot: false, score: 2 },
      ]),
    ).toBeNull();
    expect(
      extractEligibleDuelForCup(makeMatchRow(), [
        { steamId: P1, teamIndex: 0, isBot: false, score: 10 },
        { steamId: P2, teamIndex: 0, isBot: false, score: 2 },
      ]),
    ).toBeNull();
  });
});

describe("isCupCandidateEligibleForMatch", () => {
  it("matches cross-region order-independent pairs and enforces 2m grace + mappool filter", () => {
    const duel = extractEligibleDuelForCup(
      makeMatchRow({
        region: "na-east",
        mapName: "wfdm2",
        startedAt: new Date("2026-12-25T17:58:00Z"), // exactly readyAt - 2m
      }),
      [
        { steamId: P2, teamIndex: 0, isBot: false, score: 12 },
        { steamId: P1, teamIndex: 1, isBot: false, score: 9 },
      ],
    )!;

    // Swapped SteamID order + NA-East match against EU cup
    expect(isCupCandidateEligibleForMatch(makeCandidate(), duel)).toBe(true);

    // 1ms before grace window -> rejected
    const tooEarly = {
      ...duel,
      startedAt: new Date(
        new Date("2026-12-25T18:00:00Z").getTime() - CUP_MATCH_START_GRACE_MS - 1,
      ),
    };
    expect(isCupCandidateEligibleForMatch(makeCandidate(), tooEarly)).toBe(false);

    // Fallback to competition.startedAt when readyAt is null
    const noReadyAt = makeCandidate({
      readyAt: null,
      competitionStartedAt: new Date("2026-12-25T18:00:00Z"),
    });
    expect(isCupCandidateEligibleForMatch(noReadyAt, duel)).toBe(true);
    expect(isCupCandidateEligibleForMatch(noReadyAt, tooEarly)).toBe(false);

    // Map outside mappool rejected unless allowAnyMapAutoPull is true
    const offPool = { ...duel, mapName: "wfdm12" };
    expect(isCupCandidateEligibleForMatch(makeCandidate(), offPool)).toBe(false);
    expect(
      isCupCandidateEligibleForMatch(
        makeCandidate({ allowAnyMapAutoPull: true }),
        offPool,
      ),
    ).toBe(true);

    // Wrong player rejected
    const wrongPlayer = { ...duel, playerASteamId: P3 };
    expect(isCupCandidateEligibleForMatch(makeCandidate(), wrongPlayer)).toBe(false);
  });

  it("recomputes wins and winsNeeded accurately for Bo1/Bo3/Bo5", () => {
    const res = recomputeCupSeriesWins(
      [
        { winnerSteamId: P1 },
        { winnerSteamId: P2 },
        { winnerSteamId: P1 },
      ],
      P1,
      P2,
    );
    expect(res.player1Wins).toBe(2);
    expect(res.player2Wins).toBe(1);
    expect(res.winsNeeded(1)).toBe(1);
    expect(res.winsNeeded(3)).toBe(2);
    expect(res.winsNeeded(5)).toBe(3);
  });
});

describe("matchIngestedMatchToCups transactional progression", () => {
  it("transitions ready -> in_progress on Bo3 Game 1 and emits match_game_pulled", async () => {
    const mock = createMockMatcherDb({
      matchRow: makeMatchRow({
        id: 201,
        region: "na-east",
        mapName: "wfdm2",
        winnerTeam: 1,
      }),
      participants: [
        { steamId: P2, teamIndex: 0, isBot: false, score: 4 },
        { steamId: P1, teamIndex: 1, isBot: false, score: 11 },
      ],
      competition: {
        id: 7,
        status: "in_progress",
        gametype: "duel",
        startedAt: new Date("2026-12-25T17:55:00Z"),
        endsAt: null,
        mappoolSlugs: ["wfdm2", "wfdm5"],
      },
      settings: { allowAnyMapAutoPull: false, grandFinalMode: "bracket_reset" },
      cupMatchRows: [
        {
          id: 42,
          competitionId: 7,
          matchKey: "W1-1",
          bracketSection: "winners",
          roundNumber: 1,
          matchOrder: 1,
          stageLabel: "Semi-Final",
          bestOf: 3,
          status: "ready",
          player1SteamId: P1,
          player1Seed: 1,
          player1Wins: 0,
          player2SteamId: P2,
          player2Seed: 4,
          player2Wins: 0,
          winnerSteamId: null,
          loserSteamId: null,
          serverId: 9,
          nextWinnerMatchId: 44,
          nextWinnerSlot: 1,
          nextLoserMatchId: null,
          nextLoserSlot: null,
          readyAt: new Date("2026-12-25T18:00:00Z"),
          startedAt: null,
          completedAt: null,
        },
        {
          id: 44,
          competitionId: 7,
          matchKey: "W2-1",
          bracketSection: "winners",
          roundNumber: 2,
          matchOrder: 1,
          stageLabel: "Final",
          bestOf: 5,
          status: "pending",
          player1SteamId: null,
          player1Seed: null,
          player1Wins: 0,
          player2SteamId: P3,
          player2Seed: 2,
          player2Wins: 0,
          winnerSteamId: null,
          loserSteamId: null,
          serverId: null,
          nextWinnerMatchId: null,
          nextWinnerSlot: null,
          nextLoserMatchId: null,
          nextLoserSlot: null,
          readyAt: null,
          startedAt: null,
          completedAt: null,
        },
      ],
      existingGames: [],
    });

    const res = await matchIngestedMatchToCups(mock.db, 201, {
      now: () => new Date("2026-12-25T18:16:00Z"),
      logger: createTestLogger(),
    });

    expect(mock.forUpdateCalls).toEqual([1, 2]);
    expect(res).toMatchObject({
      attached: true,
      competitionId: 7,
      cupMatchId: 42,
      gameNumber: 1,
      player1Wins: 1,
      player2Wins: 0,
      matchCompleted: false,
      winnerSteamId: null,
    });
    // Scores mapped to cup_matches slot order (P1=11, P2=4 even though swapped in match_participants)
    expect(mock.insertedGames[0]).toMatchObject({
      cupMatchId: 42,
      competitionId: 7,
      gameNumber: 1,
      matchId: 201,
      mapName: "wfdm2",
      player1Score: 11,
      player2Score: 4,
      winnerSteamId: P1,
      source: "auto_pulled",
    });
    expect(mock.cupMatchUpdates[0]?.values).toMatchObject({
      status: "in_progress",
      player1Wins: 1,
      player2Wins: 0,
    });
    expect(mock.notifyCalls).toHaveLength(1);
    expect(mock.notifyCalls[0]?.channel).toBe(COMPETITION_EVENT_NOTIFY_CHANNEL);
    expect(JSON.parse(mock.notifyCalls[0]!.payload)).toEqual({
      competitionType: "cup",
      eventType: "match_game_pulled",
      competitionId: 7,
      cupMatchId: 42,
    });
  });

  it("completes Bo3 series on 2nd win, clears server_id, advances bracket to ready, and notifies", async () => {
    const now = new Date("2026-12-25T18:30:00Z");
    const mock = createMockMatcherDb({
      matchRow: makeMatchRow({ id: 202, region: "na-west", mapName: "wfdm5" }),
      participants: [
        { steamId: P1, teamIndex: 0, isBot: false, score: 15 },
        { steamId: P2, teamIndex: 1, isBot: false, score: 10 },
      ],
      competition: {
        id: 7,
        status: "in_progress",
        gametype: "duel",
        startedAt: new Date("2026-12-25T17:55:00Z"),
        endsAt: null,
        mappoolSlugs: ["wfdm2", "wfdm5"],
      },
      settings: { allowAnyMapAutoPull: false, grandFinalMode: "bracket_reset" },
      cupMatchRows: [
        {
          id: 42,
          competitionId: 7,
          matchKey: "W1-1",
          bracketSection: "winners",
          roundNumber: 1,
          matchOrder: 1,
          stageLabel: "Semi-Final",
          bestOf: 3,
          status: "in_progress",
          player1SteamId: P1,
          player1Seed: 1,
          player1Wins: 1,
          player2SteamId: P2,
          player2Seed: 4,
          player2Wins: 0,
          winnerSteamId: null,
          loserSteamId: null,
          serverId: 9,
          nextWinnerMatchId: 44,
          nextWinnerSlot: 1,
          nextLoserMatchId: null,
          nextLoserSlot: null,
          readyAt: new Date("2026-12-25T18:00:00Z"),
          startedAt: new Date("2026-12-25T18:05:00Z"),
          completedAt: null,
        },
        {
          id: 44,
          competitionId: 7,
          matchKey: "W2-1",
          bracketSection: "winners",
          roundNumber: 2,
          matchOrder: 1,
          stageLabel: "Final",
          bestOf: 5,
          status: "pending",
          player1SteamId: null,
          player1Seed: null,
          player1Wins: 0,
          player2SteamId: P3,
          player2Seed: 2,
          player2Wins: 0,
          winnerSteamId: null,
          loserSteamId: null,
          serverId: null,
          nextWinnerMatchId: null,
          nextWinnerSlot: null,
          nextLoserMatchId: null,
          nextLoserSlot: null,
          readyAt: null,
          startedAt: null,
          completedAt: null,
        },
      ],
      existingGames: [
        {
          id: 800,
          cupMatchId: 42,
          gameNumber: 1,
          matchId: 201,
          winnerSteamId: P1,
        },
      ],
    });

    const res = await matchIngestedMatchToCups(mock.db, 202, {
      now: () => now,
      logger: createTestLogger(),
    });

    expect(res).toMatchObject({
      attached: true,
      gameNumber: 2,
      player1Wins: 2,
      player2Wins: 0,
      matchCompleted: true,
      winnerSteamId: P1,
      competitionCompleted: false,
    });
    expect(mock.cupMatchUpdates[0]?.values).toMatchObject({
      status: "completed",
      player1Wins: 2,
      player2Wins: 0,
      winnerSteamId: P1,
      loserSteamId: P2,
      serverId: null,
      completedAt: now,
    });
    expect(mock.cupMatchUpdates[1]?.values).toMatchObject({
      status: "ready",
      player1SteamId: P1,
      player1Seed: 1,
      player2SteamId: P3,
      readyAt: new Date("2026-12-25T18:15:00Z"),
    });
    const events = mock.notifyCalls.map((n) => JSON.parse(n.payload));
    expect(events).toEqual([
      {
        competitionType: "cup",
        eventType: "match_ready",
        competitionId: 7,
        cupMatchId: 44,
      },
      {
        competitionType: "cup",
        eventType: "match_completed",
        competitionId: 7,
        cupMatchId: 42,
      },
    ]);
  });

  it("activates GF-2 when Losers Champ wins GF-1 and skips GF-2 + completes podium when Winners Champ wins GF-1", async () => {
    const baseRows = (winnerSteamIdIsP2: boolean): MockCupRow[] => [
      {
        id: 1,
        competitionId: 9,
        matchKey: "L1-1",
        bracketSection: "losers",
        roundNumber: 1,
        matchOrder: 1,
        stageLabel: "Losers Final",
        bestOf: 3,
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
        bestOf: 1,
        status: "ready",
        player1SteamId: P1,
        player1Seed: 1,
        player1Wins: 0,
        player2SteamId: P2,
        player2Seed: 2,
        player2Wins: 0,
        winnerSteamId: null,
        loserSteamId: null,
        serverId: winnerSteamIdIsP2 ? 5 : 6,
        nextWinnerMatchId: null,
        nextWinnerSlot: null,
        nextLoserMatchId: null,
        nextLoserSlot: null,
        readyAt: new Date("2026-12-25T18:00:00Z"),
        startedAt: null,
        completedAt: null,
      },
      {
        id: 3,
        competitionId: 9,
        matchKey: "GF-2",
        bracketSection: "grand_final",
        roundNumber: 2,
        matchOrder: 1,
        stageLabel: "Grand Final Reset",
        bestOf: 1,
        status: "pending",
        player1SteamId: null,
        player1Seed: null,
        player1Wins: 0,
        player2SteamId: null,
        player2Seed: null,
        player2Wins: 0,
        winnerSteamId: null,
        loserSteamId: null,
        serverId: null,
        nextWinnerMatchId: null,
        nextWinnerSlot: null,
        nextLoserMatchId: null,
        nextLoserSlot: null,
        readyAt: null,
        startedAt: null,
        completedAt: null,
      },
    ];

    // Case A: Losers Champ (P2) wins GF-1 -> activates GF-2
    const resetMock = createMockMatcherDb({
      matchRow: makeMatchRow({ id: 301, winnerTeam: 1 }),
      participants: [
        { steamId: P1, teamIndex: 0, isBot: false, score: 5 },
        { steamId: P2, teamIndex: 1, isBot: false, score: 12 },
      ],
      competition: {
        id: 9,
        status: "in_progress",
        gametype: "duel",
        startedAt: new Date("2026-12-25T17:00:00Z"),
        endsAt: null,
        mappoolSlugs: ["wfdm2"],
      },
      settings: { allowAnyMapAutoPull: false, grandFinalMode: "bracket_reset" },
      cupMatchRows: baseRows(true),
      existingGames: [],
    });

    const resetRes = await matchIngestedMatchToCups(resetMock.db, 301, {
      now: () => new Date("2026-12-25T18:20:00Z"),
      logger: createTestLogger(),
    });
    expect(resetRes).toMatchObject({
      attached: true,
      matchCompleted: true,
      winnerSteamId: P2,
      activatedResetMatchKey: "GF-2",
      skippedResetMatchKey: null,
      competitionCompleted: false,
    });
    expect(resetMock.competitionUpdates).toHaveLength(0);
    expect(resetMock.cupMatchUpdates[1]?.values).toMatchObject({
      status: "ready",
      player1SteamId: P1,
      player2SteamId: P2,
    });

    // Case B: Winners Champ (P1) wins GF-1 -> skips GF-2 & completes podium
    const finishMock = createMockMatcherDb({
      matchRow: makeMatchRow({ id: 302, winnerTeam: 0 }),
      participants: [
        { steamId: P1, teamIndex: 0, isBot: false, score: 12 },
        { steamId: P2, teamIndex: 1, isBot: false, score: 7 },
      ],
      competition: {
        id: 9,
        status: "in_progress",
        gametype: "duel",
        startedAt: new Date("2026-12-25T17:00:00Z"),
        endsAt: null,
        mappoolSlugs: ["wfdm2"],
      },
      settings: { allowAnyMapAutoPull: false, grandFinalMode: "bracket_reset" },
      cupMatchRows: baseRows(false),
      existingGames: [],
    });

    const finishRes = await matchIngestedMatchToCups(finishMock.db, 302, {
      now: () => new Date("2026-12-25T18:25:00Z"),
      logger: createTestLogger(),
    });
    expect(finishRes).toMatchObject({
      attached: true,
      matchCompleted: true,
      winnerSteamId: P1,
      activatedResetMatchKey: null,
      skippedResetMatchKey: "GF-2",
      competitionCompleted: true,
    });
    expect(finishMock.cupMatchUpdates[1]?.values).toMatchObject({
      status: "bye",
      serverId: null,
    });
    expect(finishMock.competitionUpdates[0]?.values).toMatchObject({
      status: "completed",
      winnerSteamId: P1,
      runnerUpSteamId: P2,
      thirdPlaceSteamId: P3,
    });
    const events = finishMock.notifyCalls.map((n) => JSON.parse(n.payload));
    expect(events).toContainEqual({
      competitionType: "cup",
      eventType: "competition_completed",
      competitionId: 9,
      cupMatchId: 2,
    });
  });

  it("handles concurrent insert conflict gracefully without updating wins or emitting events", async () => {
    const mock = createMockMatcherDb({
      matchRow: makeMatchRow({ id: 401 }),
      participants: [
        { steamId: P1, teamIndex: 0, isBot: false, score: 10 },
        { steamId: P2, teamIndex: 1, isBot: false, score: 5 },
      ],
      competition: {
        id: 7,
        status: "in_progress",
        gametype: "duel",
        startedAt: new Date("2026-12-25T17:55:00Z"),
        endsAt: null,
        mappoolSlugs: ["wfdm2"],
      },
      settings: { allowAnyMapAutoPull: false, grandFinalMode: "bracket_reset" },
      cupMatchRows: [
        {
          id: 42,
          competitionId: 7,
          matchKey: "W1-1",
          bracketSection: "winners",
          roundNumber: 1,
          matchOrder: 1,
          stageLabel: "Final",
          bestOf: 3,
          status: "ready",
          player1SteamId: P1,
          player1Seed: 1,
          player1Wins: 0,
          player2SteamId: P2,
          player2Seed: 2,
          player2Wins: 0,
          winnerSteamId: null,
          loserSteamId: null,
          serverId: null,
          nextWinnerMatchId: null,
          nextWinnerSlot: null,
          nextLoserMatchId: null,
          nextLoserSlot: null,
          readyAt: new Date("2026-12-25T18:00:00Z"),
          startedAt: null,
          completedAt: null,
        },
      ],
      existingGames: [],
      conflictOnInsert: true,
    });

    const res = await matchIngestedMatchToCups(mock.db, 401, {
      logger: createTestLogger(),
    });
    expect(res).toEqual({ attached: false, reason: "already_attached" });
    expect(mock.cupMatchUpdates).toHaveLength(0);
    expect(mock.notifyCalls).toHaveLength(0);
  });

  it("ignores already attached matches during lookup", async () => {
    const mock = createMockMatcherDb({
      matchRow: makeMatchRow({ id: 501 }),
      participants: [
        { steamId: P1, teamIndex: 0, isBot: false, score: 10 },
        { steamId: P2, teamIndex: 1, isBot: false, score: 5 },
      ],
      competition: {
        id: 7,
        status: "in_progress",
        gametype: "duel",
        startedAt: new Date("2026-12-25T17:55:00Z"),
        endsAt: null,
        mappoolSlugs: ["wfdm2"],
      },
      settings: { allowAnyMapAutoPull: false, grandFinalMode: "bracket_reset" },
      cupMatchRows: [],
      existingGames: [
        {
          id: 99,
          cupMatchId: 42,
          gameNumber: 1,
          matchId: 501,
          winnerSteamId: P1,
        },
      ],
    });

    const res = await matchIngestedMatchToCups(mock.db, 501, {
      logger: createTestLogger(),
    });
    expect(res).toEqual({ attached: false, reason: "already_attached" });
  });
});

describe("reconcilePendingCupMatches", () => {
  it("short-circuits when no open cup matches exist", async () => {
    const db = {
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            where: async () => [],
          }),
        }),
      }),
    } as unknown as Database;

    const res = await reconcilePendingCupMatches(db, {
      logger: createTestLogger(),
    });
    expect(res).toEqual({
      openMatchesCount: 0,
      scannedMatchesCount: 0,
      attachedCount: 0,
      errors: 0,
    });
  });

  it("scans unattached matches and invokes matchIngestedMatchToCups without aborting on errors", async () => {
    let selectCall = 0;
    const db = {
      select: () => {
        selectCall += 1;
        if (selectCall === 1) {
          return {
            from: () => ({
              innerJoin: () => ({
                where: async () => [
                  {
                    cupMatchId: 42,
                    player1SteamId: P1,
                    player2SteamId: P2,
                    anchorAt: new Date("2026-12-25T18:00:00Z"),
                  },
                ],
              }),
            }),
          };
        }
        if (selectCall === 2) {
          return {
            from: () => ({
              leftJoin: () => ({
                where: () => ({
                  orderBy: () => ({
                    limit: async () => [{ id: 1001 }, { id: 1002 }],
                  }),
                }),
              }),
            }),
          };
        }
        // Subsequent calls from matchIngestedMatchToCups(db, 1001/1002)
        return {
          from: () => ({
            where: () => ({
              limit: async () => {
                if (selectCall === 3) {
                  throw new Error("transient failure");
                }
                return [];
              },
            }),
          }),
        };
      },
    } as unknown as Database;

    const logger = createTestLogger();
    const res = await reconcilePendingCupMatches(db, { logger });
    expect(res).toEqual({
      openMatchesCount: 1,
      scannedMatchesCount: 2,
      attachedCount: 0,
      errors: 1,
    });
    expect(logger.error).toHaveBeenCalledWith(
      "cup_match_reconcile_error",
      expect.objectContaining({ matchId: 1001 }),
    );
  });
});

describe("ingestMatch cup auto-pull hook", () => {
  it("invokes matchCupFn after ingesting a decisive duel and never fails ingest on hook error", async () => {
    let selectCall = 0;
    const fakeTx = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              selectCall += 1;
              if (selectCall === 1) return [{ id: 1, region: "eu-west" }];
              return [];
            },
          }),
        }),
      }),
      insert: () => ({
        values: () => ({
          onConflictDoUpdate: async () => [],
          onConflictDoNothing: () => ({
            returning: async () => [{ id: 888 }],
          }),
          returning: async () => [{ id: 888 }],
        }),
      }),
      execute: async () => ({ rows: [] }),
    };

    const fakeDb = {
      transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
        fn(fakeTx),
    } as unknown as Database;

    const matchLog: MatchLog = {
      schemaVersion: 1,
      matchUuid: "cup_hook_test_1",
      serverSlug: "eu-duel-1",
      gametype: "duel",
      gametypeVariant: "duel_ranked",
      map: "wfdm2",
      startedAt: "2026-12-25T18:05:00Z",
      endedAt: "2026-12-25T18:05:30Z",
      durationSeconds: 30,
      timeLimitSeconds: 600,
      overtimeSeconds: 0,
      forfeit: false,
      forfeitWinnerTeam: null,
      demoFilename: null,
      clips: [],
      teams: [
        {
          teamIndex: 0,
          score: 3,
          players: [
            {
              steamId: P1,
              clientNum: 0,
              rawName: "P1",
              isBot: false,
              score: 3,
              frags: 3,
              deaths: 1,
              suicides: 0,
              damageGiven: 300,
              damageTaken: 100,
              healthTaken: 0,
              armorTaken: 0,
              items: {
                megaHealth: 0,
                redArmor: 0,
                yellowArmor: 0,
                greenArmor: 0,
                armorShards: 0,
              },
              weapons: {},
            },
          ],
        },
        {
          teamIndex: 1,
          score: 1,
          players: [
            {
              steamId: P4,
              clientNum: 1,
              rawName: "P4",
              isBot: false,
              score: 1,
              frags: 1,
              deaths: 3,
              suicides: 0,
              damageGiven: 100,
              damageTaken: 300,
              healthTaken: 0,
              armorTaken: 0,
              items: {
                megaHealth: 0,
                redArmor: 0,
                yellowArmor: 0,
                greenArmor: 0,
                armorShards: 0,
              },
              weapons: {},
            },
          ],
        },
      ],
    };

    const logger = createTestLogger();
    const matchCupFn = vi.fn(async () => {
      throw new Error("boom");
    });

    const res = await ingestMatch(fakeDb, matchLog, {
      logger,
      matchCupFn,
    });
    expect(res.status).toBe("ingested");
    expect(matchCupFn).toHaveBeenCalledWith(fakeDb, 888, { logger });
    expect(logger.error).toHaveBeenCalledWith(
      "cup_match_auto_pull_error",
      expect.objectContaining({ matchId: 888 }),
    );
  });
});
