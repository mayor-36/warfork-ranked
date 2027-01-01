import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@warfork-ranked/db";
import { createDefaultCupBestOfRules } from "@warfork-ranked/shared";

vi.mock("astro:middleware", () => ({
  defineMiddleware: <T>(fn: T) => fn,
}));

const authMockState = {
  adminSession: null as null | {
    steamId: string;
    role: "moderator" | "operator" | "owner";
    label: string | null;
    csrfToken: string;
    tokenHash: string;
    expiresAt: Date;
  },
  playerSession: null as null | {
    steamId: string;
    csrfToken: string;
    tokenHash: string;
    expiresAt: Date;
  },
  hasPlayerCookie: false,
  playerDb: null as unknown as Database,
  adminDb: null as unknown as Database,
  banned: false,
};

vi.mock("../src/lib/db.js", () => ({
  getDb: () => authMockState.playerDb,
  getAdminDb: () => authMockState.adminDb,
  getPlayerDb: () => authMockState.playerDb,
  withPlayerScope: async (
    _db: unknown,
    _steamId: string,
    fn: (tx: Database) => Promise<unknown>,
  ) => fn(authMockState.playerDb),
}));

vi.mock("../src/lib/admin/session.js", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/admin/session.js")>(
    "../src/lib/admin/session.js",
  );
  const { hasPermission } = await vi.importActual<typeof import("@warfork-ranked/shared")>(
    "@warfork-ranked/shared",
  );
  const { getWebEnv } = await vi.importActual<typeof import("../src/lib/env.js")>(
    "../src/lib/env.js",
  );
  return {
    ...actual,
    resolveAdminSession: async () => authMockState.adminSession,
    requireAdminAuth: async (_ctx: unknown, permission = "admin:read") => {
      const env = getWebEnv();
      const session = authMockState.adminSession;
      if (!session) {
        return {
          ok: false as const,
          status: 401 as const,
          reason: "Authentication required.",
          session: null,
          db: authMockState.adminDb,
          env,
        };
      }
      if (!hasPermission(session.role, permission as never)) {
        return {
          ok: false as const,
          status: 403 as const,
          reason: "Forbidden.",
          session,
          db: authMockState.adminDb,
          env,
        };
      }
      return {
        ok: true as const,
        session,
        db: authMockState.adminDb,
        env,
      };
    },
  };
});

vi.mock("../src/lib/playerSession.js", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/playerSession.js")>(
    "../src/lib/playerSession.js",
  );
  return {
    ...actual,
    hasPlayerSessionCookie: () => authMockState.hasPlayerCookie,
    resolvePlayerSession: async () => authMockState.playerSession,
  };
});

vi.mock("../src/lib/playerProfileHelpers.js", () => ({
  getActivePlayerBan: async () =>
    authMockState.banned ? { expiresAt: null } : null,
}));

const {
  authorizeCompetitionManage,
  authorizeHostConsole,
  redirectManage,
  verifyManageFormCsrf,
} = await import("../src/lib/competitions/manageAuth.js");

const {
  applyAutoSeedsOp,
  applyCeremonialDmResultOp,
  applyCeremonialDmSeedsOp,
  applyCupMatchResultOp,
  applyManualSeedsOp,
  cancelCupVodRenderOp,
  computeCeremonialDmSeedPreviewOp,
  createCupCompetitionOp,
  enqueueCupVodRenderOp,
  manageCoAdminOp,
  manageRosterOp,
  overrideMatchVetoOp,
  parseBestOfRulesFromForm,
  requestCeremonialDmProvisionOp,
  requestMatchServerProvisionOp,
  resetMatchVetoOp,
  startCeremonialDmOp,
  transitionCupLifecycleOp,
  updateCupSettingsOp,
  updateMatchBestOfOp,
  updateMatchExternalVodUrlOp,
} = await import("../src/lib/competitions/cupManageOps.js");

const {
  buildServerMapsCatalog,
  resolveGroupedDmMapChoices,
} = await import("../src/lib/competitions/manageQueries.js");

const { GET: getManageVods } = await import(
  "../src/pages/competitions/[slug]/manage/vods.js"
);
const { GET: getManagePlayers } = await import(
  "../src/pages/competitions/[slug]/manage/players.js"
);
const { GET: getAdminCompPlayers } = await import(
  "../src/pages/admin/competitions/players.js"
);
const { onRequest } = await import("../src/middleware.js");

type MiddlewareHandler = (
  context: {
    request: Request;
    url: URL;
    clientAddress?: string;
  },
  next: () => Promise<Response>,
) => Promise<Response>;

const runMiddleware = onRequest as unknown as MiddlewareHandler;
const WEB_ROOT = resolve(import.meta.dirname, "..");

const SITE = "https://warforkranked.com";
const STAFF_ID = "76561198000000001";
const HOST_ID = "76561198000000010";
const OTHER_HOST_ID = "76561198000000020";
const COADMIN_ID = "76561198000000030";
const PLAYER_ID = "76561198000000040";
const P1 = "76561198000000101";
const P2 = "76561198000000102";
const P3 = "76561198000000103";
const P4 = "76561198000000104";

function makeScriptedDb(selectResults: unknown[]) {
  let selectIdx = 0;
  const inserts: Array<{ table: unknown; values: unknown }> = [];
  const updates: Array<{ table: unknown; values: unknown }> = [];
  const deletes: Array<{ table: unknown }> = [];
  const executedSql: unknown[] = [];

  const makeSelectChain = () => {
    const result = selectIdx < selectResults.length ? selectResults[selectIdx] : [];
    selectIdx++;
    const resolved = Promise.resolve(result);
    const chain: Record<string, unknown> = {};
    for (const method of ["from", "where", "limit", "orderBy", "groupBy", "leftJoin", "innerJoin"]) {
      chain[method] = () => chain;
    }
    chain.then = (
      onFulfilled?: (v: unknown) => unknown,
      onRejected?: (e: unknown) => unknown,
    ) => resolved.then(onFulfilled, onRejected);
    return chain;
  };

  let nextInsertId = 100;

  const db = {
    select: () => makeSelectChain(),
    execute: async (query: unknown) => {
      executedSql.push(query);
      return undefined;
    },
    transaction: async (fn: (tx: Database) => Promise<unknown>) => fn(db as unknown as Database),
    insert: (table: unknown) => ({
      values: (values: unknown) => {
        inserts.push({ table, values });
        const rows = Array.isArray(values)
          ? values.map((v, i) => ({
              id: nextInsertId + i,
              matchKey: (v as { matchKey?: string }).matchKey ?? "",
              status: (v as { status?: string }).status ?? "pending",
              slug: (v as { slug?: string }).slug ?? "",
            }))
          : [
              {
                id: nextInsertId,
                slug: (values as { slug?: string }).slug ?? "",
                matchKey: (values as { matchKey?: string }).matchKey ?? "",
                status: (values as { status?: string }).status ?? "draft",
              },
            ];
        nextInsertId += rows.length;
        const p = Promise.resolve(rows);
        return {
          returning: () => p,
          onConflictDoNothing: async () => undefined,
          onConflictDoUpdate: async () => undefined,
          then: (
            onFulfilled?: (v: unknown) => unknown,
            onRejected?: (e: unknown) => unknown,
          ) => p.then(onFulfilled, onRejected),
        };
      },
    }),
    update: (table: unknown) => ({
      set: (values: unknown) => {
        updates.push({ table, values });
        const p = Promise.resolve([{ id: 1 }]);
        return {
          where: () => ({
            returning: () => p,
            then: (
              onFulfilled?: (v: unknown) => unknown,
              onRejected?: (e: unknown) => unknown,
            ) => p.then(onFulfilled, onRejected),
          }),
        };
      },
    }),
    delete: (table: unknown) => ({
      where: () => {
        deletes.push({ table });
        return Promise.resolve(undefined);
      },
    }),
  } as unknown as Database;

  return { db, inserts, updates, deletes, executedSql };
}

function makeFormData(entries: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(entries)) {
    fd.set(k, v);
  }
  return fd;
}

describe("Chunk 6: 4-tier authorization matrix", () => {
  beforeEach(() => {
    process.env.PUBLIC_SITE_URL = SITE;
    authMockState.adminSession = null;
    authMockState.playerSession = null;
    authMockState.hasPlayerCookie = false;
    authMockState.banned = false;
    authMockState.adminDb = makeScriptedDb([]).db;
    authMockState.playerDb = makeScriptedDb([]).db;
  });

  it("denies unauthenticated visitors with 401 on host console, cup manage, VOD poll, and admin player search", async () => {
    const hostRes = await authorizeHostConsole({
      request: new Request(`${SITE}/competitions/manage`),
    });
    expect(hostRes.ok).toBe(false);
    if (!hostRes.ok) expect(hostRes.status).toBe(401);

    const compRes = await authorizeCompetitionManage({
      request: new Request(`${SITE}/competitions/winter-eu-1/manage`),
      params: { slug: "winter-eu-1" },
    });
    expect(compRes.ok).toBe(false);
    if (!compRes.ok) expect(compRes.status).toBe(401);

    const vodRes = await getManageVods({
      request: new Request(`${SITE}/competitions/winter-eu-1/manage/vods`),
      params: { slug: "winter-eu-1" },
    } as never);
    expect(vodRes.status).toBe(401);

    const searchRes = await getAdminCompPlayers({
      request: new Request(`${SITE}/admin/competitions/players?q=alpha`),
      url: new URL(`${SITE}/admin/competitions/players?q=alpha`),
    } as never);
    expect(searchRes.status).toBe(401);
  });

  it("denies non-host players with 403 on /competitions/manage and unrelated cups", async () => {
    authMockState.hasPlayerCookie = true;
    authMockState.playerSession = {
      steamId: PLAYER_ID,
      csrfToken: "player-csrf",
      tokenHash: "h",
      expiresAt: new Date(Date.now() + 60_000),
    };
    authMockState.playerDb = makeScriptedDb([
      [], // no competition_host_permissions row
    ]).db;

    const hostRes = await authorizeHostConsole({
      request: new Request(`${SITE}/competitions/manage`),
    });
    expect(hostRes.ok).toBe(false);
    if (!hostRes.ok) expect(hostRes.status).toBe(403);

    authMockState.playerDb = makeScriptedDb([
      [{
        id: 10,
        slug: "winter-eu-1",
        type: "cup",
        title: "Winter EU",
        description: null,
        gametype: "duel",
        superRegion: "eu",
        regions: ["eu-west"],
        mappoolSlugs: ["wfdm2"],
        startsAt: new Date(),
        endsAt: null,
        status: "registration",
        createdBySteamId: HOST_ID,
        winnerSteamId: null,
        runnerUpSteamId: null,
        thirdPlaceSteamId: null,
        startedAt: null,
        completedAt: null,
      }],
      [], // not in competition_admins
    ]).db;

    const compRes = await authorizeCompetitionManage({
      request: new Request(`${SITE}/competitions/winter-eu-1/manage`),
      params: { slug: "winter-eu-1" },
    });
    expect(compRes.ok).toBe(false);
    if (!compRes.ok) expect(compRes.status).toBe(403);
  });

  it("allows host with active permission on /competitions/manage and own cup, denies disabled host and other host's cup", async () => {
    authMockState.hasPlayerCookie = true;
    authMockState.playerSession = {
      steamId: HOST_ID,
      csrfToken: "host-csrf",
      tokenHash: "h",
      expiresAt: new Date(Date.now() + 60_000),
    };

    // Active host
    authMockState.playerDb = makeScriptedDb([
      [{
        steamId: HOST_ID,
        allowedTypes: ["cup"],
        isActive: true,
        maxActiveCompetitions: 3,
      }],
    ]).db;

    const okHost = await authorizeHostConsole({
      request: new Request(`${SITE}/competitions/manage`),
    });
    expect(okHost.ok).toBe(true);
    if (okHost.ok) {
      expect(okHost.canCreateCup).toBe(true);
      expect(okHost.access.mode).toBe("player");
      expect(verifyManageFormCsrf(okHost.access, makeFormData({ _csrf: "host-csrf" }))).toBe(true);
      expect(verifyManageFormCsrf(okHost.access, makeFormData({ _csrf: "wrong" }))).toBe(false);
    }

    // Disabled host denied
    authMockState.playerDb = makeScriptedDb([
      [{
        steamId: HOST_ID,
        allowedTypes: ["cup"],
        isActive: false,
        maxActiveCompetitions: 3,
      }],
    ]).db;
    const disabledHost = await authorizeHostConsole({
      request: new Request(`${SITE}/competitions/manage`),
    });
    expect(disabledHost.ok).toBe(false);
    if (!disabledHost.ok) expect(disabledHost.status).toBe(403);

    // Other host's competition denied
    authMockState.playerDb = makeScriptedDb([
      [{
        id: 22,
        slug: "other-cup",
        type: "cup",
        title: "Other Cup",
        description: null,
        gametype: "duel",
        superRegion: "eu",
        regions: ["eu-west"],
        mappoolSlugs: ["wfdm2"],
        startsAt: new Date(),
        endsAt: null,
        status: "registration",
        createdBySteamId: OTHER_HOST_ID,
        winnerSteamId: null,
        runnerUpSteamId: null,
        thirdPlaceSteamId: null,
        startedAt: null,
        completedAt: null,
      }],
      [], // not co-admin
    ]).db;

    const otherCupRes = await authorizeCompetitionManage({
      request: new Request(`${SITE}/competitions/other-cup/manage`),
      params: { slug: "other-cup" },
    });
    expect(otherCupRes.ok).toBe(false);
    if (!otherCupRes.ok) expect(otherCupRes.status).toBe(403);
  });

  it("scopes co-admins strictly to assigned cup and blocks co-admin management", async () => {
    authMockState.hasPlayerCookie = true;
    authMockState.playerSession = {
      steamId: COADMIN_ID,
      csrfToken: "coadmin-csrf",
      tokenHash: "h",
      expiresAt: new Date(Date.now() + 60_000),
    };
    authMockState.playerDb = makeScriptedDb([
      [{
        id: 10,
        slug: "winter-eu-1",
        type: "cup",
        title: "Winter EU",
        description: null,
        gametype: "duel",
        superRegion: "eu",
        regions: ["eu-west"],
        mappoolSlugs: ["wfdm2"],
        startsAt: new Date(),
        endsAt: null,
        status: "registration",
        createdBySteamId: HOST_ID,
        winnerSteamId: null,
        runnerUpSteamId: null,
        thirdPlaceSteamId: null,
        startedAt: null,
        completedAt: null,
      }],
      [{ steamId: COADMIN_ID }], // co-admin row exists
    ]).db;

    const res = await authorizeCompetitionManage({
      request: new Request(`${SITE}/competitions/winter-eu-1/manage`),
      params: { slug: "winter-eu-1" },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.isCoAdmin).toBe(true);
      expect(res.isCreator).toBe(false);
      expect(res.isStaff).toBe(false);
    }

    const opDb = makeScriptedDb([]);
    const denied = await manageCoAdminOp(
      opDb.db,
      { id: 10, createdBySteamId: HOST_ID },
      { steamId: COADMIN_ID, isStaff: false, isCreator: false },
      "add_admin",
      PLAYER_ID,
    );
    expect(denied).toEqual({ ok: false, code: "creator_only" });
    expect(opDb.inserts).toHaveLength(0);
  });

  it("grants site staff with competitions:manage global access on host console, any cup, and admin player search", async () => {
    authMockState.adminSession = {
      steamId: STAFF_ID,
      role: "moderator",
      label: "Mod",
      csrfToken: "staff-csrf",
      tokenHash: "sh",
      expiresAt: new Date(Date.now() + 60_000),
    };
    authMockState.adminDb = makeScriptedDb([
      [{
        id: 99,
        slug: "draft-secret-cup",
        type: "cup",
        title: "Secret Draft",
        description: null,
        gametype: "duel",
        superRegion: "na",
        regions: ["na-east"],
        mappoolSlugs: ["wfdm2"],
        startsAt: new Date(),
        endsAt: null,
        status: "draft",
        createdBySteamId: OTHER_HOST_ID,
        winnerSteamId: null,
        runnerUpSteamId: null,
        thirdPlaceSteamId: null,
        startedAt: null,
        completedAt: null,
      }],
    ]).db;

    const reqInit = { headers: { cookie: "__Host-wf_session=abc" } };
    const hostRes = await authorizeHostConsole({
      request: new Request(`${SITE}/competitions/manage`, reqInit),
    });
    expect(hostRes.ok).toBe(true);
    if (hostRes.ok) {
      expect(hostRes.access.mode).toBe("staff");
      expect(hostRes.canCreateCup).toBe(true);
    }

    const cupRes = await authorizeCompetitionManage({
      request: new Request(`${SITE}/competitions/draft-secret-cup/manage`, reqInit),
      params: { slug: "draft-secret-cup" },
    });
    expect(cupRes.ok).toBe(true);
    if (cupRes.ok) {
      expect(cupRes.isStaff).toBe(true);
    }

    authMockState.adminDb = makeScriptedDb([
      [{
        steamId: HOST_ID,
        latestName: "HostAlpha",
        preferredNameClean: null,
        lastSeenAt: new Date(),
      }],
      [{
        steamId: HOST_ID,
        isActive: true,
        maxActiveCompetitions: 5,
      }],
    ]).db;
    const searchRes = await getAdminCompPlayers({
      request: new Request(`${SITE}/admin/competitions/players?q=Host`, reqInit),
      url: new URL(`${SITE}/admin/competitions/players?q=Host`),
    } as never);
    expect(searchRes.status).toBe(200);
    const body = await searchRes.json();
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ steamId: HOST_ID, isHost: true });
  });
});

describe("Chunk 6: cupManageOps unit tests", () => {
  const baseValidCreate = {
    slug: "winter-eu-cup-1",
    title: "Winter EU Cup #1",
    description: "Test cup",
    format: "double_elim" as const,
    superRegion: "eu" as const,
    regions: ["eu-west", "eu-east"] as const,
    mappoolSlugs: ["wfdm2", "wfdm6"],
    startsAt: "2026-12-30T18:00:00Z",
    checkInMinutes: 30,
    minPlayers: 4,
    maxPlayers: 16,
    seedingMode: "auto_ordinal" as const,
    allowAnyMapAutoPull: false,
    hasThirdPlaceMatch: false,
    grandFinalMode: "bracket_reset" as const,
    bestOfRules: createDefaultCupBestOfRules(3),
    autoProvisionServers: true,
  };

  it("creates valid EU multi-region cup, rejects EU+NA mix, enforces host maxActiveCompetitions, and rejects inactive maps", async () => {
    const okDb = makeScriptedDb([
      [{ total: 1 }], // active count < 3
      [], // slug free
      [{ slug: "wfdm2" }, { slug: "wfdm6" }], // maps valid
    ]);
    const res = await createCupCompetitionOp(okDb.db, {
      actorSteamId: HOST_ID,
      isStaff: false,
      hostPermission: {
        steamId: HOST_ID,
        allowedTypes: ["cup"],
        isActive: true,
        maxActiveCompetitions: 3,
      },
      rawInput: baseValidCreate,
    });
    expect(res.ok).toBe(true);
    expect(okDb.inserts).toHaveLength(2); // competitions + cup_settings

    const crossRegion = await createCupCompetitionOp(makeScriptedDb([]).db, {
      actorSteamId: STAFF_ID,
      isStaff: true,
      hostPermission: null,
      rawInput: {
        ...baseValidCreate,
        superRegion: "eu",
        regions: ["eu-west", "na-east"],
      },
    });
    expect(crossRegion).toMatchObject({ ok: false, code: "invalid_input" });

    const cappedDb = makeScriptedDb([[{ total: 3 }]]);
    const capped = await createCupCompetitionOp(cappedDb.db, {
      actorSteamId: HOST_ID,
      isStaff: false,
      hostPermission: {
        steamId: HOST_ID,
        allowedTypes: ["cup"],
        isActive: true,
        maxActiveCompetitions: 3,
      },
      rawInput: baseValidCreate,
    });
    expect(capped).toMatchObject({ ok: false, code: "max_active_reached" });

    const badMapDb = makeScriptedDb([
      [], // slug free (staff skips count)
      [{ slug: "wfdm2" }], // wfdm6 missing
    ]);
    const badMap = await createCupCompetitionOp(badMapDb.db, {
      actorSteamId: STAFF_ID,
      isStaff: true,
      hostPermission: null,
      rawInput: baseValidCreate,
    });
    expect(badMap).toEqual({ ok: false, code: "invalid_map" });
  });

  it("warns below min_players on generate_bracket and succeeds with confirmUnderMin=true promoting waitlist & marking no-shows", async () => {
    const baseComp = {
      id: 1,
      status: "check_in_closed",
      regions: ["eu-west"],
      startsAt: new Date("2026-12-30T18:00:00Z"),
    };
    const baseSettings = {
      format: "single_elim",
      minPlayers: 4,
      maxPlayers: 4,
      seedingMode: "manual",
      hasThirdPlaceMatch: false,
      grandFinalMode: "bracket_reset" as const,
      bestOfRulesJson: createDefaultCupBestOfRules(3),
      checkInOpensAt: new Date("2026-12-30T17:30:00Z"),
      checkInClosesAt: new Date("2026-12-30T18:00:00Z"),
      bracketGeneratedAt: null,
    };
    const regs = [
      { id: 1, steamId: P1, status: "checked_in", wasWaitlisted: false, seed: 1, registeredAt: new Date("2026-12-25T10:00:00Z") },
      { id: 2, steamId: P2, status: "checked_in", wasWaitlisted: true, seed: 2, registeredAt: new Date("2026-12-25T10:05:00Z") },
      { id: 3, steamId: P3, status: "registered", wasWaitlisted: false, seed: null, registeredAt: new Date("2026-12-25T10:01:00Z") },
    ];

    const warnDb = makeScriptedDb([regs]);
    const warnRes = await transitionCupLifecycleOp(warnDb.db, baseComp, baseSettings, "generate_bracket");
    expect(warnRes).toMatchObject({
      ok: false,
      code: "below_min_players",
      checkedInCount: 2,
      minPlayers: 4,
    });
    expect(warnDb.inserts).toHaveLength(0);

    const forceDb = makeScriptedDb([regs]);
    const forceRes = await transitionCupLifecycleOp(
      forceDb.db,
      baseComp,
      baseSettings,
      "generate_bracket",
      { confirmUnderMin: true },
    );
    expect(forceRes.ok).toBe(true);
    expect(forceDb.inserts).toHaveLength(1); // inserted cup_matches
    expect(forceDb.executedSql.length).toBeGreaterThanOrEqual(2); // advisory lock + pg_notify
  });

  it("supports auto-seeding, manual seed reorder, and roster management", async () => {
    const seedDb = makeScriptedDb([
      [
        { id: 1, steamId: P1, status: "checked_in", wasWaitlisted: false, registeredAt: new Date() },
        { id: 2, steamId: P2, status: "checked_in", wasWaitlisted: false, registeredAt: new Date() },
      ],
      [
        { steamId: P1, region: "eu-west", mu: 25, sigma: 5, ordinal: 10, displayRating: 1300, matchesPlayed: 10, gametype: "duel", seasonId: "all-time", mapName: "all" },
        { steamId: P2, region: "eu-west", mu: 35, sigma: 4, ordinal: 23, displayRating: 1700, matchesPlayed: 12, gametype: "duel", seasonId: "all-time", mapName: "all" },
      ],
      [
        { steamId: P1, latestName: "Alpha" },
        { steamId: P2, latestName: "Beta" },
      ],
    ]);
    const autoRes = await applyAutoSeedsOp(
      seedDb.db,
      { id: 1, regions: ["eu-west"] },
      { maxPlayers: 16, bracketGeneratedAt: null },
      () => 0.5,
    );
    expect(autoRes).toEqual({ ok: true, data: { count: 2 } });
    // P2 has higher ordinal so gets seed 1
    expect(seedDb.updates[0]?.values).toMatchObject({ seed: 1, seedRatingSnapshot: 1700 });

    const manualDb = makeScriptedDb([
      [{ steamId: P1, status: "checked_in" }, { steamId: P2, status: "checked_in" }],
    ]);
    const manualRes = await applyManualSeedsOp(manualDb.db, 1, null, [P1, P2]);
    expect(manualRes).toEqual({ ok: true, data: { count: 2 } });
    expect(manualDb.updates[0]?.values).toMatchObject({ seed: 1 });

    const dqDb = makeScriptedDb([[{ id: 5, steamId: P1, status: "checked_in", wasWaitlisted: false, seed: 1 }]]);
    const dqRes = await manageRosterOp(
      dqDb.db,
      { id: 1, status: "in_progress" },
      { maxPlayers: 16, bracketGeneratedAt: new Date() },
      "dq_player",
      P1,
    );
    expect(dqRes).toEqual({ ok: true });
  });

  it("requires explicit cascade confirmation when overriding a completed match winner, then resets downstream matches & reopens podium", async () => {
    const semi1 = {
      id: 1,
      competitionId: 1,
      matchKey: "W1-1",
      bracketSection: "winners",
      roundNumber: 1,
      matchOrder: 1,
      stageLabel: "Semi-Final",
      bestOf: 3,
      player1MapAdvantage: 0,
      status: "completed",
      player1SteamId: P1,
      player1Seed: 1,
      player1Wins: 2,
      player2SteamId: P2,
      player2Seed: 4,
      player2Wins: 0,
      winnerSteamId: P1,
      loserSteamId: P2,
      isWalkover: false,
      manualOverride: false,
      adminNote: null,
      nextWinnerMatchId: 3,
      nextWinnerSlot: 1,
      nextLoserMatchId: null,
      nextLoserSlot: null,
      serverId: null,
      serverProvisionedAt: null,
      externalVodUrl: null,
      readyAt: null,
      startedAt: null,
      completedAt: new Date(),
      readyNotifiedAt: null,
      resultNotifiedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const semi2 = {
      ...semi1,
      id: 2,
      matchKey: "W1-2",
      matchOrder: 2,
      player1SteamId: P3,
      player1Seed: 2,
      player2SteamId: P4,
      player2Seed: 3,
      winnerSteamId: P3,
      loserSteamId: P4,
      nextWinnerSlot: 2,
    };
    const finalMatch = {
      ...semi1,
      id: 3,
      matchKey: "W2-1",
      roundNumber: 2,
      stageLabel: "Final",
      player1SteamId: P1,
      player2SteamId: P3,
      winnerSteamId: P1,
      loserSteamId: P3,
      nextWinnerMatchId: null,
      nextWinnerSlot: null,
    };

    const warnDb = makeScriptedDb([[semi1, semi2, finalMatch], []]);
    const warnRes = await applyCupMatchResultOp(
      warnDb.db,
      { id: 1, status: "completed" },
      { grandFinalMode: "bracket_reset" },
      STAFF_ID,
      {
        mode: "walkover",
        cupMatchId: 1,
        winnerSlot: 2,
        confirmCascadeReset: false,
      },
    );
    expect(warnRes.ok).toBe(false);
    if (!warnRes.ok) {
      expect(warnRes.code).toBe("cascade_confirm_required");
      expect(warnRes.affected?.map((a) => a.matchKey)).toEqual(["W2-1"]);
    }

    const confirmDb = makeScriptedDb([[semi1, semi2, finalMatch], []]);
    const confirmRes = await applyCupMatchResultOp(
      confirmDb.db,
      { id: 1, status: "completed" },
      { grandFinalMode: "bracket_reset" },
      STAFF_ID,
      {
        mode: "walkover",
        cupMatchId: 1,
        winnerSlot: 2,
        confirmCascadeReset: true,
      },
    );
    expect(confirmRes).toEqual({
      ok: true,
      data: { affectedCount: 1, competitionCompleted: false },
    });
    expect(confirmDb.deletes.length).toBeGreaterThanOrEqual(1); // downstream cup_match_games cleared
  });

  it("validates link_match, externalVodUrl, bestOf, server provision notify, and VOD queue caps", async () => {
    const matchRow = {
      id: 10,
      competitionId: 1,
      matchKey: "W1-1",
      bracketSection: "winners",
      roundNumber: 1,
      matchOrder: 1,
      stageLabel: "Final",
      bestOf: 3,
      player1MapAdvantage: 0,
      status: "ready",
      player1SteamId: P1,
      player1Seed: 1,
      player1Wins: 0,
      player2SteamId: P2,
      player2Seed: 2,
      player2Wins: 0,
      winnerSteamId: null,
      loserSteamId: null,
      isWalkover: false,
      manualOverride: false,
      adminNote: null,
      nextWinnerMatchId: null,
      nextWinnerSlot: null,
      nextLoserMatchId: null,
      nextLoserSlot: null,
      serverId: null,
      serverProvisionedAt: null,
      externalVodUrl: null,
      readyAt: null,
      startedAt: null,
      completedAt: null,
      readyNotifiedAt: null,
      resultNotifiedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    // Reject bot/mismatched linked match
    const badLinkDb = makeScriptedDb([
      [matchRow], // allMatches
      [], // existingGames
      [], // alreadyUsed
      [{ id: 500, gametype: "duel", mapName: "wfdm2", forfeit: false, winnerTeam: 1, endedAt: new Date() }],
      [
        { steamId: P1, teamIndex: 1, isBot: false, score: 10 },
        { steamId: P3, teamIndex: 2, isBot: false, score: 5 },
      ],
    ]);
    const badLink = await applyCupMatchResultOp(
      badLinkDb.db,
      { id: 1, status: "in_progress" },
      { grandFinalMode: "bracket_reset" },
      HOST_ID,
      { mode: "link_match", cupMatchId: 10, matchId: 500 },
    );
    expect(badLink).toMatchObject({ ok: false, code: "linked_match_invalid" });

    // External VOD URL allowlist
    expect(
      await updateMatchExternalVodUrlOp(makeScriptedDb([]).db, 1, 10, "javascript:alert(1)"),
    ).toMatchObject({ ok: false, code: "invalid_input" });
    expect(
      await updateMatchExternalVodUrlOp(makeScriptedDb([]).db, 1, 10, "https://youtu.be/abc123"),
    ).toEqual({ ok: true });

    // Best-Of override
    expect(
      await updateMatchBestOfOp(makeScriptedDb([]).db, 1, {
        scope: "match",
        cupMatchId: 10,
        bestOf: 5,
      }),
    ).toEqual({ ok: true });

    // Server provision triggers pg_notify
    const provDb = makeScriptedDb([[{ id: 10, status: "ready", player1SteamId: P1, player2SteamId: P2 }]]);
    expect(await requestMatchServerProvisionOp(provDb.db, 1, 10)).toEqual({ ok: true });
    expect(provDb.executedSql.length).toBeGreaterThanOrEqual(2);

    // VOD enqueue enforces per-competition cap = 1 and global cap = 2
    const compCapDb = makeScriptedDb([
      [{ id: 10, player1SteamId: P1, player2SteamId: P2 }],
      [{ matchId: 500, gameNumber: 1 }],
      [{ id: 500, demoR2Key: "demos/500.wfdz22" }],
      [{ total: 1 }], // comp active
      [{ total: 1 }], // global active
    ]);
    expect(
      await enqueueCupVodRenderOp(compCapDb.db, 1, HOST_ID, {
        cupMatchId: 10,
        povMode: "player1",
        tier: "720p60",
      }),
    ).toMatchObject({ ok: false, code: "vod_comp_cap" });

    const okVodDb = makeScriptedDb([
      [{ id: 10, player1SteamId: P1, player2SteamId: P2 }],
      [{ matchId: 500, gameNumber: 1 }],
      [{ id: 500, demoR2Key: "demos/500.wfdz22" }],
      [{ total: 0 }],
      [{ total: 1 }],
    ]);
    const okVod = await enqueueCupVodRenderOp(okVodDb.db, 1, HOST_ID, {
      cupMatchId: 10,
      povMode: "player1",
      tier: "1080p60",
      includeTitleCards: true,
    });
    expect(okVod.ok).toBe(true);
    expect(okVodDb.inserts[0]?.values).toMatchObject({
      povSteamId: P1,
      tier: "1080p60",
      codec: "hevc",
      includeTitleCards: true,
    });

    expect(await cancelCupVodRenderOp(makeScriptedDb([]).db, 1, 100)).toEqual({
      ok: true,
    });
  });

  it("enforces Phase 6B form guards: upper_advantage Bo3+, mappool vs veto size, and DM seeding toggle", async () => {
    // 1. upper_advantage with Bo1 Grand Final is rejected
    const badAdv = await createCupCompetitionOp(makeScriptedDb([]).db, {
      actorSteamId: STAFF_ID,
      isStaff: true,
      hostPermission: null,
      rawInput: {
        ...baseValidCreate,
        grandFinalMode: "upper_advantage",
        bestOfRules: { ...createDefaultCupBestOfRules(1), grandFinal: 1 },
      },
    });
    expect(badAdv).toMatchObject({ ok: false, code: "invalid_input" });

    // 2. vetoMode != none with insufficient mappool size is rejected (Bo7 needs 7 maps)
    const badVetoPool = await createCupCompetitionOp(makeScriptedDb([]).db, {
      actorSteamId: STAFF_ID,
      isStaff: true,
      hostPermission: null,
      rawInput: {
        ...baseValidCreate,
        mappoolSlugs: ["wfdm2", "wfdm6", "wfda1"],
        vetoMode: "ban_first",
        bestOfRules: { ...createDefaultCupBestOfRules(3), grandFinal: 7 },
      },
    });
    expect(badVetoPool).toMatchObject({ ok: false, code: "invalid_input" });

    // 3. ceremonialDmDeterminesSeeding without ceremonialDmEnabled is rejected
    const badDmSeed = await createCupCompetitionOp(makeScriptedDb([]).db, {
      actorSteamId: STAFF_ID,
      isStaff: true,
      hostPermission: null,
      rawInput: {
        ...baseValidCreate,
        ceremonialDmEnabled: false,
        ceremonialDmDeterminesSeeding: true,
      },
    });
    expect(badDmSeed).toMatchObject({ ok: false, code: "invalid_input" });

    // 4. updateCupSettingsOp also validates merged settings (e.g. changing defaultBestOf to 1 while upper_advantage is set)
    const badMergedUpdate = await updateCupSettingsOp(
      makeScriptedDb([]).db,
      {
        id: 1,
        status: "draft",
        superRegion: "eu",
        regions: ["eu-west"],
        mappoolSlugs: ["wfdm2", "wfdm6"],
        startsAt: new Date("2026-12-30T18:00:00Z"),
      },
      {
        format: "double_elim",
        checkInOpensAt: new Date("2026-12-30T17:30:00Z"),
        checkInClosesAt: new Date("2026-12-30T18:00:00Z"),
        minPlayers: 4,
        maxPlayers: 16,
        grandFinalMode: "upper_advantage",
        ceremonialDmEnabled: false,
        ceremonialDmDeterminesSeeding: false,
        ceremonialDmMap: null,
        ceremonialDmTimeLimitMin: 10,
        vetoMode: "none",
        vetoVenue: "either",
        bestOfRulesJson: createDefaultCupBestOfRules(3),
        bracketGeneratedAt: null,
      },
      { bestOfRules: createDefaultCupBestOfRules(1) },
    );
    expect(badMergedUpdate).toMatchObject({ ok: false, code: "invalid_input" });
  });

  it("supports Bo7, player1MapAdvantage scoring in applyCupMatchResultOp, and guards updateMatchBestOfOp", async () => {
    const fd = makeFormData({ defaultBestOf: "3", bo_grandFinal: "7" });
    const rules = parseBestOfRulesFromForm(fd);
    expect(rules.grandFinal).toBe(7);

    // updateMatchBestOfOp accepts 7, rejects 1 on player1MapAdvantage=1 match
    expect(
      await updateMatchBestOfOp(makeScriptedDb([]).db, 1, {
        scope: "match",
        cupMatchId: 10,
        bestOf: 7,
      }),
    ).toEqual({ ok: true });

    const advRejectDb = makeScriptedDb([[{ id: 10, player1MapAdvantage: 1 }]]);
    expect(
      await updateMatchBestOfOp(advRejectDb.db, 1, {
        scope: "match",
        cupMatchId: 10,
        bestOf: 1,
      }),
    ).toMatchObject({ ok: false, code: "invalid_input" });

    // GF-1 Bo5 with player1MapAdvantage=1: P1 wins 2 played games -> 3-0 series completion
    const gf1 = {
      id: 50,
      competitionId: 1,
      matchKey: "GF-1",
      bracketSection: "grand_final",
      roundNumber: 1,
      matchOrder: 1,
      stageLabel: "Grand Final",
      bestOf: 5,
      player1MapAdvantage: 1,
      status: "ready",
      player1SteamId: P1,
      player1Seed: 1,
      player1Wins: 1,
      player2SteamId: P2,
      player2Seed: 2,
      player2Wins: 0,
      winnerSteamId: null,
      loserSteamId: null,
      isWalkover: false,
      manualOverride: false,
      adminNote: null,
      nextWinnerMatchId: null,
      nextWinnerSlot: null,
      nextLoserMatchId: null,
      nextLoserSlot: null,
      serverId: null,
      serverProvisionedAt: null,
      externalVodUrl: null,
      readyAt: null,
      startedAt: null,
      completedAt: null,
      readyNotifiedAt: null,
      resultNotifiedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const gfDb = makeScriptedDb([[gf1], []]);
    const gfRes = await applyCupMatchResultOp(
      gfDb.db,
      { id: 1, status: "in_progress" },
      { grandFinalMode: "upper_advantage" },
      HOST_ID,
      {
        mode: "manual_score",
        cupMatchId: 50,
        games: [
          { mapName: "wfdm2", player1Score: 15, player2Score: 10, winnerSlot: 1, forfeit: false },
          { mapName: "wfdm6", player1Score: 12, player2Score: 8, winnerSlot: 1, forfeit: false },
        ],
      },
    );
    expect(gfRes).toEqual({
      ok: true,
      data: { affectedCount: 0, competitionCompleted: true },
    });
    expect(gfDb.updates[0]?.values).toMatchObject({
      player1Wins: 3,
      player2Wins: 0,
      winnerSteamId: P1,
    });
  });

  it("supports Ceremonial DM lifecycle (start, provision, manual standings, skip) and DM seeding preview with OpenSkill fallback", async () => {
    const comp = { id: 1, status: "check_in_closed", mappoolSlugs: ["wfdm2", "wfdm6"], regions: ["eu-west"] };
    const dmSettings = {
      ceremonialDmEnabled: true,
      ceremonialDmMap: "wfdm2",
      ceremonialDmTimeLimitMin: 10,
      maxPlayers: 16,
      bracketGeneratedAt: null,
    };

    const startDb = makeScriptedDb([]);
    const startRes = await startCeremonialDmOp(startDb.db, comp, dmSettings);
    expect(startRes).toEqual({ ok: true, data: { mapName: "wfdm2" } });
    expect(startDb.inserts).toHaveLength(1);
    expect(startDb.executedSql.length).toBeGreaterThanOrEqual(2); // lock + pg_notify

    const provDb = makeScriptedDb([[{ competitionId: 1, status: "pending" }]]);
    const provRes = await requestCeremonialDmProvisionOp(provDb.db, { id: 1, status: "ceremonial_dm" });
    expect(provRes).toEqual({ ok: true });
    expect(provDb.executedSql).toHaveLength(1);

    const manualDb = makeScriptedDb([]);
    const manualRes = await applyCeremonialDmResultOp(
      manualDb.db,
      { ...comp, status: "ceremonial_dm" },
      dmSettings,
      {
        mode: "manual_score",
        entries: [
          { steamId: P1, score: 25, deaths: 10, damageGiven: 3000 },
          { steamId: P2, score: 30, deaths: 12, damageGiven: 3500 },
        ],
      },
    );
    expect(manualRes).toEqual({ ok: true, data: { resultCount: 2 } });

    // DM seeding preview: P2 > P1 by DM score; P3 (DM no-show) placed strictly below both
    const previewDb = makeScriptedDb([
      [
        { id: 1, steamId: P1, status: "checked_in", wasWaitlisted: false, registeredAt: new Date() },
        { id: 2, steamId: P2, status: "checked_in", wasWaitlisted: false, registeredAt: new Date() },
        { id: 3, steamId: P3, status: "checked_in", wasWaitlisted: false, registeredAt: new Date() },
      ],
      [
        { steamId: P2, placement: 1, score: 30, frags: 30, deaths: 12, suicides: 0, damageGiven: 3500 },
        { steamId: P1, placement: 2, score: 25, frags: 25, deaths: 10, suicides: 0, damageGiven: 3000 },
      ],
      [
        { steamId: P3, region: "eu-west", mu: 45, sigma: 3, ordinal: 36, displayRating: 2100, matchesPlayed: 30, gametype: "duel", seasonId: "all-time", mapName: "all" },
      ],
      [
        { steamId: P1, latestName: "Alpha" },
        { steamId: P2, latestName: "Beta" },
        { steamId: P3, latestName: "Gamma" },
      ],
    ]);
    const preview = await computeCeremonialDmSeedPreviewOp(previewDb.db, comp, dmSettings, () => 0.5);
    expect(preview.participants.map((p) => p.steamId)).toEqual([P2, P1, P3]);
    expect(preview.dmResultsBySteam.has(P2)).toBe(true);
    expect(preview.dmResultsBySteam.has(P3)).toBe(false);

    const applyDmSeedDb = makeScriptedDb([
      [
        { id: 1, steamId: P1, status: "checked_in", wasWaitlisted: false, registeredAt: new Date() },
        { id: 2, steamId: P2, status: "checked_in", wasWaitlisted: false, registeredAt: new Date() },
      ],
      [{ steamId: P2, placement: 1, score: 30, frags: 30, deaths: 12, suicides: 0, damageGiven: 3500 }],
      [],
      [],
    ]);
    const applyRes = await applyCeremonialDmSeedsOp(applyDmSeedDb.db, comp, dmSettings, () => 0.5);
    expect(applyRes).toEqual({ ok: true, data: { count: 2 } });

    const skipDb = makeScriptedDb([]);
    const skipRes = await applyCeremonialDmResultOp(skipDb.db, { ...comp, status: "ceremonial_dm" }, dmSettings, {
      mode: "skip",
    });
    expect(skipRes).toEqual({ ok: true, data: { resultCount: 0 } });
  });

  it("supports veto reset and manual veto override with mappool & maxMaps validation", async () => {
    const resetDb = makeScriptedDb([[{ id: 10 }]]);
    expect(await resetMatchVetoOp(resetDb.db, 1, 10)).toEqual({ ok: true });
    expect(resetDb.deletes).toHaveLength(1);

    // Override rejected when vetoMode === "none"
    expect(
      await overrideMatchVetoOp(
        makeScriptedDb([]).db,
        { id: 1, mappoolSlugs: ["wfdm2", "wfdm6", "wfda1"] },
        { vetoMode: "none" },
        10,
        ["wfdm2", "wfdm6", "wfda1"],
      ),
    ).toEqual({ ok: false, code: "veto_not_enabled" });

    // Override rejected when map count != maxMaps (Bo5 with 1-map advantage needs 4 maps, not 3)
    const wrongCountDb = makeScriptedDb([[{ id: 10, bestOf: 5, player1MapAdvantage: 1 }]]);
    expect(
      await overrideMatchVetoOp(
        wrongCountDb.db,
        { id: 1, mappoolSlugs: ["wfdm2", "wfdm6", "wfda1", "wfdm5", "wfdm1"] },
        { vetoMode: "ban_first" },
        10,
        ["wfdm2", "wfdm6", "wfda1"],
      ),
    ).toMatchObject({ ok: false, code: "invalid_input" });

    // Valid override for Bo3 (3 maps from 5-map pool) -> saves pickedMaps + bannedMaps + emits notify
    const okOverrideDb = makeScriptedDb([[{ id: 10, bestOf: 3, player1MapAdvantage: 0 }]]);
    const okOverride = await overrideMatchVetoOp(
      okOverrideDb.db,
      { id: 1, mappoolSlugs: ["wfdm2", "wfdm6", "wfda1", "wfdm5", "wfdm1"] },
      { vetoMode: "pick_first" },
      10,
      ["wfdm6", "wfdm2", "wfda1"],
    );
    expect(okOverride).toEqual({
      ok: true,
      data: {
        pickedMaps: ["wfdm6", "wfdm2", "wfda1"],
        bannedMaps: ["wfdm5", "wfdm1"],
      },
    });
    expect(okOverrideDb.inserts).toHaveLength(1);
    expect(okOverrideDb.executedSql.length).toBeGreaterThanOrEqual(3); // FOR SHARE + advisory lock + pg_notify veto_completed
  });

  it("groups ranked pool, stock wfdm maps, and other server-installed maps by region without duplicates", () => {
    const catalog = buildServerMapsCatalog(
      [
        { slug: "wfdm2", displayName: "dream on" },
        { slug: "wfdm12", displayName: "courtyard" },
      ],
      [
        { region: "eu-west", installedMaps: ["wfdm2", "wfdm12", "wfdm17", "big_ffa"] },
        { region: "eu-west", installedMaps: ["wfdm2", "wfdm17"] },
        { region: "na-east", installedMaps: ["wfdm2", "na_only_map"] },
      ],
    );

    const euChoices = resolveGroupedDmMapChoices(catalog, ["eu-west"]);
    expect(euChoices.totalSyncedServers).toBe(2);
    expect(euChoices.rankedMaps.map((m) => m.label)).toEqual([
      "wfdm2 — dream on",
      "wfdm12 — courtyard (1/2 servers)",
    ]);
    // 20 stock wfdm maps minus the 2 already in rankedMaps (wfdm2, wfdm12) = 18 in natural order
    expect(euChoices.stockDmMaps).toHaveLength(18);
    expect(euChoices.stockDmMaps[0]?.slug).toBe("wfdm1");
    expect(euChoices.stockDmMaps[euChoices.stockDmMaps.length - 1]?.slug).toBe("wfdm20");
    expect(euChoices.stockDmMaps.some((m) => m.slug === "wfdm2" || m.slug === "wfdm12")).toBe(false);
    expect(euChoices.stockDmMaps.find((m) => m.slug === "wfdm17")?.label).toBe(
      "wfdm17 — Le Toxiquet",
    );
    // wfdm17 is in stockDmMaps, so otherServerMaps only includes non-ranked, non-stock maps
    expect(euChoices.otherServerMaps.map((m) => m.label)).toEqual([
      "big_ffa (1/2 servers)",
    ]);
  });

  it("startCeremonialDmOp accepts stock wfdm maps and custom server-installed maps and rejects unavailable maps", async () => {
    // 1. Stock wfdm map succeeds without requiring a maps table or servers.installed_maps row
    const stockDb = makeScriptedDb([]);
    const stockRes = await startCeremonialDmOp(
      stockDb.db,
      { id: 1, status: "check_in_closed", mappoolSlugs: ["wfdm2"], regions: ["eu-west"] },
      {
        ceremonialDmEnabled: true,
        ceremonialDmMap: "wfdm2",
        ceremonialDmTimeLimitMin: 10,
        bracketGeneratedAt: null,
      },
      { overrideMapSlug: "WFDM17" },
    );
    expect(stockRes).toEqual({ ok: true, data: { mapName: "wfdm17" } });
    // Updates cup_settings.ceremonialDmMap and competitions.status
    expect(stockDb.updates.length).toBeGreaterThanOrEqual(2);

    // 2. Non-stock custom map not in maps table (select #1 empty), found in servers.installed_maps (select #2 hit)
    const customDb = makeScriptedDb([[], [{ id: 7 }]]);
    const customRes = await startCeremonialDmOp(
      customDb.db,
      { id: 1, status: "check_in_closed", mappoolSlugs: ["wfdm2"], regions: ["eu-west"] },
      {
        ceremonialDmEnabled: true,
        ceremonialDmMap: "wfdm2",
        ceremonialDmTimeLimitMin: 10,
        bracketGeneratedAt: null,
      },
      { overrideMapSlug: "big_ffa" },
    );
    expect(customRes).toEqual({ ok: true, data: { mapName: "big_ffa" } });
    expect(customDb.updates.length).toBeGreaterThanOrEqual(2);

    // 3. Neither stock wfdm, active map, nor on any regional server -> invalid_map
    const badDb = makeScriptedDb([[], []]);
    const badRes = await startCeremonialDmOp(
      badDb.db,
      { id: 1, status: "check_in_closed", mappoolSlugs: ["wfdm2"], regions: ["eu-west"] },
      {
        ceremonialDmEnabled: true,
        ceremonialDmMap: "wfdm2",
        ceremonialDmTimeLimitMin: 10,
        bracketGeneratedAt: null,
      },
      { overrideMapSlug: "missing_map" },
    );
    expect(badRes).toMatchObject({ ok: false, code: "invalid_map" });
  });

  it("updateCupSettingsOp enforces ceremonialDmMinPlayersGt lock and maxPlayers bounds", async () => {
    const baseComp = {
      id: 1,
      status: "registration",
      superRegion: "eu",
      regions: ["eu-west"],
      mappoolSlugs: ["wfdm2", "wfdm12"],
      startsAt: new Date("2027-01-01T18:00:00Z"),
    };
    const baseSettings = {
      format: "double_elim",
      checkInOpensAt: new Date("2027-01-01T17:30:00Z"),
      checkInClosesAt: new Date("2027-01-01T18:00:00Z"),
      minPlayers: 4,
      maxPlayers: 16,
      grandFinalMode: "bracket_reset" as const,
      ceremonialDmEnabled: true,
      ceremonialDmDeterminesSeeding: false,
      ceremonialDmMap: "wfdm2",
      ceremonialDmTimeLimitMin: 10,
      ceremonialDmMinPlayersGt: 8,
      vetoMode: "none" as const,
      vetoVenue: "either" as const,
      bestOfRulesJson: createDefaultCupBestOfRules(3),
      bracketGeneratedAt: null as Date | null,
    };

    // Locked bracket rejects ceremonialDmMinPlayersGt updates
    const lockedRes = await updateCupSettingsOp(
      makeScriptedDb([]).db,
      baseComp,
      { ...baseSettings, bracketGeneratedAt: new Date() },
      { ceremonialDmMinPlayersGt: 10 },
    );
    expect(lockedRes).toMatchObject({ ok: false, code: "bracket_locked" });

    // Threshold >= maxPlayers rejected
    const badBoundRes = await updateCupSettingsOp(
      makeScriptedDb([]).db,
      baseComp,
      baseSettings,
      { maxPlayers: 8, ceremonialDmMinPlayersGt: 8 },
    );
    expect(badBoundRes).toMatchObject({ ok: false, code: "invalid_input" });

    // Valid threshold update succeeds
    const okDb = makeScriptedDb([]);
    const okRes = await updateCupSettingsOp(
      okDb.db,
      baseComp,
      baseSettings,
      { ceremonialDmMinPlayersGt: 10 },
    );
    expect(okRes).toEqual({ ok: true });

    // Check-in window & seeding mode updates succeed before bracket lock
    const editDb = makeScriptedDb([]);
    const editRes = await updateCupSettingsOp(
      editDb.db,
      baseComp,
      baseSettings,
      { checkInMinutes: 45, seedingMode: "manual", ceremonialDmMap: "wfdm17" },
    );
    expect(editRes).toEqual({ ok: true });
    expect(editDb.updates[1]?.values).toMatchObject({
      seedingMode: "manual",
      ceremonialDmMap: "wfdm17",
    });

    // Non-ranked stock wfdm map is still rejected in Duel mappoolSlugs
    const badPoolDb = makeScriptedDb([[{ slug: "wfdm2" }]]);
    const badPoolRes = await updateCupSettingsOp(
      badPoolDb.db,
      baseComp,
      baseSettings,
      { mappoolSlugs: ["wfdm2", "wfdm17"] },
    );
    expect(badPoolRes).toMatchObject({ ok: false, code: "invalid_map" });
  });

  it("requires an active admin_sessions cookie for staff mode (S4-02) and allows co-admins onto Host Console", async () => {
    // Site staff with ONLY Steam player session (no admin_sessions cookie) must NOT elevate to staff mode
    authMockState.hasPlayerCookie = true;
    authMockState.playerSession = {
      steamId: STAFF_ID,
      csrfToken: "player-staff-csrf",
      tokenHash: "ph",
      expiresAt: new Date(Date.now() + 60_000),
    };
    authMockState.adminSession = null;
    authMockState.playerDb = makeScriptedDb([
      [], // active ban check
      [], // no host permission row
      [], // no co-admin rows
      [], // no created competitions
    ]).db;

    const noAdminCookieRes = await authorizeHostConsole({
      request: new Request(`${SITE}/competitions/manage`),
    });
    expect(noAdminCookieRes.ok).toBe(false);

    // Site staff WITH active admin_sessions cookie gets staff mode
    authMockState.adminSession = {
      steamId: STAFF_ID,
      role: "operator",
      label: "Site Admin",
      csrfToken: "admin-staff-csrf",
      tokenHash: "ah",
      expiresAt: new Date(Date.now() + 60_000),
    };
    const staffHostRes = await authorizeHostConsole({
      request: new Request(`${SITE}/competitions/manage`, {
        headers: { cookie: `__Host-wf_session=${"a".repeat(64)}` },
      }),
    });
    expect(staffHostRes.ok).toBe(true);
    if (staffHostRes.ok) {
      expect(staffHostRes.access.mode).toBe("staff");
      expect(staffHostRes.canCreateCup).toBe(true);
      expect(
        verifyManageFormCsrf(
          staffHostRes.access,
          makeFormData({ _csrf: "admin-staff-csrf" }),
        ),
      ).toBe(true);
    }

    // Co-admin without competition_host_permissions can still open Host Console with canCreateCup: false
    authMockState.adminSession = null;
    authMockState.playerSession = {
      steamId: COADMIN_ID,
      csrfToken: "coadmin-csrf",
      tokenHash: "ch",
      expiresAt: new Date(Date.now() + 60_000),
    };
    authMockState.adminDb = makeScriptedDb([]).db;
    authMockState.playerDb = makeScriptedDb([
      [], // no host permission row
      [{ competitionId: 10 }], // co-admin row
      [], // created competitions row
    ]).db;

    const coAdminConsole = await authorizeHostConsole({
      request: new Request(`${SITE}/competitions/manage`),
    });
    expect(coAdminConsole.ok).toBe(true);
    if (coAdminConsole.ok) {
      expect(coAdminConsole.access.mode).toBe("player");
      expect(coAdminConsole.canCreateCup).toBe(false);
    }
  });

  it("authorizes /competitions/[slug]/manage/players for hosts & staff and filters obscured names for non-staff", async () => {
    // 401 when unauthenticated
    authMockState.hasPlayerCookie = false;
    authMockState.playerSession = null;
    authMockState.adminSession = null;
    const unauthRes = await getManagePlayers({
      request: new Request(`${SITE}/competitions/winter-eu-1/manage/players?q=alpha`),
      url: new URL(`${SITE}/competitions/winter-eu-1/manage/players?q=alpha`),
      params: { slug: "winter-eu-1" },
    } as never);
    expect(unauthRes.status).toBe(401);

    // 200 for cup creator searching players, hiding obscured player matched by name
    authMockState.hasPlayerCookie = true;
    authMockState.playerSession = {
      steamId: HOST_ID,
      csrfToken: "host-csrf",
      tokenHash: "hh",
      expiresAt: new Date(Date.now() + 60_000),
    };
    authMockState.adminDb = makeScriptedDb([]).db;
    authMockState.playerDb = makeScriptedDb([
      // authorizeCompetitionManage: competition lookup
      [{
        id: 10,
        slug: "winter-eu-1",
        type: "cup",
        title: "Winter EU",
        description: null,
        gametype: "duel",
        superRegion: "eu",
        regions: ["eu-west"],
        mappoolSlugs: ["wfdm2"],
        startsAt: new Date(),
        endsAt: null,
        status: "registration",
        createdBySteamId: HOST_ID,
        winnerSteamId: null,
        runnerUpSteamId: null,
        thirdPlaceSteamId: null,
        startedAt: null,
        completedAt: null,
      }],
      // players search query
      [
        {
          steamId: P1,
          latestName: "AlphaRaw",
          latestNameRaw: "AlphaRaw",
          preferredNameClean: "AlphaPro",
          lastSeenAt: new Date(),
        },
        {
          steamId: P2,
          latestName: "AlphaObscured",
          latestNameRaw: "AlphaObscured",
          preferredNameClean: null,
          lastSeenAt: new Date(),
        },
      ],
      // loadPublicModerationContext: rules, allowlist, playerModeration, playerBans, playerProfiles
      [],
      [],
      [{ steamId: P2, obscureName: true, lockSocials: false, lockProfile: false, displayNameOverride: "Player" }],
      [],
      [{ steamId: P1, countryCode: null, countryCodeOverridden: false, preferredNameRaw: "AlphaPro", preferredNameClean: "AlphaPro", twitchHandle: null, youtubeUrl: null, defaultRegion: null }],
    ]).db;

    const hostRes = await getManagePlayers({
      request: new Request(`${SITE}/competitions/winter-eu-1/manage/players?q=Alpha`),
      url: new URL(`${SITE}/competitions/winter-eu-1/manage/players?q=Alpha`),
      params: { slug: "winter-eu-1" },
    } as never);
    expect(hostRes.status).toBe(200);
    const body = await hostRes.json();
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      steamId: P1,
      displayName: "AlphaPro",
      latestName: "AlphaRaw",
    });
  });
});

describe("Chunk 6: middleware Same-Origin, CSRF & no-store headers", () => {
  beforeEach(() => {
    process.env.PUBLIC_SITE_URL = SITE;
  });

  it("blocks cross-origin POST on /competitions/manage, /competitions/[slug]/manage, and /admin/competitions", async () => {
    const okNext = async () => new Response("ok", { status: 200 });
    for (const path of [
      "/competitions/manage",
      "/competitions/winter-eu-1/manage",
      "/admin/competitions",
    ]) {
      const blocked = await runMiddleware(
        {
          request: new Request(`${SITE}${path}`, {
            method: "POST",
            headers: { origin: "https://evil.example" },
          }),
          url: new URL(`${SITE}${path}`),
          clientAddress: "198.51.100.77",
        },
        okNext,
      );
      expect(blocked.status, path).toBe(403);
      expect(blocked.headers.get("Cache-Control"), path).toBe("no-store, private");
    }
  });
});

describe("Chunk 6: strict CSP compliance for organizer & admin templates and JS", () => {
  const astroFiles = [
    "src/pages/competitions/manage/index.astro",
    "src/pages/competitions/[slug]/manage/index.astro",
    "src/pages/admin/competitions/index.astro",
    "src/components/competitions/CupDetail.astro",
  ];
  const jsFiles = [
    "public/js/competition-manage.js",
    "public/js/competition-detail.js",
  ];

  it("contains zero inline <script> tags, zero is:inline, zero <style>, zero style=, and zero inline event handlers", () => {
    for (const rel of astroFiles) {
      const content = readFileSync(resolve(WEB_ROOT, rel), "utf8");
      const scriptTags = content.match(/<script\b[^>]*>/gi) ?? [];
      for (const tag of scriptTags) {
        expect(tag, `${rel}: inline script tag ${tag}`).toMatch(/\ssrc="\/js\/[^"]+"/i);
        expect(tag, `${rel}: is:inline not allowed`).not.toMatch(/is:inline/i);
      }
      expect(content, `${rel}: inline style attr`).not.toMatch(/\sstyle\s*=/i);
      expect(content, `${rel}: inline event handler`).not.toMatch(
        /\son(click|load|change|input|submit|keydown|keyup|pointerdown|mouseover)\s*=/i,
      );
      expect(content, `${rel}: <style> block`).not.toMatch(/<style\b/i);
    }
  });

  it("keeps competition-manage.js free of DOM-XSS sinks and inline style mutations", () => {
    for (const rel of jsFiles) {
      const content = readFileSync(resolve(WEB_ROOT, rel), "utf8");
      expect(content, `${rel}: innerHTML`).not.toContain("innerHTML");
      expect(content, `${rel}: outerHTML`).not.toContain("outerHTML");
      expect(content, `${rel}: insertAdjacentHTML`).not.toContain("insertAdjacentHTML");
      expect(content, `${rel}: document.write`).not.toContain("document.write");
      expect(content, `${rel}: eval(`).not.toMatch(/\beval\s*\(/);
      expect(content, `${rel}: new Function`).not.toContain("new Function");
      expect(content, `${rel}: .style.`).not.toMatch(/\.style\./);
    }
  });
});

describe("redirectManage detail preservation and clamp", () => {
  it("preserves trimmed detail in Location query string and clamps to 300 chars", () => {
    const res = redirectManage("/competitions/manage", {
      error: "invalid_input",
      detail: "  Slug must be lowercase alphanumeric.  ",
    });
    expect(res.status).toBe(303);
    const loc = new URL(res.headers.get("Location")!, "https://warforkranked.com");
    expect(loc.pathname).toBe("/competitions/manage");
    expect(loc.searchParams.get("error")).toBe("invalid_input");
    expect(loc.searchParams.get("detail")).toBe("Slug must be lowercase alphanumeric.");

    const longDetail = "x".repeat(450);
    const clampedRes = redirectManage("/competitions/winter-eu-1/manage", {
      tab: "bracket",
      error: "invalid_input",
      detail: longDetail,
    });
    const clampedLoc = new URL(
      clampedRes.headers.get("Location")!,
      "https://warforkranked.com",
    );
    expect(clampedLoc.searchParams.get("tab")).toBe("bracket");
    expect(clampedLoc.searchParams.get("detail")).toHaveLength(300);

    const emptyDetailRes = redirectManage("/competitions/manage", {
      notice: "settings_saved",
      detail: "   ",
    });
    const emptyLoc = new URL(
      emptyDetailRes.headers.get("Location")!,
      "https://warforkranked.com",
    );
    expect(emptyLoc.searchParams.has("detail")).toBe(false);
  });
});
