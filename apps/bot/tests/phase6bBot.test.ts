import { describe, expect, it, vi } from "vitest";
import type {
  APIEmbed,
  ButtonInteraction,
  Client as DiscordClient,
  StringSelectMenuInteraction,
} from "discord.js";
import {
  adminUsers,
  competitionAdmins,
  competitionDiscordChannels,
  competitionEventDeliveries,
  competitions,
  cupCeremonialDm,
  cupCeremonialDmResults,
  cupMatches,
  cupMatchVetoes,
  cupRegistrations,
  cupSettings,
  discordLinks,
  playerBans,
  servers,
  type Database,
} from "@warfork-ranked/db";
import type { CupVetoStepRecord } from "@warfork-ranked/shared";
import type { BotRuntimeContext } from "../src/handlers/context.js";
import { handleCupButtonInteraction } from "../src/handlers/cupCommands.js";
import { handleInteraction } from "../src/handlers/interactions.js";
import {
  buildCeremonialDmCompletedMessage,
  buildCeremonialDmStartMessage,
  buildCupMatchReadyMessage,
  buildCupMatchResultMessage,
  CompetitionCoordinator,
  parseCompetitionEventPayload,
} from "../src/services/competitionCoordinator.js";
import {
  buildDiscordVetoMessage,
  executeCupVetoReset,
  startDiscordVeto,
  submitDiscordVetoAction,
} from "../src/services/cupVetoManager.js";
import type { WorkerBotClient } from "../src/services/workerClient.js";

vi.mock("../src/services/playerContext.js", async () => {
  const actual = await vi.importActual<
    typeof import("../src/services/playerContext.js")
  >("../src/services/playerContext.js");
  return {
    ...actual,
    resolvePlayerContexts: vi.fn(async (_db, steamIds: string[]) => {
      const map = new Map();
      for (const id of steamIds) {
        const name =
          id === STEAM_P1
            ? "Alice"
            : id === STEAM_P2
              ? "Bob"
              : id === STEAM_CREATOR
                ? "Host"
                : `Player_${id.slice(-3)}`;
        map.set(id, {
          steamId: id,
          displayName: name,
          escapedDisplayName: name,
          rconName: name,
          defaultRegion: null,
          regionalRating: 1600,
          isProvisional: false,
          regionalBadge: "1600",
          mapRating: null,
          mapIsProvisional: null,
          mapBadge: null,
        });
      }
      return map;
    }),
  };
});

const STEAM_CREATOR = "76561198000000001";
const STEAM_P1 = "76561198000000002";
const STEAM_P2 = "76561198000000003";
const STEAM_BYSTANDER = "76561198000000004";

function toJson<T>(item: unknown): T {
  if (
    item &&
    typeof item === "object" &&
    "toJSON" in item &&
    typeof (item as { toJSON: unknown }).toJSON === "function"
  ) {
    return (item as { toJSON: () => T }).toJSON();
  }
  return item as T;
}

interface FakeVetoRow {
  cupMatchId: number;
  competitionId: number;
  mode: string;
  venue: string | null;
  status: string;
  poolMaps: string[];
  maxMaps: number;
  coinTossWinnerSteamId: string | null;
  firstActorSteamId: string | null;
  secondActorSteamId: string | null;
  currentStepIndex: number;
  stepsJson: CupVetoStepRecord[];
  pickedMaps: string[];
  bannedMaps: string[];
  discordChannelId: string | null;
  discordThreadId: string | null;
  discordMessageId: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  updatedAt: Date;
}

interface FakePhase6bState {
  links: Array<{ discordUserId: string; steamId: string }>;
  bans: Array<{ steamId: string }>;
  admins: Array<{ steamId: string; role: string; isActive: boolean }>;
  coAdmins: Array<{ competitionId: number; steamId: string }>;
  comps: Array<{
    id: number;
    slug: string;
    type: string;
    title: string;
    description: string | null;
    gametype: string;
    superRegion: string;
    regions: string[];
    mappoolSlugs: string[];
    startsAt: Date;
    endsAt: Date | null;
    status: string;
    createdBySteamId: string;
    winnerSteamId: string | null;
    runnerUpSteamId: string | null;
    thirdPlaceSteamId: string | null;
    startedAt: Date | null;
    completedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  }>;
  settings: Array<{
    competitionId: number;
    format: string;
    checkInOpensAt: Date;
    checkInClosesAt: Date;
    minPlayers: number;
    maxPlayers: number;
    seedingMode: string;
    allowAnyMapAutoPull: boolean;
    hasThirdPlaceMatch: boolean;
    grandFinalMode: string;
    bestOfRulesJson: { defaultBestOf: number };
    autoProvisionServers: boolean;
    ceremonialDmEnabled: boolean;
    ceremonialDmDeterminesSeeding: boolean;
    ceremonialDmMap: string | null;
    ceremonialDmTimeLimitMin: number;
    ceremonialDmMinPlayersGt?: number | null;
    vetoMode: string;
    vetoVenue: string;
    bracketGeneratedAt: Date | null;
    updatedAt: Date;
  }>;
  matches: Array<{
    id: number;
    competitionId: number;
    matchKey: string;
    stageLabel: string;
    bestOf: number;
    player1MapAdvantage: number;
    status: string;
    player1SteamId: string | null;
    player1Seed: number | null;
    player1Wins: number;
    player2SteamId: string | null;
    player2Seed: number | null;
    player2Wins: number;
    winnerSteamId: string | null;
    isWalkover: boolean;
    serverId: number | null;
    readyNotifiedAt: Date | null;
    resultNotifiedAt: Date | null;
    completedAt: Date | null;
  }>;
  vetoes: FakeVetoRow[];
  dms: Array<{
    competitionId: number;
    status: string;
    mapName: string;
    timeLimitMin: number;
    serverId: number | null;
    matchId: number | null;
    manualOverride: boolean;
    adminNote: string | null;
    serverProvisionedAt: Date | null;
    startedAt: Date | null;
    completedAt: Date | null;
    notifiedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  }>;
  dmResults: Array<{
    id: number;
    competitionId: number;
    steamId: string;
    placement: number;
    score: number;
    frags: number;
    deaths: number;
    suicides: number;
    damageGiven: number;
    source: string;
  }>;
  registrations: Array<{
    id: number;
    competitionId: number;
    steamId: string;
    status: string;
    wasWaitlisted: boolean;
  }>;
  boundChannels: Array<{
    competitionId: number;
    channelId: string;
    createdAt: Date;
  }>;
  deliveries: Set<string>;
  serversList: Array<{
    id: number;
    slug: string;
    name: string;
    host: string;
    udpPort: number;
  }>;
}

function makeState(overrides: Partial<FakePhase6bState> = {}): FakePhase6bState {
  const now = new Date("2026-12-25T18:00:00Z");
  return {
    links: [
      { discordUserId: "d_creator", steamId: STEAM_CREATOR },
      { discordUserId: "d_p1", steamId: STEAM_P1 },
      { discordUserId: "d_p2", steamId: STEAM_P2 },
      { discordUserId: "d_bystander", steamId: STEAM_BYSTANDER },
    ],
    bans: [],
    admins: [],
    coAdmins: [],
    comps: [
      {
        id: 10,
        slug: "eu-winter-cup",
        type: "cup",
        title: "EU Winter Cup",
        description: null,
        gametype: "duel",
        superRegion: "eu",
        regions: ["eu-west"],
        mappoolSlugs: ["wfdm2", "wfdm5", "wfdm12", "wfdm14", "wfdm17"],
        startsAt: now,
        endsAt: null,
        status: "in_progress",
        createdBySteamId: STEAM_CREATOR,
        winnerSteamId: null,
        runnerUpSteamId: null,
        thirdPlaceSteamId: null,
        startedAt: now,
        completedAt: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
    settings: [
      {
        competitionId: 10,
        format: "double_elim",
        checkInOpensAt: now,
        checkInClosesAt: now,
        minPlayers: 4,
        maxPlayers: 16,
        seedingMode: "auto_ordinal",
        allowAnyMapAutoPull: false,
        hasThirdPlaceMatch: false,
        grandFinalMode: "upper_advantage",
        bestOfRulesJson: { defaultBestOf: 3 },
        autoProvisionServers: true,
        ceremonialDmEnabled: true,
        ceremonialDmDeterminesSeeding: true,
        ceremonialDmMap: "wfdm2",
        ceremonialDmTimeLimitMin: 10,
        ceremonialDmMinPlayersGt: null,
        vetoMode: "ban_first",
        vetoVenue: "either",
        bracketGeneratedAt: now,
        updatedAt: now,
      },
    ],
    matches: [
      {
        id: 42,
        competitionId: 10,
        matchKey: "GF-1",
        stageLabel: "Grand Final",
        bestOf: 3,
        player1MapAdvantage: 0,
        status: "ready",
        player1SteamId: STEAM_P1,
        player1Seed: 1,
        player1Wins: 0,
        player2SteamId: STEAM_P2,
        player2Seed: 2,
        player2Wins: 0,
        winnerSteamId: null,
        isWalkover: false,
        serverId: null,
        readyNotifiedAt: null,
        resultNotifiedAt: null,
        completedAt: null,
      },
    ],
    vetoes: [],
    dms: [],
    dmResults: [],
    registrations: [
      {
        id: 1,
        competitionId: 10,
        steamId: STEAM_P1,
        status: "checked_in",
        wasWaitlisted: false,
      },
      {
        id: 2,
        competitionId: 10,
        steamId: STEAM_P2,
        status: "checked_in",
        wasWaitlisted: false,
      },
    ],
    boundChannels: [{ competitionId: 10, channelId: "ch_1", createdAt: now }],
    deliveries: new Set<string>(),
    serversList: [
      {
        id: 7,
        slug: "eu-duel-1",
        name: "EU Duel #1",
        host: "198.51.100.7",
        udpPort: 44400,
      },
    ],
    ...overrides,
  };
}

function createFakePhase6bDb(state: FakePhase6bState): Database {
  function extractValues(node: unknown): string[] {
    const out: string[] = [];
    const seen = new Set<unknown>();
    function walk(n: unknown): void {
      if (n === null || n === undefined || seen.has(n)) return;
      if (typeof n === "string" || typeof n === "number") {
        out.push(String(n));
        return;
      }
      if (typeof n !== "object") return;
      seen.add(n);
      if (Array.isArray(n)) {
        for (const item of n) walk(item);
        return;
      }
      const obj = n as Record<string, unknown>;
      if ("value" in obj && (typeof obj.value === "string" || typeof obj.value === "number")) {
        out.push(String(obj.value));
      }
      if (Array.isArray(obj.queryChunks)) {
        for (const chunk of obj.queryChunks) walk(chunk);
      }
    }
    walk(node);
    return out;
  }

  function selectRows(table: unknown, whereClause: unknown): unknown[] {
    const vals = extractValues(whereClause);
    if (table === discordLinks) {
      return state.links.filter(
        (l) => vals.includes(l.discordUserId) || vals.includes(l.steamId),
      );
    }
    if (table === playerBans) {
      return state.bans
        .filter((b) => vals.includes(b.steamId))
        .map((b, i) => ({ id: i + 1, steamId: b.steamId }));
    }
    if (table === adminUsers) {
      return state.admins.filter((a) => vals.includes(a.steamId));
    }
    if (table === competitionAdmins) {
      return state.coAdmins.filter(
        (ca) =>
          vals.includes(String(ca.competitionId)) && vals.includes(ca.steamId),
      );
    }
    if (table === competitions) {
      return state.comps.filter(
        (c) => vals.includes(String(c.id)) || vals.includes(c.slug),
      );
    }
    if (table === cupSettings) {
      return state.settings.filter((s) => vals.includes(String(s.competitionId)));
    }
    if (table === cupMatches) {
      return state.matches.filter(
        (m) =>
          vals.includes(String(m.id)) ||
          vals.includes(m.matchKey.toUpperCase()) ||
          vals.includes(String(m.competitionId)),
      );
    }
    if (table === cupMatchVetoes) {
      return state.vetoes.filter((v) => vals.includes(String(v.cupMatchId)));
    }
    if (table === cupCeremonialDm) {
      return state.dms.filter((d) => vals.includes(String(d.competitionId)));
    }
    if (table === cupCeremonialDmResults) {
      return state.dmResults
        .filter((r) => vals.includes(String(r.competitionId)))
        .sort((a, b) => a.placement - b.placement);
    }
    if (table === cupRegistrations) {
      return state.registrations.filter((r) => {
        if (!vals.includes(String(r.competitionId))) return false;
        if (vals.includes("checked_in") && r.status !== "checked_in") return false;
        if (vals.some((v) => v.startsWith("7656")) && !vals.includes(r.steamId)) {
          return false;
        }
        return true;
      });
    }
    if (table === competitionDiscordChannels) {
      return state.boundChannels.filter((c) =>
        vals.includes(String(c.competitionId)),
      );
    }
    if (table === servers) {
      return state.serversList.filter((s) => vals.includes(String(s.id)));
    }
    return [];
  }

  function makeChain(table: unknown) {
    let whereClause: unknown = null;
    const chain = {
      from: () => chain,
      innerJoin: () => chain,
      where: (w: unknown) => {
        whereClause = w;
        return chain;
      },
      orderBy: () => chain,
      for: () => chain,
      limit: () => Promise.resolve(selectRows(table, whereClause)),
      then: (resolve: (val: unknown[]) => unknown) =>
        Promise.resolve(selectRows(table, whereClause)).then(resolve),
    };
    return chain;
  }

  const dbApi = {
    execute: vi.fn(async () => ({ rows: [] })),
    select: () => ({
      from: (table: unknown) => makeChain(table),
    }),
    insert: (table: unknown) => ({
      values: (vals: Record<string, unknown>) => {
        if (table === competitionEventDeliveries) {
          const key = `${vals.competitionId}|${vals.eventKey}|${vals.channelId}`;
          const inserted = !state.deliveries.has(key);
          if (inserted) state.deliveries.add(key);
          return {
            onConflictDoNothing: () => ({
              returning: async () =>
                inserted ? [{ channelId: vals.channelId }] : [],
            }),
          };
        }
        if (table === cupMatchVetoes) {
          const upsert = (conflictSet?: Record<string, unknown>) => {
            const idx = state.vetoes.findIndex(
              (v) => v.cupMatchId === vals.cupMatchId,
            );
            if (idx >= 0) {
              Object.assign(state.vetoes[idx]!, conflictSet ?? vals);
            } else {
              state.vetoes.push({
                cupMatchId: Number(vals.cupMatchId),
                competitionId: Number(vals.competitionId),
                mode: String(vals.mode),
                venue: (vals.venue as string | null) ?? null,
                status: String(vals.status ?? "pending"),
                poolMaps: (vals.poolMaps as string[]) ?? [],
                maxMaps: Number(vals.maxMaps ?? 3),
                coinTossWinnerSteamId:
                  (vals.coinTossWinnerSteamId as string | null) ?? null,
                firstActorSteamId:
                  (vals.firstActorSteamId as string | null) ?? null,
                secondActorSteamId:
                  (vals.secondActorSteamId as string | null) ?? null,
                currentStepIndex: Number(vals.currentStepIndex ?? 0),
                stepsJson: (vals.stepsJson as CupVetoStepRecord[]) ?? [],
                pickedMaps: (vals.pickedMaps as string[]) ?? [],
                bannedMaps: (vals.bannedMaps as string[]) ?? [],
                discordChannelId:
                  (vals.discordChannelId as string | null) ?? null,
                discordThreadId:
                  (vals.discordThreadId as string | null) ?? null,
                discordMessageId:
                  (vals.discordMessageId as string | null) ?? null,
                startedAt: (vals.startedAt as Date | null) ?? null,
                completedAt: (vals.completedAt as Date | null) ?? null,
                updatedAt: (vals.updatedAt as Date) ?? new Date(),
              });
            }
            return Promise.resolve([]);
          };
          return {
            onConflictDoUpdate: (opts: { set: Record<string, unknown> }) =>
              upsert(opts.set),
            then: (resolve: (v: unknown) => unknown) =>
              upsert().then(resolve),
          };
        }
        return Promise.resolve([]);
      },
    }),
    update: (table: unknown) => ({
      set: (patch: Record<string, unknown>) => ({
        where: async (whereClause: unknown) => {
          const vals = extractValues(whereClause);
          if (table === cupMatchVetoes) {
            for (const v of state.vetoes) {
              if (vals.includes(String(v.cupMatchId))) {
                Object.assign(v, patch);
              }
            }
          }
          if (table === cupMatches) {
            for (const m of state.matches) {
              if (vals.includes(String(m.id))) {
                Object.assign(m, patch);
              }
            }
          }
          if (table === cupCeremonialDm) {
            for (const d of state.dms) {
              if (vals.includes(String(d.competitionId))) {
                Object.assign(d, patch);
              }
            }
          }
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: async (whereClause: unknown) => {
        if (table === competitionEventDeliveries) {
          const vals = extractValues(whereClause);
          const key = `${vals[0]}|${vals[1]}|${vals[2]}`;
          state.deliveries.delete(key);
        }
      },
    }),
    transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
      fn(dbApi),
  };

  return dbApi as unknown as Database;
}

function makeMockDiscordClient() {
  const sentChannels: Array<{ channelId: string; payload: unknown }> = [];
  const sentDms: Array<{ userId: string; payload: unknown }> = [];
  const editedMessages: Array<{
    channelId: string;
    messageId: string;
    payload: unknown;
  }> = [];

  const client = {
    channels: {
      fetch: vi.fn(async (channelId: string) => ({
        id: channelId,
        send: vi.fn(async (payload: unknown) => {
          sentChannels.push({ channelId, payload });
          return { id: `msg_${channelId}_${sentChannels.length}` };
        }),
        messages: {
          fetch: vi.fn(async (messageId: string) => ({
            id: messageId,
            edit: vi.fn(async (payload: unknown) => {
              editedMessages.push({ channelId, messageId, payload });
            }),
          })),
        },
      })),
    },
    users: {
      fetch: vi.fn(async (userId: string) => ({
        id: userId,
        send: vi.fn(async (payload: unknown) => {
          sentDms.push({ userId, payload });
        }),
      })),
    },
  } as unknown as DiscordClient;

  return { client, sentChannels, sentDms, editedMessages };
}

function makeCtx(
  state: FakePhase6bState,
  overrides: {
    workerClient?: Partial<WorkerBotClient>;
    provisionMatchAndNotify?: NonNullable<
      BotRuntimeContext["competitionCoordinator"]
    >["provisionMatchAndNotify"];
    provisionCeremonialDmAndNotify?: NonNullable<
      BotRuntimeContext["competitionCoordinator"]
    >["provisionCeremonialDmAndNotify"];
  } = {},
) {
  const db = createFakePhase6bDb(state);
  const discord = makeMockDiscordClient();
  const workerClient: WorkerBotClient = {
    provisionServer: vi.fn(),
    rerollServer: vi.fn(),
    provisionCupMatchServer: vi.fn(async (payload) => ({
      ok: true,
      server: {
        id: 7,
        slug: "eu-duel-1",
        name: "EU Duel #1",
        host: "198.51.100.7",
        udpPort: 44400,
        connectAddress: "198.51.100.7:44400",
      },
      mapSwitched: true,
      poolSwitched: true,
      mapSlug: payload.initialMapSlug ?? payload.mappoolSlugs[0] ?? "wfdm2",
    })),
    provisionCeremonialDm: vi.fn(async (payload) => ({
      ok: true,
      server: {
        id: 7,
        slug: "eu-duel-1",
        name: "EU Duel #1",
        host: "198.51.100.7",
        udpPort: 44400,
        connectAddress: "198.51.100.7:44400",
      },
      mapSwitched: true,
      mapSlug: payload.mapSlug,
    })),
    ...overrides.workerClient,
  };

  const ctx: BotRuntimeContext = {
    db,
    client: discord.client,
    env: {
      publicSiteUrl: "https://warforkranked.com",
      adminOwnerSteamIds: new Set<string>(),
    } as BotRuntimeContext["env"],
    webClient: {} as BotRuntimeContext["webClient"],
    workerClient,
    stickyPanels: {} as BotRuntimeContext["stickyPanels"],
    competitionCoordinator: {
      handleEvent: vi.fn(),
      sweepPendingEvents: vi.fn(),
      ...(overrides.provisionMatchAndNotify
        ? { provisionMatchAndNotify: overrides.provisionMatchAndNotify }
        : {}),
      ...(overrides.provisionCeremonialDmAndNotify
        ? {
            provisionCeremonialDmAndNotify:
              overrides.provisionCeremonialDmAndNotify,
          }
        : {}),
    },
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  };

  return { ctx, db, discord, workerClient };
}

describe("Phase 6B event parsing & 1–0 (UB Adv) embeds", () => {
  it("parses ceremonial_dm_started, ceremonial_dm_completed, veto_started, and veto_completed events", () => {
    expect(
      parseCompetitionEventPayload(
        JSON.stringify({
          competitionType: "cup",
          eventType: "ceremonial_dm_started",
          competitionId: 10,
          manualProvisionRequest: true,
        }),
      ),
    ).toEqual({
      competitionType: "cup",
      eventType: "ceremonial_dm_started",
      competitionId: 10,
      manualProvisionRequest: true,
    });

    expect(
      parseCompetitionEventPayload(
        JSON.stringify({
          competitionType: "cup",
          eventType: "ceremonial_dm_completed",
          competitionId: 10,
        }),
      ),
    ).toEqual({
      competitionType: "cup",
      eventType: "ceremonial_dm_completed",
      competitionId: 10,
    });

    expect(
      parseCompetitionEventPayload(
        JSON.stringify({
          competitionType: "cup",
          eventType: "veto_started",
          competitionId: 10,
          cupMatchId: 42,
        }),
      ),
    ).toEqual({
      competitionType: "cup",
      eventType: "veto_started",
      competitionId: 10,
      cupMatchId: 42,
    });

    expect(
      parseCompetitionEventPayload(
        JSON.stringify({
          competitionType: "cup",
          eventType: "veto_completed",
          competitionId: 10,
          cupMatchId: 42,
        }),
      ),
    ).toEqual({
      competitionType: "cup",
      eventType: "veto_completed",
      competitionId: 10,
      cupMatchId: 42,
    });
  });

  it("displays 1–0 (UB Adv) badge on GF-1 Match-Ready and Match-Result embeds", () => {
    const readyMsg = buildCupMatchReadyMessage({
      competition: {
        id: 10,
        slug: "eu-winter-cup",
        title: "EU Winter Cup",
        superRegion: "eu",
        regions: ["eu-west"],
      },
      cupMatch: {
        id: 42,
        matchKey: "GF-1",
        stageLabel: "Grand Final",
        bestOf: 5,
        player1MapAdvantage: 1,
      },
      player1: {
        steamId: STEAM_P1,
        seed: 1,
        escapedDisplayName: "Alice",
        discordUserId: "d_p1",
      },
      player2: {
        steamId: STEAM_P2,
        seed: 2,
        escapedDisplayName: "Bob",
        discordUserId: "d_p2",
      },
      server: null,
      vetoMode: "ban_first",
      vetoVenue: "either",
      publicSiteUrl: "https://warforkranked.com",
    });

    const readyEmbed = toJson<APIEmbed>(readyMsg.embeds![0]);
    expect(readyEmbed.description).toContain("1–0 (UB Adv)");

    const resultMsg = buildCupMatchResultMessage({
      competition: { slug: "eu-winter-cup", title: "EU Winter Cup" },
      cupMatch: {
        matchKey: "GF-1",
        stageLabel: "Grand Final",
        bestOf: 5,
        player1MapAdvantage: 1,
        player1SteamId: STEAM_P1,
        player1Wins: 3,
        player2SteamId: STEAM_P2,
        player2Wins: 1,
        winnerSteamId: STEAM_P1,
        isWalkover: false,
        completedAt: new Date(),
      },
      player1EscapedName: "Alice",
      player2EscapedName: "Bob",
      games: [],
      publicSiteUrl: "https://warforkranked.com",
    });

    const resultEmbed = toJson<APIEmbed>(resultMsg.embeds![0]);
    expect(resultEmbed.description).toContain("1–0 (UB Adv)");
  });
});

describe("Delayed vs immediate Match-Ready provisioning & veto card updates", () => {
  it("delays server provisioning on match_ready when vetoVenue is 'either' and posts both veto buttons", async () => {
    const state = makeState();
    const { db, discord, workerClient } = makeCtx(state);

    const coordinator = new CompetitionCoordinator(
      db,
      discord.client,
      workerClient,
      { publicSiteUrl: "https://warforkranked.com" },
    );

    await coordinator.handleEvent({
      competitionType: "cup",
      eventType: "match_ready",
      competitionId: 10,
      cupMatchId: 42,
    });

    expect(workerClient.provisionCupMatchServer).not.toHaveBeenCalled();
    expect(discord.sentChannels).toHaveLength(1);

    const sentPayload = discord.sentChannels[0]!.payload as {
      components: unknown[];
    };
    const row = toJson<{
      components: Array<{ custom_id?: string; label?: string }>;
    }>(sentPayload.components[0]);
    expect(row.components.map((c) => c.custom_id)).toEqual([
      "cup_veto_start:42",
      "cup_provision_ingame:42",
      undefined,
    ]);
    expect(row.components[0]?.label).toBe("Start Discord Veto");
    expect(row.components[1]?.label).toBe("Provision Server (Veto In-Game)");

    // Card reference persisted in cup_match_vetoes
    expect(state.vetoes).toHaveLength(1);
    expect(state.vetoes[0]?.discordChannelId).toBe("ch_1");
    expect(state.vetoes[0]?.discordMessageId).toBe("msg_ch_1_1");
  });

  it("omits Provision Server (Veto In-Game) button when vetoVenue is 'discord_only'", async () => {
    const state = makeState();
    state.settings[0]!.vetoVenue = "discord_only";
    const { db, discord, workerClient } = makeCtx(state);

    const coordinator = new CompetitionCoordinator(
      db,
      discord.client,
      workerClient,
      { publicSiteUrl: "https://warforkranked.com" },
    );

    await coordinator.handleEvent({
      competitionType: "cup",
      eventType: "match_ready",
      competitionId: 10,
      cupMatchId: 42,
    });

    expect(workerClient.provisionCupMatchServer).not.toHaveBeenCalled();
    const sentPayload = discord.sentChannels[0]!.payload as {
      components: unknown[];
    };
    const row = toJson<{
      components: Array<{ custom_id?: string; label?: string }>;
    }>(sentPayload.components[0]);
    expect(row.components.map((c) => c.custom_id)).toEqual([
      "cup_veto_start:42",
      undefined,
    ]);
  });

  it("immediately provisions server on match_ready when vetoVenue is 'ingame_only'", async () => {
    const state = makeState();
    state.settings[0]!.vetoVenue = "ingame_only";
    const { db, discord, workerClient } = makeCtx(state);

    const coordinator = new CompetitionCoordinator(
      db,
      discord.client,
      workerClient,
      { publicSiteUrl: "https://warforkranked.com" },
    );

    await coordinator.handleEvent({
      competitionType: "cup",
      eventType: "match_ready",
      competitionId: 10,
      cupMatchId: 42,
    });

    expect(workerClient.provisionCupMatchServer).toHaveBeenCalledTimes(1);
    expect(workerClient.provisionCupMatchServer).toHaveBeenCalledWith(
      expect.objectContaining({
        cupMatchId: 42,
        bestOf: 3,
        vetoMode: "ban_first",
        vetoVenue: "ingame_only",
      }),
    );
  });

  it("updates Match-Ready card on veto_started (disables Discord button) and veto_completed (shows final map order)", async () => {
    const state = makeState({
      vetoes: [
        {
          cupMatchId: 42,
          competitionId: 10,
          mode: "ban_first",
          venue: "ingame",
          status: "in_progress",
          poolMaps: ["wfdm2", "wfdm5", "wfdm12"],
          maxMaps: 3,
          coinTossWinnerSteamId: STEAM_P1,
          firstActorSteamId: STEAM_P1,
          secondActorSteamId: STEAM_P2,
          currentStepIndex: 0,
          stepsJson: [],
          pickedMaps: [],
          bannedMaps: [],
          discordChannelId: "ch_1",
          discordThreadId: null,
          discordMessageId: "msg_ch_1_1",
          startedAt: new Date(),
          completedAt: null,
          updatedAt: new Date(),
        },
      ],
    });
    state.matches[0]!.serverId = 7;

    const { db, discord, workerClient } = makeCtx(state);
    const coordinator = new CompetitionCoordinator(
      db,
      discord.client,
      workerClient,
      { publicSiteUrl: "https://warforkranked.com" },
    );

    await coordinator.handleEvent({
      competitionType: "cup",
      eventType: "veto_started",
      competitionId: 10,
      cupMatchId: 42,
    });

    expect(discord.editedMessages).toHaveLength(1);
    const edit1 = discord.editedMessages[0]!.payload as {
      components: unknown[];
      embeds: unknown[];
    };
    const row1 = toJson<{
      components: Array<{ custom_id?: string; disabled?: boolean }>;
    }>(edit1.components[0]);
    const vetoStartBtn = row1.components.find(
      (c) => c.custom_id === "cup_veto_start:42",
    );
    expect(vetoStartBtn?.disabled).toBe(true);

    // Now complete veto
    state.vetoes[0]!.status = "completed";
    state.vetoes[0]!.pickedMaps = ["wfdm12", "wfdm5", "wfdm2"];
    state.vetoes[0]!.bannedMaps = ["wfdm14", "wfdm17"];

    await coordinator.handleEvent({
      competitionType: "cup",
      eventType: "veto_completed",
      competitionId: 10,
      cupMatchId: 42,
    });

    expect(discord.editedMessages).toHaveLength(2);
    const edit2 = discord.editedMessages[1]!.payload as { embeds: unknown[] };
    const embed2 = toJson<APIEmbed>(edit2.embeds[0]);
    const vetoField = embed2.fields?.find((f) =>
      f.name.includes("Map Veto — Completed (In-Game)"),
    );
    expect(vetoField?.value).toContain("wfdm12");
    expect(vetoField?.value).toContain("wfdm5");
    expect(vetoField?.value).toContain("wfdm2");
  });
});

describe("Interactive Discord map veto manager (cupVetoManager.ts)", () => {
  it("runs full ban_first Bo3 flow in a public thread, enforces turns, and auto-provisions onto pickedMaps[0]", async () => {
    const state = makeState();
    const provisionSpy = vi.fn(async () => ({
      ok: true,
      server: {
        id: 7,
        slug: "eu-duel-1",
        name: "EU Duel #1",
        host: "198.51.100.7",
        udpPort: 44400,
        connectAddress: "198.51.100.7:44400",
      },
      mapSlug: "wfdm12",
    }));

    const { ctx } = makeCtx(state, {
      provisionMatchAndNotify: provisionSpy,
    });

    const threadSend = vi.fn(async () => ({ id: "thread_msg_1" }));
    const startThread = vi.fn(async () => ({
      id: "thread_42",
      send: threadSend,
    }));

    const startInteraction = {
      user: { id: "d_p1" },
      channelId: "ch_1",
      message: {
        id: "card_msg_1",
        startThread,
        edit: vi.fn(),
      },
    } as unknown as ButtonInteraction;

    // coinTossRoll = 0 => player1 (STEAM_P1) acts first (Actor A)
    const started = await startDiscordVeto(ctx, startInteraction, 42, {
      coinTossRollFn: () => 0,
    });
    expect(started.ok).toBe(true);
    expect(started.usedThread).toBe(true);
    expect(started.threadId).toBe("thread_42");
    expect(startThread).toHaveBeenCalledWith(
      expect.objectContaining({ autoArchiveDuration: 60 }),
    );
    expect(threadSend).toHaveBeenCalledTimes(1);

    const threadMsgEdit = vi.fn(async () => {});
    const makeStepInteraction = (discordUserId: string) =>
      ({
        user: { id: discordUserId },
        message: { edit: threadMsgEdit },
      }) as unknown as ButtonInteraction;

    // Out-of-turn click by P2 rejected
    const outOfTurn = await submitDiscordVetoAction(
      ctx,
      makeStepInteraction("d_p2"),
      { cupMatchId: 42, expectedStepIndex: 0, mapSlug: "wfdm2" },
    );
    expect(outOfTurn.ok).toBe(false);
    expect(outOfTurn.replyText).toMatch(/not your turn/i);

    // Step 0: A (P1) bans wfdm2
    const s0 = await submitDiscordVetoAction(ctx, makeStepInteraction("d_p1"), {
      cupMatchId: 42,
      expectedStepIndex: 0,
      mapSlug: "wfdm2",
    });
    expect(s0.ok).toBe(true);
    expect(s0.completed).toBe(false);

    // Stale step 0 click rejected
    const stale = await submitDiscordVetoAction(
      ctx,
      makeStepInteraction("d_p2"),
      { cupMatchId: 42, expectedStepIndex: 0, mapSlug: "wfdm5" },
    );
    expect(stale.ok).toBe(false);
    expect(stale.replyText).toMatch(/already been completed/i);

    // Step 1: B (P2) bans wfdm5
    const s1 = await submitDiscordVetoAction(ctx, makeStepInteraction("d_p2"), {
      cupMatchId: 42,
      expectedStepIndex: 1,
      mapSlug: "wfdm5",
    });
    expect(s1.ok).toBe(true);

    // Step 2: A (P1) picks wfdm12 (Map 1)
    const s2 = await submitDiscordVetoAction(ctx, makeStepInteraction("d_p1"), {
      cupMatchId: 42,
      expectedStepIndex: 2,
      mapSlug: "wfdm12",
    });
    expect(s2.ok).toBe(true);

    // Step 3: B (P2) picks wfdm14 (Map 2) -> wfdm17 auto-decider!
    const s3 = await submitDiscordVetoAction(ctx, makeStepInteraction("d_p2"), {
      cupMatchId: 42,
      expectedStepIndex: 3,
      mapSlug: "wfdm14",
    });
    expect(s3.ok).toBe(true);
    expect(s3.completed).toBe(true);
    expect(s3.state?.pickedMaps).toEqual(["wfdm12", "wfdm14", "wfdm17"]);
    expect(s3.state?.bannedMaps).toEqual(["wfdm2", "wfdm5"]);

    // Auto-provisioned directly onto Map 1 (wfdm12)!
    expect(provisionSpy).toHaveBeenCalledTimes(1);
    expect(provisionSpy).toHaveBeenCalledWith(10, 42, {
      initialMapSlug: "wfdm12",
    });
  });

  it("gracefully falls back to in-place message edit when thread creation fails", async () => {
    const state = makeState();
    const { ctx } = makeCtx(state);

    const msgEdit = vi.fn(async () => {});
    const startInteraction = {
      user: { id: "d_p1" },
      channelId: "ch_1",
      message: {
        id: "card_msg_1",
        startThread: vi.fn(async () => {
          throw new Error("Missing CREATE_PUBLIC_THREADS permission");
        }),
        edit: msgEdit,
      },
    } as unknown as ButtonInteraction;

    const res = await startDiscordVeto(ctx, startInteraction, 42, {
      coinTossRollFn: () => 0,
    });
    expect(res.ok).toBe(true);
    expect(res.usedThread).toBe(false);
    expect(msgEdit).toHaveBeenCalledTimes(1);
  });

  it("rejects Start Discord Veto when in-game veto already locked the match (race lockout)", async () => {
    const state = makeState({
      vetoes: [
        {
          cupMatchId: 42,
          competitionId: 10,
          mode: "ban_first",
          venue: "ingame",
          status: "in_progress",
          poolMaps: ["wfdm2", "wfdm5", "wfdm12"],
          maxMaps: 3,
          coinTossWinnerSteamId: STEAM_P1,
          firstActorSteamId: STEAM_P1,
          secondActorSteamId: STEAM_P2,
          currentStepIndex: 0,
          stepsJson: [],
          pickedMaps: [],
          bannedMaps: [],
          discordChannelId: null,
          discordThreadId: null,
          discordMessageId: null,
          startedAt: new Date(),
          completedAt: null,
          updatedAt: new Date(),
        },
      ],
    });
    const { ctx } = makeCtx(state);

    const res = await startDiscordVeto(
      ctx,
      {
        user: { id: "d_p1" },
        channelId: "ch_1",
        message: { id: "card_msg_1" },
      } as unknown as ButtonInteraction,
      42,
    );

    expect(res.ok).toBe(false);
    expect(res.replyText).toMatch(/in-game map veto has already started/i);
  });

  it("rejects Provision Server (Veto In-Game) button when Discord veto is already in progress", async () => {
    const state = makeState({
      vetoes: [
        {
          cupMatchId: 42,
          competitionId: 10,
          mode: "ban_first",
          venue: "discord",
          status: "in_progress",
          poolMaps: ["wfdm2", "wfdm5", "wfdm12"],
          maxMaps: 3,
          coinTossWinnerSteamId: STEAM_P1,
          firstActorSteamId: STEAM_P1,
          secondActorSteamId: STEAM_P2,
          currentStepIndex: 0,
          stepsJson: [],
          pickedMaps: [],
          bannedMaps: [],
          discordChannelId: "ch_1",
          discordThreadId: "thread_42",
          discordMessageId: "card_msg_1",
          startedAt: new Date(),
          completedAt: null,
          updatedAt: new Date(),
        },
      ],
    });
    const { ctx } = makeCtx(state);

    const editReply = vi.fn(async () => {});
    const btn = {
      customId: "cup_provision_ingame:42",
      user: { id: "d_p1" },
      deferReply: vi.fn(async () => {}),
      editReply,
    } as unknown as ButtonInteraction;

    await handleCupButtonInteraction(btn, ctx);
    expect(editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringMatching(/Discord map veto is already in progress/i),
      }),
    );
  });

  it("renders String Select Menu when 16..32 maps remain and routes select menu interaction", async () => {
    const pool20 = Array.from({ length: 20 }, (_, i) => `wfdm${i + 1}`);
    const state = makeState();
    state.comps[0]!.mappoolSlugs = pool20;

    const msg = buildDiscordVetoMessage({
      competition: { slug: "eu-winter-cup", title: "EU Winter Cup" },
      cupMatch: {
        id: 42,
        matchKey: "W1-1",
        stageLabel: "Semi-Final",
        bestOf: 3,
      },
      state: {
        mode: "ban_first",
        status: "in_progress",
        poolMaps: pool20,
        maxMaps: 3,
        coinTossWinnerSteamId: STEAM_P1,
        firstActorSteamId: STEAM_P1,
        secondActorSteamId: STEAM_P2,
        currentStepIndex: 0,
        steps: [],
        pickedMaps: [],
        bannedMaps: [],
        remainingMaps: pool20,
      },
      playersBySteamId: new Map([
        [
          STEAM_P1,
          { steamId: STEAM_P1, escapedDisplayName: "Alice", discordUserId: "d_p1" },
        ],
        [
          STEAM_P2,
          { steamId: STEAM_P2, escapedDisplayName: "Bob", discordUserId: "d_p2" },
        ],
      ]),
      publicSiteUrl: "https://warforkranked.com",
    });

    const row = toJson<{
      components: Array<{ custom_id: string; options: Array<{ value: string }> }>;
    }>(msg.components![0]);
    expect(row.components[0]?.custom_id).toBe("cup_veto_select:42:0");
    expect(row.components[0]?.options).toHaveLength(20);

    // Seed active veto in DB and route a StringSelectMenuInteraction through handleInteraction
    state.vetoes.push({
      cupMatchId: 42,
      competitionId: 10,
      mode: "ban_first",
      venue: "discord",
      status: "in_progress",
      poolMaps: pool20,
      maxMaps: 3,
      coinTossWinnerSteamId: STEAM_P1,
      firstActorSteamId: STEAM_P1,
      secondActorSteamId: STEAM_P2,
      currentStepIndex: 0,
      stepsJson: [],
      pickedMaps: [],
      bannedMaps: [],
      discordChannelId: "ch_1",
      discordThreadId: null,
      discordMessageId: "msg_1",
      startedAt: new Date(),
      completedAt: null,
      updatedAt: new Date(),
    });

    const { ctx } = makeCtx(state);
    const editReply = vi.fn(async () => {});
    const selectInteraction = {
      isAutocomplete: () => false,
      isButton: () => false,
      isStringSelectMenu: () => true,
      isChatInputCommand: () => false,
      isRepliable: () => true,
      customId: "cup_veto_select:42:0",
      values: ["wfdm1"],
      user: { id: "d_p1" },
      deferReply: vi.fn(async () => {}),
      editReply,
      message: { edit: vi.fn(async () => {}) },
    } as unknown as StringSelectMenuInteraction;

    await handleInteraction(selectInteraction, ctx);
    expect(editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("wfdm1"),
      }),
    );
    expect(state.vetoes[0]?.bannedMaps).toEqual(["wfdm1"]);
  });

  it("executes /cup veto-reset for hosts and denies non-host participants", async () => {
    const state = makeState({
      vetoes: [
        {
          cupMatchId: 42,
          competitionId: 10,
          mode: "ban_first",
          venue: "discord",
          status: "in_progress",
          poolMaps: ["wfdm2", "wfdm5", "wfdm12"],
          maxMaps: 3,
          coinTossWinnerSteamId: STEAM_P1,
          firstActorSteamId: STEAM_P1,
          secondActorSteamId: STEAM_P2,
          currentStepIndex: 1,
          stepsJson: [
            {
              stepIndex: 0,
              action: "ban",
              actor: "A",
              actorSteamId: STEAM_P1,
              mapSlug: "wfdm2",
            },
          ],
          pickedMaps: [],
          bannedMaps: ["wfdm2"],
          discordChannelId: "ch_1",
          discordThreadId: "thread_42",
          discordMessageId: "card_1",
          startedAt: new Date(),
          completedAt: null,
          updatedAt: new Date(),
        },
      ],
    });
    const { ctx } = makeCtx(state);

    // Regular participant denied
    const denied = await executeCupVetoReset(ctx, {
      discordUserId: "d_p1",
      slug: "eu-winter-cup",
      matchKey: "GF-1",
    });
    expect(denied.ok).toBe(false);

    // Creator allowed -> resets back to pending
    const allowed = await executeCupVetoReset(ctx, {
      discordUserId: "d_creator",
      slug: "eu-winter-cup",
      matchKey: "gf-1",
    });
    expect(allowed.ok).toBe(true);
    expect(state.vetoes[0]?.status).toBe("pending");
    expect(state.vetoes[0]?.venue).toBeNull();
    expect(state.vetoes[0]?.bannedMaps).toEqual([]);
    expect(state.vetoes[0]?.pickedMaps).toEqual([]);
    expect(state.vetoes[0]?.discordThreadId).toBeNull();
  });
});

describe("Ceremonial DM announcements & retry button", () => {
  it("auto-provisions DM server on ceremonial_dm_started, posts to bound channels & DMs linked checked-in players", async () => {
    const now = new Date("2026-12-25T18:00:00Z");
    const state = makeState({
      dms: [
        {
          competitionId: 10,
          status: "pending",
          mapName: "wfdm2",
          timeLimitMin: 10,
          serverId: null,
          matchId: null,
          manualOverride: false,
          adminNote: null,
          serverProvisionedAt: null,
          startedAt: now,
          completedAt: null,
          notifiedAt: null,
          createdAt: now,
          updatedAt: now,
        },
      ],
    });
    state.comps[0]!.status = "ceremonial_dm";

    const { db, discord, workerClient } = makeCtx(state);
    const coordinator = new CompetitionCoordinator(
      db,
      discord.client,
      workerClient,
      { publicSiteUrl: "https://warforkranked.com" },
    );

    await coordinator.handleEvent({
      competitionType: "cup",
      eventType: "ceremonial_dm_started",
      competitionId: 10,
    });

    expect(workerClient.provisionCeremonialDm).toHaveBeenCalledTimes(1);
    expect(workerClient.provisionCeremonialDm).toHaveBeenCalledWith(
      expect.objectContaining({
        competitionId: 10,
        mapSlug: "wfdm2",
        timeLimitMin: 10,
      }),
    );
    expect(discord.sentChannels).toHaveLength(1);
    expect(discord.sentDms).toHaveLength(2);
    expect(state.dms[0]?.notifiedAt).not.toBeNull();
  });

  it("renders Retry DM Server Assign button when busy and handles cup_dm_retry:<id> button", async () => {
    const busyMsg = buildCeremonialDmStartMessage({
      competition: {
        id: 10,
        slug: "eu-winter-cup",
        title: "EU Winter Cup",
        superRegion: "eu",
        regions: ["eu-west"],
      },
      dm: { mapName: "wfdm2", timeLimitMin: 10 },
      determinesSeeding: true,
      server: null,
      serverWarning: "All servers busy",
      publicSiteUrl: "https://warforkranked.com",
    });

    const row = toJson<{
      components: Array<{ custom_id?: string; label?: string }>;
    }>(busyMsg.components![0]);
    expect(row.components[0]?.custom_id).toBe("cup_dm_retry:10");
    expect(row.components[0]?.label).toBe("Retry DM Server Assign");

    const now = new Date("2026-12-25T18:00:00Z");
    const state = makeState({
      dms: [
        {
          competitionId: 10,
          status: "pending",
          mapName: "wfdm2",
          timeLimitMin: 10,
          serverId: null,
          matchId: null,
          manualOverride: false,
          adminNote: null,
          serverProvisionedAt: null,
          startedAt: now,
          completedAt: null,
          notifiedAt: now,
          createdAt: now,
          updatedAt: now,
        },
      ],
    });
    state.comps[0]!.status = "ceremonial_dm";

    const retrySpy = vi.fn(async () => ({
      ok: true,
      server: {
        id: 7,
        slug: "eu-duel-1",
        name: "EU Duel #1",
        host: "198.51.100.7",
        udpPort: 44400,
        connectAddress: "198.51.100.7:44400",
      },
      mapSlug: "wfdm2",
    }));

    const { ctx } = makeCtx(state, {
      provisionCeremonialDmAndNotify: retrySpy,
    });

    // Bystander denied
    const bystanderEdit = vi.fn(async () => {});
    await handleCupButtonInteraction(
      {
        customId: "cup_dm_retry:10",
        user: { id: "d_bystander" },
        deferReply: vi.fn(async () => {}),
        editReply: bystanderEdit,
      } as unknown as ButtonInteraction,
      ctx,
    );
    expect(retrySpy).not.toHaveBeenCalled();

    // Checked-in player allowed
    const p1Edit = vi.fn(async () => {});
    await handleCupButtonInteraction(
      {
        customId: "cup_dm_retry:10",
        user: { id: "d_p1" },
        deferReply: vi.fn(async () => {}),
        editReply: p1Edit,
      } as unknown as ButtonInteraction,
      ctx,
    );
    expect(retrySpy).toHaveBeenCalledWith(10);
    expect(p1Edit).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("/connect 198.51.100.7:44400"),
      }),
    );
  });

  it("posts Ceremonial DM scoreboard embed on ceremonial_dm_completed", async () => {
    const now = new Date("2026-12-25T18:15:00Z");
    const state = makeState({
      dms: [
        {
          competitionId: 10,
          status: "completed",
          mapName: "wfdm2",
          timeLimitMin: 10,
          serverId: null,
          matchId: 901,
          manualOverride: false,
          adminNote: null,
          serverProvisionedAt: now,
          startedAt: now,
          completedAt: now,
          notifiedAt: now,
          createdAt: now,
          updatedAt: now,
        },
      ],
      dmResults: [
        {
          id: 1,
          competitionId: 10,
          steamId: STEAM_P1,
          placement: 1,
          score: 42,
          frags: 43,
          deaths: 12,
          suicides: 1,
          damageGiven: 6500,
          source: "auto_pulled",
        },
        {
          id: 2,
          competitionId: 10,
          steamId: STEAM_P2,
          placement: 2,
          score: 35,
          frags: 35,
          deaths: 18,
          suicides: 0,
          damageGiven: 5200,
          source: "auto_pulled",
        },
      ],
    });

    const { db, discord, workerClient } = makeCtx(state);
    const coordinator = new CompetitionCoordinator(
      db,
      discord.client,
      workerClient,
      { publicSiteUrl: "https://warforkranked.com" },
    );

    await coordinator.handleEvent({
      competitionType: "cup",
      eventType: "ceremonial_dm_completed",
      competitionId: 10,
    });

    expect(discord.sentChannels).toHaveLength(1);
    const sent = discord.sentChannels[0]!.payload as {
      embeds: unknown[];
      components: unknown[];
    };
    const embed = toJson<APIEmbed>(sent.embeds[0]);
    expect(embed.title).toContain("Ceremonial DM Results");
    expect(embed.description).toContain("🥇 **Alice** — **42** pts");
    expect(embed.description).toContain("🥈 **Bob** — **35** pts");

    const row = toJson<{ components: Array<{ label?: string; url?: string }> }>(
      sent.components[0],
    );
    expect(row.components.some((c) => c.url?.endsWith("/matches/901"))).toBe(
      true,
    );

    // Direct builder check
    const built = buildCeremonialDmCompletedMessage({
      competition: { slug: "eu-winter-cup", title: "EU Winter Cup" },
      dm: {
        mapName: "wfdm2",
        timeLimitMin: 10,
        matchId: 901,
        completedAt: now,
      },
      determinesSeeding: true,
      results: [
        {
          placement: 1,
          steamId: STEAM_P1,
          score: 42,
          frags: 43,
          deaths: 12,
          damageGiven: 6500,
          escapedDisplayName: "Alice",
        },
      ],
      publicSiteUrl: "https://warforkranked.com",
    });
    expect(built.allowedMentions).toEqual({ parse: [] });
  });
});
