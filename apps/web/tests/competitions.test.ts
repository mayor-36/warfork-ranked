import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@warfork-ranked/db";
import { createDefaultCupBestOfRules } from "@warfork-ranked/shared";

vi.mock("astro:middleware", () => ({
  defineMiddleware: <T>(fn: T) => fn,
}));

vi.mock("../src/lib/queries/servers.js", () => ({
  getActiveServersWithSnapshots: vi.fn(async () => [
    {
      id: 10,
      slug: "eu-de-1",
      name: "EU DE #1",
      host: "198.51.100.10",
      udpPort: 44400,
      region: "eu-west",
      connectAddress: "198.51.100.10:44400",
      snapshot: {
        isOnline: true,
        hostnameRaw: "^2EU^7 Duel #1",
        gametype: "duel",
        mapName: "wfdm2",
        mapImageUrl: "/maps/wfdm2.webp",
        playerCount: 0,
        maxPlayers: 2,
        players: [],
        polledAt: new Date("2026-12-25T17:00:00Z"),
      },
    },
    {
      id: 11,
      slug: "na-east-1",
      name: "NA East #1",
      host: "203.0.113.11",
      udpPort: 44400,
      region: "na-east",
      connectAddress: "203.0.113.11:44400",
      snapshot: {
        isOnline: true,
        hostnameRaw: "NA East #1",
        gametype: "duel",
        mapName: "wfdm6",
        mapImageUrl: "/maps/wfdm6.webp",
        playerCount: 1,
        maxPlayers: 2,
        players: [],
        polledAt: new Date("2026-12-25T17:00:00Z"),
      },
    },
  ]),
}));

const {
  isPlayerActionPath,
  isPlayerCompetitionActionPath,
  isSameOriginMutation,
  selectRateLimiterBucket,
} = await import("../src/lib/requestGuards.js");

const {
  getSafeExternalVodHref,
  resolveCompetitionError,
  resolveCompetitionNotice,
} = await import("../src/lib/competitions/messages.js");

const {
  computeWaitlistPositions,
  getPublicCompetitionDetail,
  listPublicCompetitions,
} = await import("../src/lib/queries/competitions.js");

const mockPlayerState = {
  hasCookie: false,
  session: null as null | { steamId: string; csrfToken: string; tokenHash: string; expiresAt: Date },
  csrfValid: true,
  banned: false,
  txDb: null as unknown as Database,
};

vi.mock("../src/lib/db.js", () => ({
  getDb: () => ({} as Database),
  getPlayerDb: () => mockPlayerState.txDb,
  withPlayerScope: async (_db: unknown, _steamId: string, fn: (tx: Database) => Promise<unknown>) =>
    fn(mockPlayerState.txDb),
}));

vi.mock("../src/lib/playerSession.js", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/playerSession.js")>(
    "../src/lib/playerSession.js",
  );
  return {
    ...actual,
    hasPlayerSessionCookie: () => mockPlayerState.hasCookie,
    resolvePlayerSession: async () => mockPlayerState.session,
    verifyPlayerCsrfToken: () => mockPlayerState.csrfValid,
  };
});

vi.mock("../src/lib/playerProfileHelpers.js", () => ({
  getActivePlayerBan: async () =>
    mockPlayerState.banned ? { expiresAt: null } : null,
}));

const { GET: getCompetitionsApi } = await import(
  "../src/pages/api/v1/competitions/index.js"
);
const { GET: getCompetitionDetailApi } = await import(
  "../src/pages/api/v1/competitions/[slug].js"
);
const { POST: postCompetitionRegister } = await import(
  "../src/pages/competitions/[slug]/register.js"
);
const { POST: postCompetitionCheckIn } = await import(
  "../src/pages/competitions/[slug]/checkin.js"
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
const REPO_ROOT = resolve(WEB_ROOT, "..", "..");

describe("deploy/Caddyfile competition routing rules", () => {
  it("defines @player_competition_actions with GET HEAD POST and 64KB max_size", () => {
    const caddy = readFileSync(resolve(REPO_ROOT, "deploy", "Caddyfile"), "utf8");
    const match = caddy.match(
      /@player_competition_actions\s+path_regexp\s+player_competition_actions\s+(\S+)\s*\{?/,
    );
    expect(match).not.toBeNull();
    const pattern = new RegExp(match![1]!);

    // Allowed player/organizer action paths
    expect(pattern.test("/competitions/manage")).toBe(true);
    expect(pattern.test("/competitions/manage/")).toBe(true);
    expect(pattern.test("/competitions/manage/new")).toBe(true);
    expect(pattern.test("/competitions/winter-cup-1/register")).toBe(true);
    expect(pattern.test("/competitions/winter-cup-1/checkin")).toBe(true);
    expect(pattern.test("/competitions/winter-cup-1/manage")).toBe(true);
    expect(pattern.test("/competitions/winter-cup-1/manage/results")).toBe(true);

    // Public read-only routes must fall through to GET HEAD handler
    expect(pattern.test("/competitions")).toBe(false);
    expect(pattern.test("/competitions/")).toBe(false);
    expect(pattern.test("/competitions/winter-cup-1")).toBe(false);
    expect(pattern.test("/competitions/management")).toBe(false);
    expect(pattern.test("/competitions/winter-cup-1/registering")).toBe(false);
    expect(pattern.test("/api/v1/competitions")).toBe(false);
    expect(pattern.test("/api/v1/competitions/winter-cup-1")).toBe(false);

    const blockStart = caddy.indexOf("handle @player_competition_actions");
    expect(blockStart).toBeGreaterThan(-1);
    const block = caddy.slice(blockStart, blockStart + 320);
    expect(block).toContain("max_size 64KB");
    expect(block).toContain("not method GET HEAD POST");
    expect(block).toContain("reverse_proxy web:4321");

    // Verify /api/v1/* stays GET HEAD OPTIONS
    const v1Start = caddy.indexOf("handle /api/v1/*");
    const v1Block = caddy.slice(v1Start, v1Start + 260);
    expect(v1Block).toContain("not method GET HEAD OPTIONS");
  });
});

describe("competition request guards & middleware enforcement", () => {
  beforeEach(() => {
    process.env.PUBLIC_SITE_URL = "https://warforkranked.com";
  });

  it("classifies player competition action paths and routes to competitionAction bucket", () => {
    const actionPaths = [
      "/competitions/manage",
      "/competitions/manage/",
      "/competitions/manage/new",
      "/competitions/winter-cup-1/register",
      "/competitions/winter-cup-1/checkin",
      "/competitions/winter-cup-1/manage",
      "/competitions/winter-cup-1/manage/vods",
    ];
    for (const p of actionPaths) {
      expect(isPlayerCompetitionActionPath(p), p).toBe(true);
      expect(isPlayerActionPath(p), p).toBe(true);
      expect(selectRateLimiterBucket(p, "POST"), p).toBe("competitionAction");
      expect(selectRateLimiterBucket(p, "GET"), p).toBe("competitionAction");
    }

    const publicPaths = [
      "/competitions",
      "/competitions/",
      "/competitions/winter-cup-1",
      "/competitions/management",
      "/competitions/winter-cup-1/registering",
    ];
    for (const p of publicPaths) {
      expect(isPlayerCompetitionActionPath(p), p).toBe(false);
      expect(isPlayerActionPath(p), p).toBe(false);
      expect(selectRateLimiterBucket(p, "GET"), p).toBe("page");
    }

    expect(isPlayerCompetitionActionPath("/api/v1/competitions")).toBe(false);
    expect(selectRateLimiterBucket("/api/v1/competitions", "GET")).toBe("api");
    expect(
      selectRateLimiterBucket("/api/v1/competitions/winter-cup-1", "GET"),
    ).toBe("api");
  });

  it("enforces GET/HEAD on public competition pages/APIs, Same-Origin + no-store on POST actions, and 30/min limit", async () => {
    const site = "https://warforkranked.com";
    const okNext = async () => new Response("ok", { status: 200 });

    // Public directory rejects POST with 405
    const dirPost = await runMiddleware(
      {
        request: new Request(`${site}/competitions`, { method: "POST" }),
        url: new URL(`${site}/competitions`),
        clientAddress: "198.51.100.1",
      },
      okNext,
    );
    expect(dirPost.status).toBe(405);
    expect(dirPost.headers.get("Allow")).toBe("GET, HEAD");

    // Public API rejects POST with 405 and allows OPTIONS preflight
    const apiPost = await runMiddleware(
      {
        request: new Request(`${site}/api/v1/competitions`, { method: "POST" }),
        url: new URL(`${site}/api/v1/competitions`),
        clientAddress: "198.51.100.2",
      },
      okNext,
    );
    expect(apiPost.status).toBe(405);
    expect(apiPost.headers.get("Allow")).toBe("GET, HEAD, OPTIONS");

    const apiOptions = await runMiddleware(
      {
        request: new Request(`${site}/api/v1/competitions/winter-cup`, {
          method: "OPTIONS",
        }),
        url: new URL(`${site}/api/v1/competitions/winter-cup`),
        clientAddress: "198.51.100.2",
      },
      okNext,
    );
    expect(apiOptions.status).toBe(204);

    // Cross-origin POST to /competitions/[slug]/register is rejected 403
    const crossOrigin = await runMiddleware(
      {
        request: new Request(`${site}/competitions/winter-cup/register`, {
          method: "POST",
          headers: { origin: "https://evil.example" },
        }),
        url: new URL(`${site}/competitions/winter-cup/register`),
        clientAddress: "198.51.100.3",
      },
      okNext,
    );
    expect(crossOrigin.status).toBe(403);
    expect(crossOrigin.headers.get("Cache-Control")).toBe("no-store, private");

    // Same-origin POST succeeds with no-store, private and strict CSP
    const validPost = await runMiddleware(
      {
        request: new Request(`${site}/competitions/winter-cup/register`, {
          method: "POST",
          headers: { origin: site },
        }),
        url: new URL(`${site}/competitions/winter-cup/register`),
        clientAddress: "198.51.100.4",
      },
      okNext,
    );
    expect(validPost.status).toBe(200);
    expect(validPost.headers.get("Cache-Control")).toBe("no-store, private");
    expect(validPost.headers.get("Pragma")).toBe("no-cache");

    // Dedicated competitionActionLimiter caps at 30 req/min per IP
    const rateIp = "198.51.100.250";
    let lastStatus = 0;
    for (let i = 0; i < 30; i++) {
      const r = await runMiddleware(
        {
          request: new Request(`${site}/competitions/winter-cup/checkin`, {
            method: "POST",
            headers: { origin: site },
          }),
          url: new URL(`${site}/competitions/winter-cup/checkin`),
          clientAddress: rateIp,
        },
        okNext,
      );
      lastStatus = r.status;
    }
    expect(lastStatus).toBe(200);

    const blocked = await runMiddleware(
      {
        request: new Request(`${site}/competitions/winter-cup/checkin`, {
          method: "POST",
          headers: { origin: site },
        }),
        url: new URL(`${site}/competitions/winter-cup/checkin`),
        clientAddress: rateIp,
      },
      okNext,
    );
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Retry-After")).toBeTruthy();

    expect(
      isSameOriginMutation(
        new Request(`${site}/competitions/winter-cup/checkin`, {
          method: "POST",
          headers: { referer: `${site}/competitions/winter-cup` },
        }),
        site,
      ),
    ).toBe(true);
  });
});

describe("competition message allowlists & external VOD URL safety", () => {
  it("resolves only fixed notice/error codes and blocks prototype/arbitrary values", () => {
    expect(resolveCompetitionNotice("registered")).toContain("registered");
    expect(resolveCompetitionNotice("waitlisted")).toContain("waitlist");
    expect(resolveCompetitionNotice("arbitrary text")).toBeNull();
    expect(resolveCompetitionNotice("__proto__")).toBeNull();
    expect(resolveCompetitionNotice("constructor")).toBeNull();

    expect(resolveCompetitionError("banned")).toContain("banned");
    expect(resolveCompetitionError("bracket_locked")).toContain("bracket");
    expect(resolveCompetitionError("Visit evil.example")).toBeNull();
    expect(resolveCompetitionError("toString")).toBeNull();
  });

  it("allows only https YouTube/Twitch/Vimeo VOD links", () => {
    expect(getSafeExternalVodHref("https://youtu.be/dQw4w9WgXcQ")).toBe(
      "https://youtu.be/dQw4w9WgXcQ",
    );
    expect(getSafeExternalVodHref("https://www.twitch.tv/videos/123456")).toBe(
      "https://www.twitch.tv/videos/123456",
    );
    expect(getSafeExternalVodHref("https://vimeo.com/123456")).toBe(
      "https://vimeo.com/123456",
    );
    expect(getSafeExternalVodHref("javascript:alert(1)")).toBeNull();
    expect(getSafeExternalVodHref("http://youtu.be/dQw4w9WgXcQ")).toBeNull();
    expect(getSafeExternalVodHref("https://evil.example/video")).toBeNull();
  });
});

describe("waitlist ordering & public competition queries/APIs", () => {
  beforeEach(() => {
    process.env.PUBLIC_SITE_URL = "https://warforkranked.com";
    process.env.R2_PUBLIC_BASE_URL = "https://files.warforkranked.com";
  });

  it("assigns deterministic waitlist positions preserving checked-in waitlisted players", () => {
    const positions = computeWaitlistPositions([
      {
        id: 1,
        status: "checked_in",
        wasWaitlisted: false,
        registeredAt: "2026-12-20T10:00:00Z",
      },
      {
        id: 3,
        status: "waitlisted",
        wasWaitlisted: true,
        registeredAt: "2026-12-20T10:05:00Z",
      },
      {
        id: 2,
        status: "checked_in",
        wasWaitlisted: true,
        registeredAt: "2026-12-20T10:02:00Z",
      },
      {
        id: 4,
        status: "withdrawn",
        wasWaitlisted: true,
        registeredAt: "2026-12-20T10:01:00Z",
      },
    ]);
    expect(positions.get(1)).toBeUndefined();
    expect(positions.get(4)).toBeUndefined();
    expect(positions.get(2)).toBe(1);
    expect(positions.get(3)).toBe(2);
  });

  function createSequentialMockDb(results: unknown[]): Database {
    let idx = 0;
    const buildChain = () => {
      const value = idx < results.length ? results[idx] : [];
      idx++;
      const resolved = Promise.resolve(value);
      const chain: Record<string, unknown> = {};
      for (const method of [
        "from",
        "where",
        "innerJoin",
        "leftJoin",
        "orderBy",
        "groupBy",
        "limit",
        "offset",
      ]) {
        chain[method] = () => chain;
      }
      chain.then = (
        onFulfilled?: (val: unknown) => unknown,
        onRejected?: (err: unknown) => unknown,
      ) => resolved.then(onFulfilled, onRejected);
      return chain;
    };
    return {
      select: () => buildChain(),
    } as unknown as Database;
  }

  it("listPublicCompetitions returns non-draft items with cup counts and short-circuits invalid filters", async () => {
    const emptyType = await listPublicCompetitions(createSequentialMockDb([]), {
      type: "unknown_type",
    });
    expect(emptyType).toEqual({ total: 0, page: 1, limit: 20, items: [] });

    const emptyRegion = await listPublicCompetitions(createSequentialMockDb([]), {
      superRegion: "antarctica",
    });
    expect(emptyRegion).toEqual({ total: 0, page: 1, limit: 20, items: [] });

    const emptyStatus = await listPublicCompetitions(createSequentialMockDb([]), {
      status: "draft",
    });
    expect(emptyStatus).toEqual({ total: 0, page: 1, limit: 20, items: [] });

    const mockDb = createSequentialMockDb([
      [{ total: 1 }],
      [
        {
          id: 7,
          slug: "winter-eu-1",
          type: "cup",
          title: "Winter EU Cup #1",
          description: "1v1 duel cup",
          gametype: "duel",
          superRegion: "eu",
          regions: ["eu-west", "eu-east"],
          mappoolSlugs: ["wfdm2", "wfdm6"],
          startsAt: new Date("2026-12-28T18:00:00Z"),
          endsAt: null,
          status: "registration",
          winnerSteamId: null,
          runnerUpSteamId: null,
          thirdPlaceSteamId: null,
          startedAt: null,
          completedAt: null,
        },
      ],
      [
        {
          competitionId: 7,
          format: "double_elim",
          checkInOpensAt: new Date("2026-12-28T17:30:00Z"),
          checkInClosesAt: new Date("2026-12-28T18:00:00Z"),
          minPlayers: 4,
          maxPlayers: 16,
          seedingMode: "auto_ordinal",
          allowAnyMapAutoPull: false,
          hasThirdPlaceMatch: false,
          grandFinalMode: "bracket_reset",
          ceremonialDmEnabled: false,
          ceremonialDmDeterminesSeeding: false,
          ceremonialDmMap: null,
          ceremonialDmTimeLimitMin: 10,
          vetoMode: "none",
          vetoVenue: "either",
          bestOfRulesJson: createDefaultCupBestOfRules(3),
          autoProvisionServers: true,
          bracketGeneratedAt: null,
        },
      ],
      [
        { competitionId: 7, status: "registered", wasWaitlisted: false, cnt: 12 },
        { competitionId: 7, status: "checked_in", wasWaitlisted: false, cnt: 4 },
        { competitionId: 7, status: "waitlisted", wasWaitlisted: true, cnt: 3 },
      ],
      [], // slurRules
      [], // slurAllowlist
    ]);

    const res = await listPublicCompetitions(mockDb, {
      type: "cup",
      status: "upcoming",
      superRegion: "eu",
    });
    expect(res.total).toBe(1);
    expect(res.items[0]?.slug).toBe("winter-eu-1");
    expect(res.items[0]?.cup?.mainCount).toBe(16);
    expect(res.items[0]?.cup?.waitlistCount).toBe(3);
  });

  it("getPublicCompetitionDetail redacts obscured demos, hides hidden matches, filters external VOD URLs, and omits private fields", async () => {
    const p1 = "76561198000000001";
    const p2 = "76561198000000002";
    const futureExp = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);

    const mockDb = createSequentialMockDb([
      // 1. competition
      [
        {
          id: 9,
          slug: "spring-eu-cup",
          type: "cup",
          title: "Spring EU Cup",
          description: "Double elim test",
          gametype: "duel",
          superRegion: "eu",
          regions: ["eu-west"],
          mappoolSlugs: ["wfdm2"],
          startsAt: new Date("2026-12-29T18:00:00Z"),
          endsAt: null,
          status: "in_progress",
          winnerSteamId: null,
          runnerUpSteamId: null,
          thirdPlaceSteamId: null,
          startedAt: new Date("2026-12-29T18:05:00Z"),
          completedAt: null,
        },
      ],
      // 2. cupSettings
      [
        {
          competitionId: 9,
          format: "single_elim",
          checkInOpensAt: new Date("2026-12-29T17:30:00Z"),
          checkInClosesAt: new Date("2026-12-29T18:00:00Z"),
          minPlayers: 2,
          maxPlayers: 8,
          seedingMode: "auto_ordinal",
          allowAnyMapAutoPull: false,
          hasThirdPlaceMatch: false,
          grandFinalMode: "upper_advantage",
          ceremonialDmEnabled: true,
          ceremonialDmDeterminesSeeding: true,
          ceremonialDmMap: "wfdm2",
          ceremonialDmTimeLimitMin: 10,
          vetoMode: "ban_first",
          vetoVenue: "either",
          bestOfRulesJson: createDefaultCupBestOfRules(3),
          autoProvisionServers: true,
          bracketGeneratedAt: new Date("2026-12-29T18:01:00Z"),
        },
      ],
      // 3. cupRegistrations
      [
        {
          id: 1,
          steamId: p1,
          status: "checked_in",
          wasWaitlisted: false,
          seed: 1,
          seedOrdinalSnapshot: 24.5,
          seedRatingSnapshot: 1620,
          seedRegionSnapshot: "eu-west",
          registeredAt: new Date("2026-12-28T10:00:00Z"),
          checkedInAt: new Date("2026-12-29T17:35:00Z"),
        },
        {
          id: 2,
          steamId: p2,
          status: "checked_in",
          wasWaitlisted: false,
          seed: 2,
          seedOrdinalSnapshot: 20.1,
          seedRatingSnapshot: 1500,
          seedRegionSnapshot: "eu-west",
          registeredAt: new Date("2026-12-28T10:01:00Z"),
          checkedInAt: new Date("2026-12-29T17:36:00Z"),
        },
        {
          id: 3,
          steamId: "76561198000000099",
          status: "withdrawn",
          wasWaitlisted: false,
          seed: null,
          seedOrdinalSnapshot: null,
          seedRatingSnapshot: null,
          seedRegionSnapshot: null,
          registeredAt: new Date("2026-12-28T10:02:00Z"),
          checkedInAt: null,
        },
      ],
      // 4. cupMatches
      [
        {
          id: 100,
          matchKey: "W1-1",
          bracketSection: "winners",
          roundNumber: 1,
          matchOrder: 1,
          stageLabel: "Final",
          bestOf: 3,
          player1MapAdvantage: 1,
          status: "in_progress",
          player1SteamId: p1,
          player1Seed: 1,
          player1Wins: 1,
          player2SteamId: p2,
          player2Seed: 2,
          player2Wins: 0,
          winnerSteamId: null,
          loserSteamId: null,
          isWalkover: false,
          manualOverride: false,
          nextWinnerMatchId: null,
          nextWinnerSlot: null,
          nextLoserMatchId: null,
          nextLoserSlot: null,
          serverId: 10,
          externalVodUrl: "javascript:alert(1)",
          readyAt: new Date("2026-12-29T18:02:00Z"),
          startedAt: new Date("2026-12-29T18:05:00Z"),
          completedAt: null,
        },
      ],
      // 5. cupMatchGames (1 visible obscured-player game + 1 hidden match)
      [
        {
          id: 201,
          cupMatchId: 100,
          gameNumber: 1,
          matchId: 501,
          mapName: "wfdm2",
          player1Score: 14,
          player2Score: 9,
          winnerSteamId: p1,
          forfeit: false,
          source: "auto_pulled",
          playedAt: new Date("2026-12-29T18:15:00Z"),
        },
        {
          id: 202,
          cupMatchId: 100,
          gameNumber: 2,
          matchId: 502,
          mapName: "wfdm2",
          player1Score: 12,
          player2Score: 5,
          winnerSteamId: p1,
          forfeit: false,
          source: "auto_pulled",
          playedAt: new Date("2026-12-29T18:25:00Z"),
        },
      ],
      // 5b. cupMatchVetoes
      [
        {
          cupMatchId: 100,
          mode: "ban_first",
          venue: "discord",
          status: "completed",
          poolMaps: ["wfdm2", "wfdm6", "wfda1"],
          maxMaps: 2,
          coinTossWinnerSteamId: p1,
          firstActorSteamId: p1,
          secondActorSteamId: p2,
          currentStepIndex: 2,
          stepsJson: [
            { stepIndex: 0, action: "ban", actor: "A", actorSteamId: p1, mapSlug: "wfdm6" },
            { stepIndex: 1, action: "pick", actor: "B", actorSteamId: p2, mapSlug: "wfdm2" },
            { stepIndex: 2, action: "decider", actor: "auto", actorSteamId: null, mapSlug: "wfda1" },
          ],
          pickedMaps: ["wfdm2", "wfda1"],
          bannedMaps: ["wfdm6"],
          startedAt: new Date("2026-12-29T18:01:00Z"),
          completedAt: new Date("2026-12-29T18:03:00Z"),
        },
      ],
      // 5c. cupCeremonialDm
      [
        {
          status: "completed",
          mapName: "wfdm2",
          timeLimitMin: 10,
          serverId: null,
          matchId: null,
          startedAt: new Date("2026-12-29T17:45:00Z"),
          completedAt: new Date("2026-12-29T17:55:00Z"),
        },
      ],
      // 5d. cupCeremonialDmResults
      [
        {
          id: 1,
          steamId: p1,
          placement: 1,
          score: 35,
          frags: 35,
          deaths: 12,
          suicides: 0,
          damageGiven: 4200,
          source: "auto_pulled",
        },
      ],
      // 6. cupVods
      [
        {
          id: 301,
          cupMatchId: 100,
          povMode: "player1",
          povSteamId: p1,
          tier: "720p60",
          codec: "h264",
          includeTitleCards: true,
          status: "ready",
          progressPct: 100,
          stageText: "done",
          r2Key: "competitions/vods/2026/12/comp_9_match_100_vod_301.mp4",
          fileSizeBytes: 12345678,
          durationSec: 600,
          chaptersJson: [{ title: "Map 1: wfdm2", startSec: 0, timestamp: "00:00" }],
          expiresAt: futureExp,
          createdAt: new Date("2026-12-29T18:30:00Z"),
          completedAt: new Date("2026-12-29T18:35:00Z"),
        },
      ],
      // 7. maps
      [{ slug: "wfdm2", displayName: "wfdm2", thumbnailR2Key: null }],
      // 8. linkedMatchRows
      [
        {
          id: 501,
          matchUuid: "uuid-501",
          gametype: "duel",
          mapName: "wfdm2",
          startedAt: new Date("2026-12-29T18:05:00Z"),
          isHidden: false,
          demoFilename: "secret_name.wfdz22",
          demoR2Key: "demos/uuid-501.wfdz22",
          demoSizeBytes: 999999,
        },
        {
          id: 502,
          matchUuid: "uuid-502",
          gametype: "duel",
          mapName: "wfdm2",
          startedAt: new Date("2026-12-29T18:16:00Z"),
          isHidden: true,
          demoFilename: "hidden.wfdz22",
          demoR2Key: "demos/uuid-502.wfdz22",
          demoSizeBytes: 888888,
        },
      ],
      // 9. linkedParticipantRows
      [
        { matchId: 501, steamId: p1, nameRaw: "Alpha", nameClean: "Alpha" },
        { matchId: 501, steamId: p2, nameRaw: "ObscuredDude", nameClean: "ObscuredDude" },
      ],
      // 10. assignedServerRows
      [
        {
          id: 10,
          slug: "eu-de-1",
          name: "EU DE #1",
          host: "198.51.100.10",
          udpPort: 44400,
          region: "eu-west",
        },
      ],
      // 11. fetchPlayerNamesMap (players + steamPlayerSummaries)
      [
        { steamId: p1, latestName: "Alpha", latestNameRaw: "Alpha" },
        { steamId: p2, latestName: "ObscuredDude", latestNameRaw: "ObscuredDude" },
      ],
      [],
      // 12..16 loadPublicModerationContext: rules, allowlist, playerModeration, playerBans, playerProfiles
      [],
      [],
      [
        {
          steamId: p2,
          obscureName: true,
          lockSocials: false,
          lockProfile: false,
          displayNameOverride: "Player #2",
        },
      ],
      [],
      [],
    ]);

    const detail = await getPublicCompetitionDetail(mockDb, "spring-eu-cup");
    expect(detail).not.toBeNull();
    expect(detail!.registrations).toHaveLength(2);
    expect(detail!.registrations.every((r) => r.status !== "withdrawn")).toBe(true);
    expect(detail!.competition.cup?.mainCount).toBe(2);
    expect(detail!.servers).toHaveLength(1);
    expect(detail!.servers[0]?.region).toBe("eu-west"); // NA server filtered out

    const m = detail!.matches[0]!;
    expect(m.externalVodUrl).toBeNull(); // javascript: rejected
    expect(m.player2?.nameClean).toBe("Player #2");
    expect(m.player1MapAdvantage).toBe(1);
    expect(m.veto).toMatchObject({
      mode: "ban_first",
      venue: "discord",
      status: "completed",
      pickedMaps: ["wfdm2", "wfda1"],
      bannedMaps: ["wfdm6"],
    });
    expect(detail!.competition.cup?.grandFinalMode).toBe("upper_advantage");
    expect(detail!.ceremonialDm).toMatchObject({
      status: "completed",
      mapName: "wfdm2",
      timeLimitMin: 10,
    });
    expect(detail!.ceremonialDm?.results).toHaveLength(1);
    expect(detail!.ceremonialDm?.results[0]?.score).toBe(35);
    expect("adminNote" in m).toBe(false);

    // Game 1: obscured participant suppresses demo download
    const g1 = m.games[0]!;
    expect(g1.matchId).toBe(501);
    expect(g1.demoUrl).toBeNull();
    expect(g1.demoFilename).toBeNull();

    // Game 2: hidden match hides link and demo
    const g2 = m.games[1]!;
    expect(g2.matchId).toBeNull();
    expect(g2.demoUrl).toBeNull();

    // VOD exposes downloadUrl & chaptersText, omits r2Key/requestedBySteamId
    const vod = m.vods[0]!;
    expect(vod.downloadUrl).toBe(
      "https://files.warforkranked.com/competitions/vods/2026/12/comp_9_match_100_vod_301.mp4",
    );
    expect(vod.chaptersText).toBe("00:00 Map 1: wfdm2");
    expect("r2Key" in vod).toBe(false);
    expect("requestedBySteamId" in vod).toBe(false);
  });

  it("API routes return 404 on invalid/reserved slugs without hitting DB", async () => {
    const resInvalid = await getCompetitionDetailApi({
      params: { slug: "manage" },
    } as never);
    expect(resInvalid.status).toBe(404);

    const resBad = await getCompetitionDetailApi({
      params: { slug: "INVALID SLUG!" },
    } as never);
    expect(resBad.status).toBe(404);

    expect(typeof getCompetitionsApi).toBe("function");
  });
});

describe("player cup registration, waitlist, withdraw & check-in POST handlers", () => {
  const site = "https://warforkranked.com";
  const steamId = "76561198000000042";

  function makeFormRequest(path: string, fields: Record<string, string>, acceptJson = true) {
    const form = new URLSearchParams(fields);
    const headers: Record<string, string> = {
      origin: site,
      "content-type": "application/x-www-form-urlencoded",
    };
    if (acceptJson) headers.accept = "application/json";
    return new Request(`${site}${path}`, {
      method: "POST",
      headers,
      body: form.toString(),
    });
  }

  function createMutatingMockDb(selectResults: unknown[]) {
    let idx = 0;
    const inserted: unknown[] = [];
    const updated: unknown[] = [];

    const makeSelectChain = () => {
      const value = idx < selectResults.length ? selectResults[idx] : [];
      idx++;
      const resolved = Promise.resolve(value);
      const chain: Record<string, unknown> = {};
      for (const m of ["from", "where", "limit", "orderBy", "groupBy"]) {
        chain[m] = () => chain;
      }
      chain.then = (
        onFulfilled?: (val: unknown) => unknown,
        onRejected?: (err: unknown) => unknown,
      ) => resolved.then(onFulfilled, onRejected);
      return chain;
    };

    const db = {
      select: () => makeSelectChain(),
      execute: async () => undefined,
      insert: () => ({
        values: async (val: unknown) => {
          inserted.push(val);
        },
      }),
      update: () => ({
        set: (val: unknown) => {
          updated.push(val);
          return {
            where: async () => undefined,
          };
        },
      }),
    } as unknown as Database;

    return { db, inserted, updated };
  }

  beforeEach(() => {
    process.env.PUBLIC_SITE_URL = site;
    mockPlayerState.hasCookie = true;
    mockPlayerState.session = {
      steamId,
      csrfToken: "good-csrf",
      tokenHash: "hash",
      expiresAt: new Date(Date.now() + 60_000),
    };
    mockPlayerState.csrfValid = true;
    mockPlayerState.banned = false;
  });

  it("rejects unauthenticated and invalid-CSRF requests with 401/403", async () => {
    mockPlayerState.hasCookie = false;
    const unauth = await postCompetitionRegister({
      params: { slug: "winter-eu-1" },
      request: makeFormRequest("/competitions/winter-eu-1/register", { _csrf: "x" }),
    } as never);
    expect(unauth.status).toBe(401);

    mockPlayerState.hasCookie = true;
    mockPlayerState.csrfValid = false;
    const badCsrf = await postCompetitionCheckIn({
      params: { slug: "winter-eu-1" },
      request: makeFormRequest("/competitions/winter-eu-1/checkin", { _csrf: "bad" }),
    } as never);
    expect(badCsrf.status).toBe(403);
  });

  it("blocks actively banned players from registering and checking in", async () => {
    mockPlayerState.banned = true;
    const regMock = createMutatingMockDb([
      [{ id: 7, type: "cup", status: "registration" }],
      [{ maxPlayers: 16, bracketGeneratedAt: null }],
      [], // no existing registration
    ]);
    mockPlayerState.txDb = regMock.db;

    const regRes = await postCompetitionRegister({
      params: { slug: "winter-eu-1" },
      request: makeFormRequest("/competitions/winter-eu-1/register", {
        _csrf: "good-csrf",
        action: "register",
      }),
    } as never);
    expect(regRes.status).toBe(403);
    expect(await regRes.json()).toMatchObject({ ok: false, code: "banned" });
    expect(regMock.inserted).toHaveLength(0);

    const checkinMock = createMutatingMockDb([
      [{ id: 7, type: "cup", status: "check_in" }],
    ]);
    mockPlayerState.txDb = checkinMock.db;

    const ciRes = await postCompetitionCheckIn({
      params: { slug: "winter-eu-1" },
      request: makeFormRequest("/competitions/winter-eu-1/checkin", {
        _csrf: "good-csrf",
      }),
    } as never);
    expect(ciRes.status).toBe(403);
    expect(await ciRes.json()).toMatchObject({ ok: false, code: "banned" });
    expect(checkinMock.updated).toHaveLength(0);
  });

  it("blocks merged alt accounts from registering for a cup", async () => {
    const mergedMock = createMutatingMockDb([
      [{ id: 7, type: "cup", status: "registration" }],
      [{ maxPlayers: 16, bracketGeneratedAt: null }],
      [], // no existing registration
      [{ primarySteamId: "76561198346678233" }], // alt is linked to primary
    ]);
    mockPlayerState.txDb = mergedMock.db;

    const regRes = await postCompetitionRegister({
      params: { slug: "winter-eu-1" },
      request: makeFormRequest("/competitions/winter-eu-1/register", {
        _csrf: "good-csrf",
        action: "register",
      }),
    } as never);
    expect(regRes.status).toBe(403);
    expect(await regRes.json()).toMatchObject({
      ok: false,
      code: "account_merged",
    });
    expect(mergedMock.inserted).toHaveLength(0);
  });

  it("places players on waitlist when main roster is full and allows waitlisted check-in preserving wasWaitlisted", async () => {
    const fullMock = createMutatingMockDb([
      [{ id: 7, type: "cup", status: "registration" }],
      [{ maxPlayers: 16, bracketGeneratedAt: null }],
      [], // no existing registration
      [], // not a merged alt account
      [{ total: 16 }], // main roster full
    ]);
    mockPlayerState.txDb = fullMock.db;

    const regRes = await postCompetitionRegister({
      params: { slug: "winter-eu-1" },
      request: makeFormRequest("/competitions/winter-eu-1/register", {
        _csrf: "good-csrf",
        action: "register",
      }),
    } as never);
    expect(regRes.status).toBe(200);
    expect(await regRes.json()).toMatchObject({
      ok: true,
      code: "waitlisted",
      status: "waitlisted",
    });
    expect(fullMock.inserted[0]).toMatchObject({
      steamId,
      status: "waitlisted",
      wasWaitlisted: true,
    });

    const ciMock = createMutatingMockDb([
      [{ id: 7, type: "cup", status: "check_in" }],
      [{ bracketGeneratedAt: null }],
      [{ id: 55, status: "waitlisted" }],
    ]);
    mockPlayerState.txDb = ciMock.db;

    const ciRes = await postCompetitionCheckIn({
      params: { slug: "winter-eu-1" },
      request: makeFormRequest("/competitions/winter-eu-1/checkin", {
        _csrf: "good-csrf",
      }),
    } as never);
    expect(ciRes.status).toBe(200);
    expect(await ciRes.json()).toMatchObject({
      ok: true,
      code: "checked_in",
      status: "checked_in",
    });
    expect(ciMock.updated[0]).toMatchObject({ status: "checked_in" });
    expect("wasWaitlisted" in (ciMock.updated[0] as Record<string, unknown>)).toBe(
      false,
    );
  });

  it("blocks withdrawing after bracket lock and allows withdrawing before lock", async () => {
    const lockedMock = createMutatingMockDb([
      [{ id: 7, type: "cup", status: "in_progress" }],
      [{ maxPlayers: 16, bracketGeneratedAt: new Date() }],
      [{ id: 55, status: "checked_in", wasWaitlisted: false }],
    ]);
    mockPlayerState.txDb = lockedMock.db;

    const lockedRes = await postCompetitionRegister({
      params: { slug: "winter-eu-1" },
      request: makeFormRequest("/competitions/winter-eu-1/register", {
        _csrf: "good-csrf",
        action: "withdraw",
      }),
    } as never);
    expect(lockedRes.status).toBe(409);
    expect(await lockedRes.json()).toMatchObject({
      ok: false,
      code: "bracket_locked",
    });

    const openMock = createMutatingMockDb([
      [{ id: 7, type: "cup", status: "registration" }],
      [{ maxPlayers: 16, bracketGeneratedAt: null }],
      [{ id: 55, status: "registered", wasWaitlisted: false }],
    ]);
    mockPlayerState.txDb = openMock.db;

    const openRes = await postCompetitionRegister({
      params: { slug: "winter-eu-1" },
      request: makeFormRequest("/competitions/winter-eu-1/register", {
        _csrf: "good-csrf",
        action: "withdraw",
      }),
    } as never);
    expect(openRes.status).toBe(200);
    expect(await openRes.json()).toMatchObject({
      ok: true,
      code: "withdrawn",
      status: "withdrawn",
    });
    expect(openMock.updated[0]).toMatchObject({
      status: "withdrawn",
      seed: null,
      checkedInAt: null,
    });
  });

  it("redirects back to /competitions with filters when returnTo is valid, and rejects unsafe returnTo", async () => {
    const { sanitizeCompetitionReturnPath } = await import(
      "../src/lib/competitions/actionAuth.js"
    );
    expect(sanitizeCompetitionReturnPath("/competitions", "winter-eu-1")).toBe(
      "/competitions",
    );
    expect(
      sanitizeCompetitionReturnPath(
        "/competitions?status=upcoming&super_region=eu&notice=old",
        "winter-eu-1",
      ),
    ).toBe("/competitions?status=upcoming&super_region=eu");
    expect(
      sanitizeCompetitionReturnPath("https://evil.example/competitions", "winter-eu-1"),
    ).toBe("/competitions/winter-eu-1");
    expect(
      sanitizeCompetitionReturnPath("//evil.example/competitions", "winter-eu-1"),
    ).toBe("/competitions/winter-eu-1");
    expect(
      sanitizeCompetitionReturnPath("/admin/competitions", "winter-eu-1"),
    ).toBe("/competitions/winter-eu-1");

    const openMock = createMutatingMockDb([
      [{ id: 10, type: "cup", status: "registration" }],
      [{ maxPlayers: 16, bracketGeneratedAt: null }],
      [{ id: 77, status: "registered", wasWaitlisted: false }],
    ]);
    mockPlayerState.txDb = openMock.db;

    const redirectRes = await postCompetitionRegister({
      params: { slug: "winter-eu-1" },
      request: makeFormRequest(
        "/competitions/winter-eu-1/register",
        {
          _csrf: "good-csrf",
          action: "withdraw",
          returnTo: "/competitions?status=upcoming",
        },
        false,
      ),
    } as never);
    expect(redirectRes.status).toBe(303);
    expect(redirectRes.headers.get("Location")).toBe(
      "/competitions?status=upcoming&notice=withdrawn",
    );
  });
});

describe("competition page structure & strict CSP compliance", () => {
  const astroFiles = [
    "src/pages/competitions/index.astro",
    "src/pages/competitions/[slug].astro",
    "src/components/competitions/CupDetail.astro",
  ];
  const jsFiles = [
    "public/js/competition-time.js",
    "public/js/competition-detail.js",
    "public/js/competition-list.js",
  ];

  it("places Participants & Seeds tab before Bracket with smart default and shows all maps alphabetically on /competitions", () => {
    const cupDetail = readFileSync(
      resolve(WEB_ROOT, "src/components/competitions/CupDetail.astro"),
      "utf8",
    );
    const participantsTabIdx = cupDetail.indexOf('id="tab-participants"');
    const bracketTabIdx = cupDetail.indexOf('id="tab-bracket"');
    expect(participantsTabIdx).toBeGreaterThan(-1);
    expect(bracketTabIdx).toBeGreaterThan(participantsTabIdx);
    expect(cupDetail).toContain('const defaultTab = matches.length > 0 ? "bracket" : "participants";');
    expect(cupDetail).toContain('.filter((r) => r.status !== "withdrawn")');
    expect(cupDetail).toContain("Participants &amp; Seeds ({sortedRegistrations.length})");

    const compList = readFileSync(
      resolve(WEB_ROOT, "src/pages/competitions/index.astro"),
      "utf8",
    );
    expect(compList).toContain('Cache-Control", "no-store, private"');
    expect(compList).not.toContain("slugs.slice(0, 4)");
  });

  it("contains zero inline <script> tags, zero inline style attributes, and zero inline event handlers", () => {
    for (const rel of astroFiles) {
      const content = readFileSync(resolve(WEB_ROOT, rel), "utf8");
      // Every <script tag must reference an external src="/js/..." and never use is:inline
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

  it("keeps external competition scripts free of DOM-XSS sinks and inline style mutations", () => {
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
