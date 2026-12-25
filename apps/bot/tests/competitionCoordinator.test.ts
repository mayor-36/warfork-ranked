import { describe, expect, it, vi } from "vitest";
import type { APIEmbed, Client as DiscordClient } from "discord.js";
import {
  competitionDiscordChannels,
  competitionEventDeliveries,
  competitions,
  cupMatches,
  cupMatchGames,
  cupRegistrations,
  cupSettings,
  discordLinks,
  type Database,
} from "@warfork-ranked/db";
import {
  buildCupCheckInOpenMessage,
  buildCupMatchReadyMessage,
  buildCupMatchResultMessage,
  buildCupPodiumMessage,
  CompetitionCoordinator,
  parseCompetitionEventPayload,
} from "../src/services/competitionCoordinator.js";
import { PickupSweeper } from "../src/services/sweeper.js";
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
        map.set(id, {
          steamId: id,
          displayName: id === "s1" ? "Alice" : id === "s2" ? "Bob" : "Carol",
          escapedDisplayName:
            id === "s1"
              ? "\\*Alice\\*"
              : id === "s2"
                ? "\\_Bob\\_"
                : "\\~Carol\\~",
          rconName: id === "s1" ? "Alice" : "Bob",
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

describe("parseCompetitionEventPayload", () => {
  it("parses valid cup event payloads including manualProvisionRequest", () => {
    expect(
      parseCompetitionEventPayload(
        JSON.stringify({
          competitionType: "cup",
          eventType: "match_ready",
          competitionId: 4,
          cupMatchId: 19,
          manualProvisionRequest: true,
        }),
      ),
    ).toEqual({
      competitionType: "cup",
      eventType: "match_ready",
      competitionId: 4,
      cupMatchId: 19,
      manualProvisionRequest: true,
    });

    expect(
      parseCompetitionEventPayload(
        JSON.stringify({
          competitionType: "cup",
          eventType: "check_in_opened",
          competitionId: 4,
        }),
      ),
    ).toEqual({
      competitionType: "cup",
      eventType: "check_in_opened",
      competitionId: 4,
    });
  });

  it("rejects malformed or unsupported payloads", () => {
    expect(parseCompetitionEventPayload(undefined)).toBeNull();
    expect(parseCompetitionEventPayload("{bad")).toBeNull();
    expect(
      parseCompetitionEventPayload(
        JSON.stringify({
          competitionType: "ladder",
          eventType: "match_ready",
          competitionId: 4,
        }),
      ),
    ).toBeNull();
    expect(
      parseCompetitionEventPayload(
        JSON.stringify({
          competitionType: "cup",
          eventType: "unknown_event",
          competitionId: 4,
        }),
      ),
    ).toBeNull();
    expect(
      parseCompetitionEventPayload(
        JSON.stringify({
          competitionType: "cup",
          eventType: "match_ready",
          competitionId: 0,
        }),
      ),
    ).toBeNull();
  });
});

describe("Competition embed escaping & safe allowedMentions", () => {
  it("escapes markdown and sets strict allowedMentions on Match-Ready embeds", () => {
    const msg = buildCupMatchReadyMessage({
      competition: {
        id: 10,
        slug: "eu-winter-cup",
        title: "^1Winter *Cup* @everyone [evil](https://x)",
        superRegion: "eu",
        regions: ["eu-west", "eu-east"],
      },
      cupMatch: {
        id: 42,
        matchKey: "GF-1",
        stageLabel: "Grand _Final_ @here",
        bestOf: 5,
      },
      player1: {
        steamId: "s1",
        seed: 1,
        escapedDisplayName: "\\*Alice\\*",
        discordUserId: "111",
      },
      player2: {
        steamId: "s2",
        seed: 2,
        escapedDisplayName: "\\_Bob\\_",
        discordUserId: null,
      },
      server: {
        id: 7,
        slug: "eu-duel-1",
        name: "EU *Duel* #1",
        host: "198.51.100.7",
        udpPort: 44400,
        connectAddress: "198.51.100.7:44400",
      },
      mapSlug: "wfdm12",
      serverWarning: "pool _delayed_",
      publicSiteUrl: "https://warforkranked.com",
      includePings: true,
    });

    expect(msg.allowedMentions).toEqual({
      parse: [],
      users: ["111"],
    });
    expect(msg.content).toContain("<@111>");
    expect(msg.content).not.toContain("<@null>");
    expect(msg.content).toContain("\\*Cup\\*");
    expect(msg.content).toContain("Grand \\_Final\\_");
    expect(msg.content).not.toContain("^1Winter");

    const embed = toJson<APIEmbed>(msg.embeds![0]);
    expect(embed.title).toContain("\\*Cup\\*");
    expect(embed.fields?.[0]?.value).toContain("EU \\*Duel\\* \\#1");
    expect(embed.fields?.[0]?.value).toContain("/connect 198.51.100.7:44400");
    expect(embed.fields?.[0]?.value).toContain(
      "steam://connect/198.51.100.7:44400",
    );
    expect(embed.fields?.[0]?.value).toContain("pool \\_delayed\\_");

    // Server assigned => no Retry Server Assign button, only View Bracket link
    const row = toJson<{ components: Array<{ label: string; custom_id?: string }> }>(
      msg.components![0],
    );
    expect(row.components).toHaveLength(1);
    expect(row.components[0]?.label).toBe("View Bracket");
  });

  it("includes Retry Server Assign button when no server is assigned and suppresses pings when includePings=false", () => {
    const msg = buildCupMatchReadyMessage({
      competition: {
        id: 10,
        slug: "eu-winter-cup",
        title: "EU Winter Cup",
        superRegion: "eu",
        regions: ["eu-west"],
      },
      cupMatch: {
        id: 42,
        matchKey: "W1-1",
        stageLabel: "Semi-Final",
        bestOf: 3,
      },
      player1: {
        steamId: "s1",
        seed: 1,
        escapedDisplayName: "Alice",
        discordUserId: "111",
      },
      player2: {
        steamId: "s2",
        seed: 2,
        escapedDisplayName: "Bob",
        discordUserId: "222",
      },
      server: null,
      serverWarning: "All servers *busy*",
      publicSiteUrl: "https://warforkranked.com",
      includePings: false,
    });

    expect(msg.allowedMentions).toEqual({ parse: [], users: [] });
    expect(msg.content).toBeUndefined();

    const row = toJson<{ components: Array<{ label: string; custom_id?: string }> }>(
      msg.components![0],
    );
    expect(row.components[0]?.custom_id).toBe("wfr:cup:retry_server:10:42");
    expect(row.components[0]?.label).toBe("Retry Server Assign");

    const embed = toJson<APIEmbed>(msg.embeds![0]);
    expect(embed.fields?.[0]?.value).toContain("All servers \\*busy\\*");
  });

  it("renders safe Check-In, Match Result, and Champion Podium embeds with NO_MENTIONS", () => {
    const checkIn = buildCupCheckInOpenMessage({
      competition: {
        id: 10,
        slug: "eu-winter-cup",
        title: "Winter *Cup*",
        superRegion: "eu",
        regions: ["eu-west"],
        startsAt: new Date("2026-12-26T18:00:00Z"),
      },
      settings: {
        checkInClosesAt: new Date("2026-12-26T17:55:00Z"),
        minPlayers: 4,
        maxPlayers: 16,
      },
      counts: { mainCount: 8, waitlistCount: 2, checkedInCount: 5 },
      publicSiteUrl: "https://warforkranked.com",
    });
    expect(checkIn.allowedMentions).toEqual({ parse: [] });
    const ciEmbed = toJson<APIEmbed>(checkIn.embeds![0]);
    expect(ciEmbed.title).toContain("\\*Cup\\*");
    expect(ciEmbed.description).toContain("2 waitlisted");

    const result = buildCupMatchResultMessage({
      competition: { slug: "eu-winter-cup", title: "Winter *Cup*" },
      cupMatch: {
        matchKey: "GF-1",
        stageLabel: "Grand Final",
        bestOf: 3,
        player1SteamId: "s1",
        player1Wins: 2,
        player2SteamId: "s2",
        player2Wins: 1,
        winnerSteamId: "s1",
        isWalkover: false,
        completedAt: new Date("2026-12-26T20:00:00Z"),
      },
      player1EscapedName: "\\*Alice\\*",
      player2EscapedName: "\\_Bob\\_",
      games: [
        {
          gameNumber: 1,
          mapName: "wfdm2",
          player1Score: 15,
          player2Score: 10,
          winnerSteamId: "s1",
          forfeit: false,
          matchId: 501,
        },
      ],
      publicSiteUrl: "https://warforkranked.com",
    });
    expect(result.allowedMentions).toEqual({ parse: [] });
    const resEmbed = toJson<APIEmbed>(result.embeds![0]);
    expect(resEmbed.description).toContain("\\*Alice\\*");
    expect(resEmbed.fields?.[0]?.value).toContain("/matches/501");

    const podium = buildCupPodiumMessage({
      competition: {
        slug: "eu-winter-cup",
        title: "Winter *Cup*",
        superRegion: "eu",
        regions: ["eu-west"],
        completedAt: new Date("2026-12-26T21:00:00Z"),
      },
      format: "double_elim",
      winnerEscapedName: "\\*Alice\\*",
      runnerUpEscapedName: "\\_Bob\\_",
      thirdPlaceEscapedName: "\\~Carol\\~",
      participantCount: 8,
      publicSiteUrl: "https://warforkranked.com",
    });
    expect(podium.allowedMentions).toEqual({ parse: [] });
    const podEmbed = toJson<APIEmbed>(podium.embeds![0]);
    expect(podEmbed.description).toContain("Champion:** \\*Alice\\*");
    expect(podEmbed.description).toContain("Runner-Up:** \\_Bob\\_");
    expect(podEmbed.description).toContain("3rd Place:** \\~Carol\\~");
  });
});

describe("CompetitionCoordinator idempotency, closed DMs, auto-provision & podium", () => {
  function createCoordinatorHarness(opts: {
    autoProvisionServers?: boolean;
    closedDmUserId?: string;
    transientFailChannelId?: string;
  }) {
    const deliveries = new Set<string>();
    const channelSends: Array<{ channelId: string; payload: unknown }> = [];
    const dmSends: Array<{ userId: string; payload: unknown }> = [];

    const comp = {
      id: 10,
      slug: "eu-winter-cup",
      type: "cup",
      title: "EU Winter Cup",
      superRegion: "eu",
      regions: ["eu-west"],
      mappoolSlugs: ["wfdm2", "wfdm5"],
      startsAt: new Date("2026-12-26T18:00:00Z"),
      status: "in_progress",
      winnerSteamId: "s1",
      runnerUpSteamId: "s2",
      thirdPlaceSteamId: "s3",
      completedAt: new Date("2026-12-26T21:00:00Z"),
    };
    const settings = {
      competitionId: 10,
      format: "single_elim",
      checkInOpensAt: new Date("2026-12-26T17:30:00Z"),
      checkInClosesAt: new Date("2026-12-26T18:00:00Z"),
      minPlayers: 4,
      maxPlayers: 16,
      autoProvisionServers: opts.autoProvisionServers ?? true,
    };
    const match = {
      id: 42,
      competitionId: 10,
      matchKey: "W1-1",
      stageLabel: "Semi-Final",
      bestOf: 3,
      status: "ready",
      player1SteamId: "s1",
      player1Seed: 1,
      player1Wins: 0,
      player2SteamId: "s2",
      player2Seed: 2,
      player2Wins: 0,
      winnerSteamId: null as string | null,
      isWalkover: false,
      serverId: null as number | null,
      readyNotifiedAt: null as Date | null,
      resultNotifiedAt: null as Date | null,
      completedAt: null as Date | null,
    };
    const games = [
      {
        gameNumber: 1,
        mapName: "wfdm2",
        player1Score: 12,
        player2Score: 7,
        winnerSteamId: "s1",
        forfeit: false,
        matchId: 901,
      },
    ];
    const regs = [
      { steamId: "s1", status: "registered", wasWaitlisted: false },
      { steamId: "s2", status: "waitlisted", wasWaitlisted: true },
    ];
    const links = [
      { steamId: "s1", discordUserId: "u1" },
      { steamId: "s2", discordUserId: "u2" },
    ];
    const bound = [{ channelId: "ch_1" }, { channelId: "ch_2" }];

    const db = {
      select: vi.fn(() => ({
        from: vi.fn((table: unknown) => {
          const resolveRows = () => {
            if (table === competitions) return [comp];
            if (table === cupSettings) return [settings];
            if (table === cupMatches) return [match];
            if (table === cupMatchGames) return games;
            if (table === cupRegistrations) return regs;
            if (table === discordLinks) return links;
            if (table === competitionDiscordChannels) return bound;
            if (table === competitionEventDeliveries) return [];
            return [];
          };
          const chain = {
            where: vi.fn(() => {
              const rows = resolveRows();
              return Object.assign(Promise.resolve(rows), {
                limit: vi.fn(async (n: number) => rows.slice(0, n)),
                orderBy: vi.fn(async () => rows),
              });
            }),
            orderBy: vi.fn(async () => resolveRows()),
          };
          return chain;
        }),
      })),
      insert: vi.fn((table: unknown) => ({
        values: vi.fn((v: { competitionId: number; eventKey: string; channelId: string }) => ({
          onConflictDoNothing: vi.fn(() => ({
            returning: vi.fn(async () => {
              if (table !== competitionEventDeliveries) return [];
              const key = `${v.competitionId}:${v.eventKey}:${v.channelId}`;
              if (deliveries.has(key)) return [];
              deliveries.add(key);
              return [{ channelId: v.channelId }];
            }),
          })),
        })),
      })),
      delete: vi.fn((table: unknown) => ({
        where: vi.fn(async () => {
          // Only transient fail channel triggers release in this test harness
          if (table === competitionEventDeliveries && opts.transientFailChannelId) {
            for (const key of Array.from(deliveries)) {
              if (key.endsWith(`:${opts.transientFailChannelId}`)) {
                deliveries.delete(key);
              }
            }
          }
        }),
      })),
      update: vi.fn((table: unknown) => ({
        set: vi.fn((vals: Record<string, unknown>) => ({
          where: vi.fn(async () => {
            if (table === cupMatches) {
              Object.assign(match, vals);
            }
          }),
        })),
      })),
    } as unknown as Database;

    let failOnce = Boolean(opts.transientFailChannelId);
    const discordClient = {
      channels: {
        fetch: vi.fn(async (channelId: string) => ({
          send: vi.fn(async (payload: unknown) => {
            if (failOnce && channelId === opts.transientFailChannelId) {
              failOnce = false;
              throw new Error("Discord 503 transient");
            }
            channelSends.push({ channelId, payload });
          }),
        })),
      },
      users: {
        fetch: vi.fn(async (userId: string) => ({
          send: vi.fn(async (payload: unknown) => {
            if (userId === opts.closedDmUserId) {
              const err = new Error("Cannot send messages to this user") as Error & {
                code: number;
              };
              err.code = 50007;
              throw err;
            }
            dmSends.push({ userId, payload });
          }),
        })),
      },
    } as unknown as DiscordClient;

    const workerClient: WorkerBotClient = {
      provisionServer: vi.fn(),
      rerollServer: vi.fn(),
      provisionCupMatchServer: vi.fn(async () => ({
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
        mapSlug: "wfdm2",
      })),
    };

    const coordinator = new CompetitionCoordinator(db, discordClient, workerClient, {
      publicSiteUrl: "https://warforkranked.com",
    });

    return {
      comp,
      match,
      deliveries,
      channelSends,
      dmSends,
      workerClient,
      coordinator,
    };
  }

  it("auto-provisions server, mentions linked players safely, ignores closed DMs (50007), and is idempotent", async () => {
    const h = createCoordinatorHarness({
      autoProvisionServers: true,
      closedDmUserId: "u2",
    });

    await h.coordinator.notifyMatchReady(10, 42);

    expect(h.workerClient.provisionCupMatchServer).toHaveBeenCalledTimes(1);
    expect(h.channelSends).toHaveLength(2);
    expect(h.dmSends).toHaveLength(1);
    expect(h.dmSends[0]?.userId).toBe("u1");
    expect(h.match.readyNotifiedAt).toBeInstanceOf(Date);
    expect(h.deliveries.has("10:match_ready:42:dm:u2")).toBe(true);

    // Second call is strictly idempotent (no duplicate sends or worker calls)
    await h.coordinator.notifyMatchReady(10, 42);
    expect(h.workerClient.provisionCupMatchServer).toHaveBeenCalledTimes(1);
    expect(h.channelSends).toHaveLength(2);
    expect(h.dmSends).toHaveLength(1);
  });

  it("releases transient channel failures so retry delivers without duplicating succeeded channels", async () => {
    const h = createCoordinatorHarness({
      autoProvisionServers: false,
      transientFailChannelId: "ch_2",
    });

    await h.coordinator.notifyMatchReady(10, 42);
    expect(h.channelSends.map((s) => s.channelId)).toEqual(["ch_1"]);
    expect(h.match.readyNotifiedAt).toBeNull();

    // Retry sends only to ch_2 and now marks readyNotifiedAt
    await h.coordinator.notifyMatchReady(10, 42);
    expect(h.channelSends.map((s) => s.channelId)).toEqual(["ch_1", "ch_2"]);
    expect(h.match.readyNotifiedAt).toBeInstanceOf(Date);
  });

  it("handles manualProvisionRequest even after ready_notified_at is already set", async () => {
    const h = createCoordinatorHarness({ autoProvisionServers: false });
    h.match.readyNotifiedAt = new Date("2026-12-26T18:05:00Z");

    await h.coordinator.handleEvent({
      competitionType: "cup",
      eventType: "match_ready",
      competitionId: 10,
      cupMatchId: 42,
      manualProvisionRequest: true,
    });

    expect(h.workerClient.provisionCupMatchServer).toHaveBeenCalledTimes(1);
    expect(h.channelSends).toHaveLength(2);
    expect(h.deliveries.has("10:match_server:42:7:ch_1")).toBe(true);
  });

  it("posts check-in open reminders (registered + waitlisted DMs), match results, and podium idempotently", async () => {
    const h = createCoordinatorHarness({
      autoProvisionServers: false,
      closedDmUserId: "u2",
    });
    h.comp.status = "check_in";
    await h.coordinator.notifyCheckInOpened(10);
    expect(h.channelSends).toHaveLength(2);
    expect(h.dmSends).toHaveLength(1);
    expect(h.dmSends[0]?.userId).toBe("u1");

    // Re-running check-in reminder skips already delivered channels/DMs
    await h.coordinator.notifyCheckInOpened(10);
    expect(h.channelSends).toHaveLength(2);

    // Match completed posts result and sets resultNotifiedAt
    h.match.status = "completed";
    h.match.player1Wins = 2;
    h.match.player2Wins = 1;
    h.match.winnerSteamId = "s1";
    await h.coordinator.notifyMatchCompleted(10, 42);
    expect(h.channelSends).toHaveLength(4);
    expect(h.match.resultNotifiedAt).toBeInstanceOf(Date);

    // Competition completed posts Champion podium once per bound channel
    h.comp.status = "completed";
    await h.coordinator.notifyCompetitionCompleted(10);
    expect(h.channelSends).toHaveLength(6);
    await h.coordinator.notifyCompetitionCompleted(10);
    expect(h.channelSends).toHaveLength(6);
  });

  it("invokes competition sweep callback from PickupSweeper.tick()", async () => {
    const sweepFn = vi.fn(async () => {});
    const mockDb = {
      transaction: vi.fn(async () => ({
        expiredQueueCount: 0,
        timedOutCheckIns: [],
        expiredActivePickups: [],
        affectedScopes: [],
      })),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => Promise.resolve([])),
        })),
      })),
      delete: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn(async () => []),
        })),
      })),
    } as unknown as Database;

    const sweeper = new PickupSweeper(
      mockDb,
      {} as DiscordClient,
      { scheduleRefreshForScopes: vi.fn(async () => {}) } as never,
      15_000,
      {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
      undefined,
      sweepFn,
    );

    await sweeper.tick();
    expect(sweepFn).toHaveBeenCalledTimes(1);
  });
});
