import { describe, expect, it, vi } from "vitest";
import {
  PermissionFlagsBits,
  PermissionsBitField,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Client as DiscordClient,
} from "discord.js";
import {
  adminUsers,
  competitionAdmins,
  competitionDiscordChannels,
  competitions,
  cupMatches,
  cupRegistrations,
  cupSettings,
  discordLinks,
  playerBans,
  type Database,
} from "@warfork-ranked/db";
import { buildSlashCommandDefinitions } from "../src/commands/definitions.js";
import type { BotRuntimeContext } from "../src/handlers/context.js";
import {
  authorizeCupBindUnbind,
  authorizeCupProvision,
  authorizeCupRetryServer,
  executeCupBind,
  executeCupCheckIn,
  executeCupJoin,
  executeCupLeave,
  executeCupProvision,
  executeCupUnbind,
  handleCupButtonInteraction,
} from "../src/handlers/cupCommands.js";
import { handleInteraction } from "../src/handlers/interactions.js";

const STEAM_CREATOR = "76561198000000001";
const STEAM_COADMIN = "76561198000000002";
const STEAM_STAFF = "76561198000000003";
const STEAM_PLAYER = "76561198000000004";
const STEAM_BANNED = "76561198000000005";
const STEAM_PLAYER2 = "76561198000000006";

interface FakeCupDbState {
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
    bracketGeneratedAt: Date | null;
    updatedAt: Date;
  }>;
  registrations: Array<{
    id: number;
    competitionId: number;
    steamId: string;
    status: string;
    wasWaitlisted: boolean;
    seed: number | null;
    seedOrdinalSnapshot: number | null;
    seedRatingSnapshot: number | null;
    seedRegionSnapshot: string | null;
    registeredAt: Date;
    checkedInAt: Date | null;
    updatedAt: Date;
  }>;
  matches: Array<{
    id: number;
    competitionId: number;
    matchKey: string;
    stageLabel: string;
    bestOf: number;
    status: string;
    player1SteamId: string | null;
    player2SteamId: string | null;
    serverId: number | null;
    readyNotifiedAt: Date | null;
  }>;
  boundChannels: Array<{
    competitionId: number;
    channelId: string;
    discordServerId: string;
    boundByDiscordId: string;
    boundBySteamId: string;
  }>;
}

function makeBaseState(overrides: Partial<FakeCupDbState> = {}): FakeCupDbState {
  const now = new Date("2026-12-25T18:00:00Z");
  return {
    links: [
      { discordUserId: "d_creator", steamId: STEAM_CREATOR },
      { discordUserId: "d_coadmin", steamId: STEAM_COADMIN },
      { discordUserId: "d_staff", steamId: STEAM_STAFF },
      { discordUserId: "d_player", steamId: STEAM_PLAYER },
      { discordUserId: "d_banned", steamId: STEAM_BANNED },
      { discordUserId: "d_player2", steamId: STEAM_PLAYER2 },
    ],
    bans: [{ steamId: STEAM_BANNED }],
    admins: [{ steamId: STEAM_STAFF, role: "moderator", isActive: true }],
    coAdmins: [{ competitionId: 10, steamId: STEAM_COADMIN }],
    comps: [
      {
        id: 10,
        slug: "winter-cup-1",
        type: "cup",
        title: "Winter *Cup* @everyone",
        description: null,
        gametype: "duel",
        superRegion: "eu",
        regions: ["eu-west", "eu-east"],
        mappoolSlugs: ["wfdm2", "wfdm5"],
        startsAt: new Date("2026-12-26T18:00:00Z"),
        endsAt: null,
        status: "registration",
        createdBySteamId: STEAM_CREATOR,
        winnerSteamId: null,
        runnerUpSteamId: null,
        thirdPlaceSteamId: null,
        startedAt: null,
        completedAt: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
    settings: [
      {
        competitionId: 10,
        format: "single_elim",
        checkInOpensAt: new Date("2026-12-26T17:30:00Z"),
        checkInClosesAt: new Date("2026-12-26T18:00:00Z"),
        minPlayers: 2,
        maxPlayers: 2,
        seedingMode: "auto_ordinal",
        allowAnyMapAutoPull: false,
        hasThirdPlaceMatch: false,
        grandFinalMode: "bracket_reset",
        bestOfRulesJson: { defaultBestOf: 3 },
        autoProvisionServers: true,
        bracketGeneratedAt: null,
        updatedAt: now,
      },
    ],
    registrations: [],
    matches: [
      {
        id: 101,
        competitionId: 10,
        matchKey: "W1-1",
        stageLabel: "Semi-Final",
        bestOf: 3,
        status: "ready",
        player1SteamId: STEAM_PLAYER,
        player2SteamId: STEAM_PLAYER2,
        serverId: null,
        readyNotifiedAt: null,
      },
    ],
    boundChannels: [],
    ...overrides,
  };
}

/**
 * Lightweight Drizzle-compatible fake DB exercising table-level reads/writes
 * inside cupCommands.ts auth helpers and handlers.
 */
function createFakeCupDb(state: FakeCupDbState) {
  let nextRegId = 100;

  function extractQueryValues(whereClause: unknown): string[] {
    const out: string[] = [];
    const seen = new Set<unknown>();
    function walk(node: unknown): void {
      if (node === null || node === undefined || seen.has(node)) return;
      if (typeof node === "string" || typeof node === "number") {
        out.push(String(node));
        return;
      }
      if (typeof node !== "object") return;
      seen.add(node);
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }
      const obj = node as Record<string, unknown>;
      if ("value" in obj && (typeof obj.value === "string" || typeof obj.value === "number")) {
        out.push(String(obj.value));
      }
      if (Array.isArray(obj.queryChunks)) {
        for (const chunk of obj.queryChunks) walk(chunk);
      }
    }
    walk(whereClause);
    return out;
  }

  function queryRows(table: unknown, whereClause: unknown): unknown[] {
    const vals = extractQueryValues(whereClause);
    if (table === discordLinks) {
      return state.links.filter((l) => vals.includes(l.discordUserId));
    }
    if (table === playerBans) {
      return state.bans
        .filter((b) => vals.includes(b.steamId))
        .map((b, idx) => ({ id: idx + 1, steamId: b.steamId }));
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
      return state.comps.filter((c) => {
        const matchId = vals.includes(String(c.id));
        const matchSlug = vals.includes(c.slug);
        if (!matchId && !matchSlug) return false;
        if (vals.includes("draft") && c.status === "draft") {
          // Only exclude draft when ne(status, 'draft') is present — for simplicity,
          // let caller filter when needed via explicit status check in state
          return false;
        }
        return true;
      });
    }
    if (table === cupSettings) {
      return state.settings.filter((s) =>
        vals.includes(String(s.competitionId)),
      );
    }
    if (table === cupRegistrations) {
      if (vals.includes("registered") && vals.includes("checked_in")) {
        const mainCount = state.registrations.filter(
          (r) =>
            vals.includes(String(r.competitionId)) &&
            !r.wasWaitlisted &&
            (r.status === "registered" || r.status === "checked_in"),
        ).length;
        return [{ total: mainCount }];
      }
      return state.registrations.filter(
        (r) =>
          vals.includes(String(r.competitionId)) && vals.includes(r.steamId),
      );
    }
    if (table === cupMatches) {
      return state.matches.filter(
        (m) =>
          vals.includes(String(m.competitionId)) &&
          (vals.includes(String(m.id)) ||
            vals.includes(m.matchKey.toUpperCase())),
      );
    }
    if (table === competitionDiscordChannels) {
      return state.boundChannels.filter(
        (c) =>
          vals.includes(String(c.competitionId)) &&
          vals.includes(c.channelId),
      );
    }
    return [];
  }

  const dbLike = {
    execute: vi.fn(async () => ({ rows: [] })),
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn(dbLike),
    ),
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => ({
        where: vi.fn((whereClause: unknown) => {
          const rows = queryRows(table, whereClause);
          const result = Object.assign(Promise.resolve(rows), {
            limit: vi.fn(async (n: number) => rows.slice(0, n)),
          });
          return result;
        }),
      })),
    })),
    insert: vi.fn((table: unknown) => ({
      values: vi.fn((values: Record<string, unknown>) => {
        if (table === cupRegistrations) {
          const row = {
            id: nextRegId++,
            competitionId: Number(values.competitionId),
            steamId: String(values.steamId),
            status: String(values.status),
            wasWaitlisted: Boolean(values.wasWaitlisted),
            seed: null,
            seedOrdinalSnapshot: null,
            seedRatingSnapshot: null,
            seedRegionSnapshot: null,
            registeredAt: (values.registeredAt as Date) ?? new Date(),
            checkedInAt: null,
            updatedAt: (values.updatedAt as Date) ?? new Date(),
          };
          state.registrations.push(row);
          return Promise.resolve([row]);
        }
        if (table === competitionDiscordChannels) {
          const upsert = {
            competitionId: Number(values.competitionId),
            channelId: String(values.channelId),
            discordServerId: String(values.discordServerId),
            boundByDiscordId: String(values.boundByDiscordId),
            boundBySteamId: String(values.boundBySteamId),
          };
          return {
            onConflictDoUpdate: vi.fn(async () => {
              const idx = state.boundChannels.findIndex(
                (c) =>
                  c.competitionId === upsert.competitionId &&
                  c.channelId === upsert.channelId,
              );
              if (idx >= 0) {
                state.boundChannels[idx] = upsert;
              } else {
                state.boundChannels.push(upsert);
              }
            }),
          };
        }
        return Promise.resolve([]);
      }),
    })),
    update: vi.fn((table: unknown) => ({
      set: vi.fn((values: Record<string, unknown>) => ({
        where: vi.fn(async (whereClause: unknown) => {
          if (table === cupRegistrations) {
            const vals = extractQueryValues(whereClause);
            const target = state.registrations.find((r) =>
              vals.includes(String(r.id)),
            );
            if (target) {
              Object.assign(target, values);
            }
          }
        }),
      })),
    })),
    delete: vi.fn((table: unknown) => ({
      where: vi.fn((whereClause: unknown) => ({
        returning: vi.fn(async () => {
          if (table === competitionDiscordChannels) {
            const vals = extractQueryValues(whereClause);
            const before = state.boundChannels.length;
            state.boundChannels = state.boundChannels.filter(
              (c) =>
                !(
                  vals.includes(String(c.competitionId)) &&
                  vals.includes(c.channelId)
                ),
            );
            return before !== state.boundChannels.length
              ? [{ channelId: vals[1] ?? "ch_1" }]
              : [];
          }
          return [];
        }),
      })),
    })),
  };

  return dbLike as unknown as Database;
}

function createCtx(
  db: Database,
  overrides: Partial<BotRuntimeContext> = {},
): BotRuntimeContext {
  return {
    db,
    client: {} as DiscordClient,
    env: {
      webInternalBaseUrl: "http://127.0.0.1:4321",
      workerInternalBaseUrl: "http://127.0.0.1:4322",
      publicSiteUrl: "https://warforkranked.com",
      adminOwnerSteamIds: new Set<string>(),
      sweeperIntervalMs: 15_000,
      stickyDebounceMs: 2_000,
      healthFilePath: "/tmp/bot-healthy",
    },
    webClient: {} as BotRuntimeContext["webClient"],
    workerClient: {
      provisionServer: vi.fn(),
      rerollServer: vi.fn(),
      provisionCupMatchServer: vi.fn(),
    },
    stickyPanels: {
      scheduleRefreshForScopes: vi.fn(async () => {}),
    } as unknown as BotRuntimeContext["stickyPanels"],
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    ...overrides,
  };
}

describe("/cup slash command definitions", () => {
  it("registers /cup with all 10 subcommands and autocomplete enabled", () => {
    const defs = buildSlashCommandDefinitions();
    const cupDef = defs.find((d) => d.name === "cup");
    expect(cupDef).toBeDefined();

    const subNames = (cupDef?.options ?? []).map((o) => o.name);
    expect(subNames).toEqual([
      "list",
      "info",
      "join",
      "leave",
      "checkin",
      "bracket",
      "bind",
      "unbind",
      "provision",
      "veto-reset",
    ]);

    const provisionSub = (cupDef?.options ?? []).find(
      (o) => o.name === "provision",
    ) as { options?: Array<{ name: string; autocomplete?: boolean }> };
    expect(
      provisionSub.options?.find((o) => o.name === "cup")?.autocomplete,
    ).toBe(true);
    expect(
      provisionSub.options?.find((o) => o.name === "match_key")?.autocomplete,
    ).toBe(true);

    const vetoResetSub = (cupDef?.options ?? []).find(
      (o) => o.name === "veto-reset",
    ) as { options?: Array<{ name: string; autocomplete?: boolean }> };
    expect(
      vetoResetSub.options?.find((o) => o.name === "cup")?.autocomplete,
    ).toBe(true);
    expect(
      vetoResetSub.options?.find((o) => o.name === "match_key")?.autocomplete,
    ).toBe(true);
  });
});

describe("/cup join, leave, and checkin rules", () => {
  it("requires /link Steam binding and blocks active player_bans", async () => {
    const state = makeBaseState();
    const ctx = createCtx(createFakeCupDb(state));

    const unlinkedJoin = await executeCupJoin(ctx, {
      discordUserId: "d_unknown",
      slug: "winter-cup-1",
    });
    expect(unlinkedJoin.ok).toBe(false);
    expect(unlinkedJoin.replyText).toContain("/link");

    const bannedJoin = await executeCupJoin(ctx, {
      discordUserId: "d_banned",
      slug: "winter-cup-1",
    });
    expect(bannedJoin.ok).toBe(false);
    expect(bannedJoin.replyText).toMatch(/banned/i);

    const bannedCheckIn = await executeCupCheckIn(ctx, {
      discordUserId: "d_banned",
      slug: "winter-cup-1",
    });
    expect(bannedCheckIn.ok).toBe(false);
    expect(bannedCheckIn.replyText).toMatch(/banned/i);
  });

  it("enforces waitlist overflow when maxPlayers is reached and escapes cup titles", async () => {
    const state = makeBaseState({
      registrations: [
        {
          id: 1,
          competitionId: 10,
          steamId: STEAM_CREATOR,
          status: "registered",
          wasWaitlisted: false,
          seed: null,
          seedOrdinalSnapshot: null,
          seedRatingSnapshot: null,
          seedRegionSnapshot: null,
          registeredAt: new Date(),
          checkedInAt: null,
          updatedAt: new Date(),
        },
        {
          id: 2,
          competitionId: 10,
          steamId: STEAM_COADMIN,
          status: "registered",
          wasWaitlisted: false,
          seed: null,
          seedOrdinalSnapshot: null,
          seedRatingSnapshot: null,
          seedRegionSnapshot: null,
          registeredAt: new Date(),
          checkedInAt: null,
          updatedAt: new Date(),
        },
      ],
    });
    const ctx = createCtx(createFakeCupDb(state));

    const waitlisted = await executeCupJoin(ctx, {
      discordUserId: "d_player",
      slug: "winter-cup-1",
    });
    expect(waitlisted.ok).toBe(true);
    expect(waitlisted.replyText).toMatch(/waitlist/i);
    expect(waitlisted.replyText).toContain("\\*Cup\\*");
    expect(
      state.registrations.find((r) => r.steamId === STEAM_PLAYER),
    ).toMatchObject({ status: "waitlisted", wasWaitlisted: true });
  });

  it("allows registered and waitlisted check-in strictly during check_in window", async () => {
    const state = makeBaseState({
      registrations: [
        {
          id: 1,
          competitionId: 10,
          steamId: STEAM_PLAYER,
          status: "waitlisted",
          wasWaitlisted: true,
          seed: null,
          seedOrdinalSnapshot: null,
          seedRatingSnapshot: null,
          seedRegionSnapshot: null,
          registeredAt: new Date(),
          checkedInAt: null,
          updatedAt: new Date(),
        },
      ],
    });
    const ctx = createCtx(createFakeCupDb(state));

    // Closed during registration phase
    const early = await executeCupCheckIn(ctx, {
      discordUserId: "d_player",
      slug: "winter-cup-1",
    });
    expect(early.ok).toBe(false);
    expect(early.replyText).toMatch(/not currently open/i);

    // Open during check_in phase
    state.comps[0]!.status = "check_in";
    const ok = await executeCupCheckIn(ctx, {
      discordUserId: "d_player",
      slug: "winter-cup-1",
    });
    expect(ok.ok).toBe(true);
    expect(ok.replyText).toMatch(/waitlist/i);
    expect(state.registrations[0]!.status).toBe("checked_in");
    expect(state.registrations[0]!.checkedInAt).toBeInstanceOf(Date);
  });

  it("blocks join and leave once the bracket is generated", async () => {
    const state = makeBaseState({
      registrations: [
        {
          id: 1,
          competitionId: 10,
          steamId: STEAM_PLAYER,
          status: "checked_in",
          wasWaitlisted: false,
          seed: 1,
          seedOrdinalSnapshot: null,
          seedRatingSnapshot: null,
          seedRegionSnapshot: null,
          registeredAt: new Date(),
          checkedInAt: new Date(),
          updatedAt: new Date(),
        },
      ],
    });
    state.settings[0]!.bracketGeneratedAt = new Date();
    const ctx = createCtx(createFakeCupDb(state));

    const joinRes = await executeCupJoin(ctx, {
      discordUserId: "d_player2",
      slug: "winter-cup-1",
    });
    expect(joinRes.ok).toBe(false);
    expect(joinRes.replyText).toMatch(/locked/i);

    const leaveRes = await executeCupLeave(ctx, {
      discordUserId: "d_player",
      slug: "winter-cup-1",
    });
    expect(leaveRes.ok).toBe(false);
    expect(leaveRes.replyText).toMatch(/bracket/i);
  });
});

describe("/cup bind, unbind, provision, and retry_server authorization", () => {
  it("authorizes bind/unbind for creator, co-admins, linked staff, and Discord ManageChannels admins (not drafts)", async () => {
    const state = makeBaseState();
    const db = createFakeCupDb(state);
    const comp = state.comps[0]!;
    const managePerms = new PermissionsBitField([
      PermissionFlagsBits.ManageChannels,
    ]);
    const noPerms = new PermissionsBitField([]);

    // S7-01: /cup bind ALWAYS requires Discord ManageChannels in the target guild
    expect(
      (
        await authorizeCupBindUnbind(db, {
          discordUserId: "d_creator",
          competition: comp,
          memberPermissions: noPerms,
          ownerSteamIds: new Set(),
          action: "bind",
        })
      ).ok,
    ).toBe(false);

    // Creator/co-admin/staff WITH ManageChannels can bind (including drafts)
    expect(
      (
        await authorizeCupBindUnbind(db, {
          discordUserId: "d_creator",
          competition: { ...comp, status: "draft" },
          memberPermissions: managePerms,
          ownerSteamIds: new Set(),
          action: "bind",
        })
      ).ok,
    ).toBe(true);

    // Creator, co-admins, and staff can still unbind without ManageChannels
    expect(
      (
        await authorizeCupBindUnbind(db, {
          discordUserId: "d_creator",
          competition: comp,
          memberPermissions: noPerms,
          ownerSteamIds: new Set(),
          action: "unbind",
        })
      ).ok,
    ).toBe(true);

    expect(
      (
        await authorizeCupBindUnbind(db, {
          discordUserId: "d_coadmin",
          competition: comp,
          memberPermissions: noPerms,
          ownerSteamIds: new Set(),
          action: "unbind",
        })
      ).ok,
    ).toBe(true);

    expect(
      (
        await authorizeCupBindUnbind(db, {
          discordUserId: "d_staff",
          competition: comp,
          memberPermissions: noPerms,
          ownerSteamIds: new Set(),
          action: "unbind",
        })
      ).ok,
    ).toBe(true);

    // Unlinked Discord ManageChannels admin can bind non-draft cups
    const guildAdminAuth = await authorizeCupBindUnbind(db, {
      discordUserId: "d_unlinked_mod",
      competition: comp,
      memberPermissions: managePerms,
      ownerSteamIds: new Set(),
    });
    expect(guildAdminAuth).toEqual({
      ok: true,
      steamId: "",
      via: "discord_admin",
    });

    // Unlinked Discord ManageChannels admin CANNOT bind draft cups
    const draftAuth = await authorizeCupBindUnbind(db, {
      discordUserId: "d_unlinked_mod",
      competition: { ...comp, status: "draft" },
      memberPermissions: managePerms,
      ownerSteamIds: new Set(),
    });
    expect(draftAuth.ok).toBe(false);

    // Regular player denied
    expect(
      (
        await authorizeCupBindUnbind(db, {
          discordUserId: "d_player",
          competition: comp,
          memberPermissions: noPerms,
          ownerSteamIds: new Set(),
        })
      ).ok,
    ).toBe(false);

    // Actual bind + unbind round-trip persists and removes channel
    const ctx = createCtx(db);
    const bindRes = await executeCupBind(ctx, {
      discordUserId: "d_unlinked_mod",
      guildId: "g_1",
      channelId: "ch_1",
      slug: "winter-cup-1",
      memberPermissions: managePerms,
    });
    expect(bindRes.ok).toBe(true);
    expect(state.boundChannels).toHaveLength(1);
    expect(state.boundChannels[0]?.boundBySteamId).toBe("");

    const unbindRes = await executeCupUnbind(ctx, {
      discordUserId: "d_coadmin",
      guildId: "g_1",
      channelId: "ch_1",
      slug: "winter-cup-1",
      memberPermissions: noPerms,
    });
    expect(unbindRes.ok).toBe(true);
    expect(state.boundChannels).toHaveLength(0);
  });

  it("restricts /cup provision strictly to creator, co-admins, and linked staff (denies Discord-only ManageChannels)", async () => {
    const state = makeBaseState();
    const db = createFakeCupDb(state);
    const provisionSpy = vi.fn(async () => ({
      ok: true,
      server: {
        id: 5,
        slug: "eu-duel-1",
        name: "EU *Duel* #1",
        host: "198.51.100.5",
        udpPort: 44400,
        connectAddress: "198.51.100.5:44400",
      },
      mapSlug: "wfdm5",
    }));

    const ctx = createCtx(db, {
      competitionCoordinator: {
        handleEvent: vi.fn(),
        sweepPendingEvents: vi.fn(),
        provisionMatchAndNotify: provisionSpy,
      },
    });

    // Discord-only ManageChannels admin is NOT allowed to provision
    expect(
      (
        await authorizeCupProvision(db, {
          discordUserId: "d_unlinked_mod",
          competition: state.comps[0]!,
          ownerSteamIds: new Set(),
        })
      ).ok,
    ).toBe(false);

    const denied = await executeCupProvision(ctx, {
      discordUserId: "d_player",
      slug: "winter-cup-1",
      matchKey: "w1-1",
    });
    expect(denied.ok).toBe(false);
    expect(provisionSpy).not.toHaveBeenCalled();

    const bannedHost = await authorizeCupProvision(db, {
      discordUserId: "d_banned",
      competition: {
        id: 10,
        createdBySteamId: STEAM_BANNED,
      },
      ownerSteamIds: new Set(),
    });
    expect(bannedHost.ok).toBe(false);

    const ok = await executeCupProvision(ctx, {
      discordUserId: "d_staff",
      slug: "winter-cup-1",
      matchKey: "w1-1",
    });
    expect(ok.ok).toBe(true);
    expect(provisionSpy).toHaveBeenCalledWith(10, 101);
    expect(ok.replyText).toContain("EU \\*Duel\\* \\#1");
    expect(ok.replyText).toContain("/connect 198.51.100.5:44400");
    expect(ok.replyText).toContain("steam://connect/198.51.100.5:44400");
  });

  it("allows match participants and hosts to click Retry Server Assign, blocking bystanders", async () => {
    const state = makeBaseState();
    const db = createFakeCupDb(state);
    const provisionSpy = vi.fn(async () => ({
      ok: true,
      server: {
        id: 5,
        slug: "eu-duel-1",
        name: "EU Duel #1",
        host: "198.51.100.5",
        udpPort: 44400,
        connectAddress: "198.51.100.5:44400",
      },
      mapSlug: "wfdm2",
    }));
    const ctx = createCtx(db, {
      competitionCoordinator: {
        handleEvent: vi.fn(),
        sweepPendingEvents: vi.fn(),
        provisionMatchAndNotify: provisionSpy,
      },
    });

    expect(
      (
        await authorizeCupRetryServer(db, {
          discordUserId: "d_player",
          competition: state.comps[0]!,
          player1SteamId: STEAM_PLAYER,
          player2SteamId: STEAM_PLAYER2,
          ownerSteamIds: new Set(),
        })
      ).ok,
    ).toBe(true);

    // Bystander denied via button interaction
    const editReply = vi.fn(async () => {});
    const deferReply = vi.fn(async () => {});
    const btn = {
      type: 3,
      customId: "wfr:cup:retry_server:10:101",
      user: { id: "d_unknown" },
      deferReply,
      editReply,
      isAutocomplete: () => false,
      isButton: () => true,
      isChatInputCommand: () => false,
      isRepliable: () => true,
    } as unknown as ButtonInteraction;

    await handleInteraction(btn, ctx);
    expect(deferReply).toHaveBeenCalledTimes(1);
    expect(editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringMatching(/\/link/i),
        allowedMentions: { parse: [] },
      }),
    );
    expect(provisionSpy).not.toHaveBeenCalled();

    // Linked participant triggers retry cleanly
    const pBtn = {
      ...btn,
      user: { id: "d_player2" },
    } as unknown as ButtonInteraction;
    await handleCupButtonInteraction(pBtn, ctx);
    expect(provisionSpy).toHaveBeenCalledWith(10, 101);
  });

  it("routes /cup slash commands through handleInteraction cleanly", async () => {
    const state = makeBaseState();
    const ctx = createCtx(createFakeCupDb(state));
    const deferReply = vi.fn(async () => {});
    const editReply = vi.fn(async () => {});
    const interaction = {
      type: 2,
      commandName: "cup",
      guildId: "g_1",
      channelId: "ch_1",
      user: { id: "d_player" },
      memberPermissions: new PermissionsBitField([]),
      options: {
        getSubcommand: vi.fn(() => "join"),
        getString: vi.fn(() => "winter-cup-1"),
      },
      deferReply,
      editReply,
      isAutocomplete: () => false,
      isButton: () => false,
      isChatInputCommand: () => true,
      isRepliable: () => true,
    } as unknown as ChatInputCommandInteraction;

    await handleInteraction(interaction, ctx);
    expect(deferReply).toHaveBeenCalledTimes(1);
    expect(editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringMatching(/Registered/i),
        allowedMentions: { parse: [] },
      }),
    );
  });

  it("displays conditional Ceremonial DM player threshold in /cup info only when set", async () => {
    const runCupInfo = async (ceremonialDmMinPlayersGt: number | null) => {
      const state = makeBaseState();
      Object.assign(state.settings[0]!, {
        ceremonialDmEnabled: true,
        ceremonialDmDeterminesSeeding: true,
        ceremonialDmMap: "wfdm17",
        ceremonialDmTimeLimitMin: 12,
        ceremonialDmMinPlayersGt,
        vetoMode: "none",
        vetoVenue: "either",
      });
      const ctx = createCtx(createFakeCupDb(state));
      const deferReply = vi.fn(async () => {});
      const editReply = vi.fn(async (_payload?: unknown) => {});
      const interaction = {
        type: 2,
        commandName: "cup",
        guildId: "g_1",
        channelId: "ch_1",
        user: { id: "d_player" },
        memberPermissions: new PermissionsBitField([]),
        options: {
          getSubcommand: vi.fn(() => "info"),
          getString: vi.fn(() => "winter-cup-1"),
        },
        deferReply,
        editReply,
        isAutocomplete: () => false,
        isButton: () => false,
        isChatInputCommand: () => true,
        isRepliable: () => true,
      } as unknown as ChatInputCommandInteraction;

      await handleInteraction(interaction, ctx);
      const replyArg = (editReply.mock.calls[0]?.[0] ?? {}) as {
        embeds?: Array<{ toJSON(): { description?: string } }>;
      };
      return replyArg.embeds?.[0]?.toJSON().description ?? "";
    };

    const withThreshold = await runCupInfo(8);
    expect(withThreshold).toContain("`wfdm17`");
    expect(withThreshold).toContain("if > 8 players check in");

    const withoutThreshold = await runCupInfo(null);
    expect(withoutThreshold).toContain("`wfdm17`");
    expect(withoutThreshold).not.toContain("if >");
  });
});
