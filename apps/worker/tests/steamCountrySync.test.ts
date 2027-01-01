import { describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { MatchLog } from "@warfork-ranked/shared";
import type { Database } from "@warfork-ranked/db";
import {
  DEFAULT_STEAM_COUNTRY_SYNC_INTERVAL_MS,
  DEFAULT_STEAM_COUNTRY_SYNC_MAX_BATCHES,
  DEFAULT_STEAM_COUNTRY_SYNC_TTL_HOURS,
  parseWorkerEnv,
} from "../src/env.js";
import { parseSyncSteamCountriesArgs } from "../src/cli/syncSteamCountries.js";
import {
  generateApiToken,
  hashApiToken,
  type AuthenticatedServer,
} from "../src/http/auth.js";
import {
  createInternalApiServer,
  startInternalApiServer,
  stopInternalApiServer,
} from "../src/http/server.js";
import { ingestMatch, type IngestMatchResult } from "../src/ingest/processor.js";
import type { Logger } from "../src/logger.js";
import {
  pollServerSftp,
  type SftpClientLike,
  type SftpFileEntry,
  type SftpServerTarget,
} from "../src/sftp/poller.js";
import {
  AUTH_ERROR_BACKOFF_MS,
  INITIAL_TRANSIENT_BACKOFF_MS,
  MAX_TRANSIENT_BACKOFF_MS,
  applySteamCountryUpdates,
  createSteamCountrySyncController,
  selectSteamCountrySyncBatch,
  syncSteamCountriesCycle,
  type SteamCountrySyncCandidate,
} from "../src/steam/countrySync.js";
import {
  STEAM_PLAYER_SUMMARIES_MAX_BATCH,
  fetchSteamPlayerCountries,
  redactSteamApiKey,
} from "../src/steam/playerSummaries.js";

const TEST_API_KEY = "SUPER_SECRET_STEAM_API_KEY_987654321";

function createTestLogger() {
  const entries: Array<{
    level: string;
    event: string;
    fields?: Record<string, unknown>;
  }> = [];

  const logger: Logger = {
    debug: (event, fields) => entries.push({ level: "debug", event, fields }),
    info: (event, fields) => entries.push({ level: "info", event, fields }),
    warn: (event, fields) => entries.push({ level: "warn", event, fields }),
    error: (event, fields) => entries.push({ level: "error", event, fields }),
  };

  return { logger, entries };
}

function makeSteamId(index: number): string {
  return `76561198${String(index).padStart(9, "0")}`;
}

function createSampleMatchLog(overrides: Partial<MatchLog> = {}): MatchLog {
  return {
    schemaVersion: 1,
    matchUuid: "1787850600_duel_wfdm12_a4f9c2",
    serverSlug: "eu-duel-1",
    gametype: "duel",
    gametypeVariant: "duel_ranked",
    map: "wfdm12",
    startedAt: "2026-08-27T17:10:00Z",
    endedAt: "2026-08-27T17:20:00Z",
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
        score: 14,
        players: [
          {
            steamId: "76561198000000001",
            clientNum: 0,
            rawName: "^1ESCAPE^7 twinks",
            isBot: false,
            score: 14,
            frags: 14,
            deaths: 9,
            suicides: 0,
            damageGiven: 2840,
            damageTaken: 2110,
            healthTaken: 825,
            armorTaken: 1150,
            items: {
              megaHealth: 6,
              redArmor: 8,
              yellowArmor: 11,
              greenArmor: 5,
              armorShards: 19,
            },
            weapons: {},
          },
        ],
      },
      {
        teamIndex: 1,
        score: 9,
        players: [
          {
            steamId: "76561198000000002",
            clientNum: 1,
            rawName: "^4TETO^7 Maine",
            isBot: false,
            score: 9,
            frags: 9,
            deaths: 14,
            suicides: 1,
            damageGiven: 2110,
            damageTaken: 2840,
            healthTaken: 640,
            armorTaken: 890,
            items: {
              megaHealth: 3,
              redArmor: 4,
              yellowArmor: 9,
              greenArmor: 7,
              armorShards: 12,
            },
            weapons: {},
          },
        ],
      },
    ],
    ...overrides,
  };
}

function sendHttpRequest(
  port: number,
  path: string,
  options: {
    method: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: options.method,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

describe("Worker env & CLI parsing for Steam country sync", () => {
  it("treats empty or placeholder STEAM_WEB_API_KEY as undefined and parses defaults", () => {
    const emptyEnv = parseWorkerEnv({});
    expect(emptyEnv.steamWebApiKey).toBeUndefined();
    expect(emptyEnv.steamCountrySyncIntervalMs).toBe(
      DEFAULT_STEAM_COUNTRY_SYNC_INTERVAL_MS,
    );
    expect(emptyEnv.steamCountrySyncTtlHours).toBe(
      DEFAULT_STEAM_COUNTRY_SYNC_TTL_HOURS,
    );
    expect(emptyEnv.steamCountrySyncMaxBatches).toBe(
      DEFAULT_STEAM_COUNTRY_SYNC_MAX_BATCHES,
    );

    const placeholderEnv = parseWorkerEnv({
      STEAM_WEB_API_KEY: "your_steam_web_api_key",
    });
    expect(placeholderEnv.steamWebApiKey).toBeUndefined();

    const configuredEnv = parseWorkerEnv({
      STEAM_WEB_API_KEY: `  ${TEST_API_KEY}  `,
      STEAM_COUNTRY_SYNC_INTERVAL_MS: "3600000",
      STEAM_COUNTRY_SYNC_TTL_HOURS: "72",
      STEAM_COUNTRY_SYNC_MAX_BATCHES: "10",
    });
    expect(configuredEnv.steamWebApiKey).toBe(TEST_API_KEY);
    expect(configuredEnv.steamCountrySyncIntervalMs).toBe(3_600_000);
    expect(configuredEnv.steamCountrySyncTtlHours).toBe(72);
    expect(configuredEnv.steamCountrySyncMaxBatches).toBe(10);
  });

  it("parses syncSteamCountries CLI flags and rejects invalid limits", () => {
    expect(parseSyncSteamCountriesArgs([])).toEqual({
      dryRun: false,
      force: false,
      limit: undefined,
    });
    expect(
      parseSyncSteamCountriesArgs(["--dry-run", "--force", "--limit", "250"]),
    ).toEqual({
      dryRun: true,
      force: true,
      limit: 250,
    });
    expect(parseSyncSteamCountriesArgs(["--limit=50"])).toEqual({
      dryRun: false,
      force: false,
      limit: 50,
    });
    expect(() => parseSyncSteamCountriesArgs(["--limit", "0"])).toThrow();
    expect(() => parseSyncSteamCountriesArgs(["--limit=abc"])).toThrow();
  });
});

describe("fetchSteamPlayerCountries & redactSteamApiKey", () => {
  it("redacts key query parameters case-insensitively", () => {
    const raw = `GET https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v0002/?KEY=${TEST_API_KEY}&steamids=76561198000000001 failed`;
    const redacted = redactSteamApiKey(raw);
    expect(redacted).not.toContain(TEST_API_KEY);
    expect(redacted).toContain("key=[REDACTED]&steamids=76561198000000001");
  });

  it("batches up to 100 SteamID64s, normalizes ISO codes, maps non-catalog codes and private/missing profiles to null, and ignores unrequested steamids", async () => {
    const ids = Array.from({ length: STEAM_PLAYER_SUMMARIES_MAX_BATCH }, (_, i) =>
      makeSteamId(i + 1),
    );
    // Include a duplicate and an invalid SteamID to confirm dedupe + validation
    const input = [...ids, ids[0]!, "not-a-steam-id"];

    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const urlStr = String(url);
      expect(urlStr).toContain(`key=${TEST_API_KEY}`);
      return new Response(
        JSON.stringify({
          response: {
            players: [
              { steamid: ids[0], communityvisibilitystate: 3, loccountrycode: "de" },
              { steamid: ids[1], communityvisibilitystate: 3, loccountrycode: "US" },
              { steamid: ids[2], communityvisibilitystate: 3, loccountrycode: "XK" },
              { steamid: ids[3], communityvisibilitystate: 1 }, // private, no loccountrycode
              // ids[4..99] omitted by Steam
              { steamid: makeSteamId(999999), loccountrycode: "FR" }, // unrequested
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const result = await fetchSteamPlayerCountries(input, TEST_API_KEY, {
      fetchFn: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.countriesBySteamId.size).toBe(100);
      expect(result.returnedCount).toBe(4);
      expect(result.countriesBySteamId.get(ids[0]!)).toBe("DE");
      expect(result.countriesBySteamId.get(ids[1]!)).toBe("US");
      expect(result.countriesBySteamId.get(ids[2]!)).toBeNull(); // non-catalog "XK"
      expect(result.countriesBySteamId.get(ids[3]!)).toBeNull(); // private
      expect(result.countriesBySteamId.get(ids[4]!)).toBeNull(); // missing from response
      expect(result.countriesBySteamId.has(makeSteamId(999999))).toBe(false);
    }
  });

  it("throws when more than 100 unique valid SteamID64s are passed", async () => {
    const ids = Array.from({ length: 101 }, (_, i) => makeSteamId(i + 1));
    await expect(
      fetchSteamPlayerCountries(ids, TEST_API_KEY),
    ).rejects.toThrow(/at most 100/i);
  });

  it("classifies 429, 401, 403, 500, malformed JSON, schema mismatch, and network/timeout errors without leaking the API key", async () => {
    const id = makeSteamId(1);

    const cases: Array<{
      name: string;
      fetchFn: typeof fetch;
      expectedKind: "rate_limited" | "auth_error" | "transient_error";
      expectedStatus?: number;
    }> = [
      {
        name: "HTTP 429",
        fetchFn: vi.fn(async () => new Response("Too Many Requests", { status: 429 })),
        expectedKind: "rate_limited",
        expectedStatus: 429,
      },
      {
        name: "HTTP 401",
        fetchFn: vi.fn(async () => new Response("Unauthorized", { status: 401 })),
        expectedKind: "auth_error",
        expectedStatus: 401,
      },
      {
        name: "HTTP 403",
        fetchFn: vi.fn(async () => new Response("Forbidden", { status: 403 })),
        expectedKind: "auth_error",
        expectedStatus: 403,
      },
      {
        name: "HTTP 500",
        fetchFn: vi.fn(async () => new Response("Server Error", { status: 500 })),
        expectedKind: "transient_error",
        expectedStatus: 500,
      },
      {
        name: "Malformed JSON",
        fetchFn: vi.fn(async () => new Response("{not json", { status: 200 })),
        expectedKind: "transient_error",
        expectedStatus: 200,
      },
      {
        name: "Schema mismatch",
        fetchFn: vi.fn(
          async () => new Response(JSON.stringify({ response: { nope: true } }), { status: 200 }),
        ),
        expectedKind: "transient_error",
        expectedStatus: 200,
      },
      {
        name: "Network / timeout error containing key",
        fetchFn: vi.fn(async (url) => {
          throw new Error(`request to ${String(url)} timed out`);
        }),
        expectedKind: "transient_error",
      },
    ];

    for (const tc of cases) {
      const res = await fetchSteamPlayerCountries([id], TEST_API_KEY, {
        fetchFn: tc.fetchFn,
      });
      expect(res.ok, tc.name).toBe(false);
      if (!res.ok) {
        expect(res.kind, tc.name).toBe(tc.expectedKind);
        if (tc.expectedStatus !== undefined) {
          expect(res.status, tc.name).toBe(tc.expectedStatus);
        }
        expect(res.message, tc.name).not.toContain(TEST_API_KEY);
      }
    }
  });
});

describe("selectSteamCountrySyncBatch, applySteamCountryUpdates & syncSteamCountriesCycle", () => {
  it("prioritizes unsynced rows before stale rows and returns empty when fresh", async () => {
    const unsynced: SteamCountrySyncCandidate[] = [
      { steamId: makeSteamId(1), countryCode: null },
    ];
    const stale: SteamCountrySyncCandidate[] = [
      { steamId: makeSteamId(2), countryCode: "DE" },
    ];

    const calls: Array<{ limit: number }> = [];
    let queryCount = 0;
    const mockDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: async (limit: number) => {
                calls.push({ limit });
                queryCount += 1;
                return queryCount === 1 ? unsynced : stale;
              },
            }),
          }),
        }),
      }),
    } as unknown as Database;

    const batch = await selectSteamCountrySyncBatch(mockDb, {
      limit: 5,
      ttlHours: 168,
      now: new Date("2026-09-01T00:00:00Z"),
    });

    expect(calls).toEqual([{ limit: 5 }, { limit: 4 }]);
    expect(batch).toEqual([...unsynced, ...stale]);

    // When onlyUnsynced is true, stale query is skipped
    queryCount = 0;
    calls.length = 0;
    const onlyUnsyncedBatch = await selectSteamCountrySyncBatch(mockDb, {
      limit: 5,
      ttlHours: 168,
      onlyUnsynced: true,
    });
    expect(calls).toEqual([{ limit: 5 }]);
    expect(onlyUnsyncedBatch).toEqual(unsynced);
  });

  it("updates players atomically inside a transaction with parameterized SQL", async () => {
    const executedQueries: unknown[] = [];
    const mockDb = {
      transaction: async (
        fn: (tx: { execute: (q: unknown) => Promise<unknown> }) => Promise<void>,
      ) => {
        await fn({
          execute: async (q: unknown) => {
            executedQueries.push(q);
            return {};
          },
        });
      },
    } as unknown as Database;

    const map = new Map<string, "DE" | null>([
      [makeSteamId(1), "DE"],
      [makeSteamId(2), null],
    ]);
    await applySteamCountryUpdates(mockDb, map, new Date("2026-09-01T12:00:00Z"));
    expect(executedQueries).toHaveLength(1);
  });

  it("makes zero HTTP calls when no players are unsynced or stale", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const applyMock = vi.fn();
    const result = await syncSteamCountriesCycle({} as Database, {
      apiKey: TEST_API_KEY,
      selectBatchFn: async () => [],
      fetchFn: fetchMock,
      applyBatchFn: applyMock,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(applyMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      batchesProcessed: 0,
      playersChecked: 0,
      playersWithCountry: 0,
      playersWithAvatar: 0,
      playersCleared: 0,
      stoppedEarly: false,
    });
  });

  it("clears country_code to null and stamps synced_at for private/missing profiles while setting valid countries", async () => {
    const s1 = makeSteamId(1);
    const s2 = makeSteamId(2);
    const s3 = makeSteamId(3);
    const candidates: SteamCountrySyncCandidate[] = [
      { steamId: s1, countryCode: null }, // becomes "SE"
      { steamId: s2, countryCode: "FR" }, // went private -> cleared to null
      { steamId: s3, countryCode: null }, // private -> stays null
    ];

    const appliedUpdates: Array<{
      map: ReadonlyMap<string, string | null>;
      avatars?: ReadonlyMap<string, string | null>;
      syncedAt: Date;
    }> = [];

    const avatarHash1 = "1111111111111111111111111111111111111111";
    const avatarHash2 = "2222222222222222222222222222222222222222";
    const nowDate = new Date("2026-09-01T12:00:00Z");
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          response: {
            players: [
              {
                steamid: s1,
                communityvisibilitystate: 3,
                loccountrycode: "se",
                avatarhash: avatarHash1,
              },
              {
                steamid: s2,
                communityvisibilitystate: 1,
                avatarfull: `https://avatars.steamstatic.com/${avatarHash2}_full.jpg`,
              },
            ],
          },
        }),
        { status: 200 },
      ),
    );

    const result = await syncSteamCountriesCycle({} as Database, {
      apiKey: TEST_API_KEY,
      maxBatches: 3,
      now: () => nowDate,
      selectBatchFn: async () => candidates,
      applyBatchFn: async (_db, map, syncedAt, avatars) => {
        appliedUpdates.push({ map, avatars, syncedAt });
      },
      fetchFn: fetchMock,
    });

    expect(result).toEqual({
      batchesProcessed: 1,
      playersChecked: 3,
      playersWithCountry: 1,
      playersWithAvatar: 2,
      playersCleared: 1,
      stoppedEarly: false,
    });
    expect(appliedUpdates).toHaveLength(1);
    expect(appliedUpdates[0]!.syncedAt).toEqual(nowDate);
    expect(appliedUpdates[0]!.map.get(s1)).toBe("SE");
    expect(appliedUpdates[0]!.map.get(s2)).toBeNull();
    expect(appliedUpdates[0]!.map.get(s3)).toBeNull();
    expect(appliedUpdates[0]!.avatars?.get(s1)).toBe(avatarHash1);
    expect(appliedUpdates[0]!.avatars?.get(s2)).toBe(avatarHash2);
    expect(appliedUpdates[0]!.avatars?.get(s3)).toBeNull();
  });

  it("never mutates players when Steam returns an error and stops early", async () => {
    const applyMock = vi.fn();
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response("Rate Limited", { status: 429 }),
    );

    const result = await syncSteamCountriesCycle({} as Database, {
      apiKey: TEST_API_KEY,
      selectBatchFn: async () => [
        { steamId: makeSteamId(1), countryCode: "DE" },
      ],
      applyBatchFn: applyMock,
      fetchFn: fetchMock,
    });

    expect(applyMock).not.toHaveBeenCalled();
    expect(result.errorKind).toBe("rate_limited");
    expect(result.stoppedEarly).toBe(true);
    expect(result.batchesProcessed).toBe(0);
    expect(result.errorMessage).not.toContain(TEST_API_KEY);
  });

  it("respects dryRun without mutating players", async () => {
    const applyMock = vi.fn();
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          response: {
            players: [{ steamid: makeSteamId(1), loccountrycode: "GB" }],
          },
        }),
        { status: 200 },
      ),
    );

    const result = await syncSteamCountriesCycle({} as Database, {
      apiKey: TEST_API_KEY,
      dryRun: true,
      selectBatchFn: async (_db, opts) => {
        const id = makeSteamId(1);
        if (opts.excludeSteamIds?.has(id)) {
          return [];
        }
        return [{ steamId: id, countryCode: null }];
      },
      applyBatchFn: applyMock,
      fetchFn: fetchMock,
    });

    expect(applyMock).not.toHaveBeenCalled();
    expect(result.playersChecked).toBe(1);
    expect(result.playersWithCountry).toBe(1);
  });
});

describe("createSteamCountrySyncController", () => {
  it("coalesces debounced triggers and triggers while in-flight, and stops cleanly", async () => {
    vi.useFakeTimers();
    try {
      let resolveFirstCycle!: () => void;
      let cycleCount = 0;

      const syncCycleFn = vi.fn(async () => {
        cycleCount += 1;
        if (cycleCount === 1) {
          await new Promise<void>((resolve) => {
            resolveFirstCycle = resolve;
          });
        }
        return {
          batchesProcessed: 1,
          playersChecked: 2,
          playersWithCountry: 2,
          playersWithAvatar: 2,
          playersCleared: 0,
          stoppedEarly: false,
        };
      });

      const { logger } = createTestLogger();
      const controller = createSteamCountrySyncController({
        db: {} as Database,
        apiKey: TEST_API_KEY,
        debounceMs: 500,
        intervalMs: 21_600_000,
        syncCycleFn,
        logger,
      });

      // Burst of rapid triggers should coalesce into a single run after 500ms
      controller.trigger();
      controller.trigger();
      controller.trigger();
      expect(syncCycleFn).toHaveBeenCalledTimes(0);

      await vi.advanceTimersByTimeAsync(500);
      expect(syncCycleFn).toHaveBeenCalledTimes(1);

      // Triggering while in-flight sets pendingTrigger and runs once more after debounce
      controller.trigger();
      controller.trigger();
      resolveFirstCycle();
      await vi.advanceTimersByTimeAsync(0);
      expect(syncCycleFn).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(500);
      expect(syncCycleFn).toHaveBeenCalledTimes(2);

      await controller.stop();
      // Triggers after stop are ignored
      controller.trigger();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(syncCycleFn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("applies 1h backoff with redacted loud log on auth_error and exponential backoff on rate_limited", async () => {
    vi.useFakeTimers();
    try {
      let nowMs = 1_000_000;
      const { logger, entries } = createTestLogger();

      const responses = [
        {
          batchesProcessed: 0,
          playersChecked: 0,
          playersWithCountry: 0,
          playersWithAvatar: 0,
          playersCleared: 0,
          errorKind: "rate_limited" as const,
          errorMessage: `HTTP 429 key=${TEST_API_KEY}`,
          stoppedEarly: true,
        },
        {
          batchesProcessed: 0,
          playersChecked: 0,
          playersWithCountry: 0,
          playersWithAvatar: 0,
          playersCleared: 0,
          errorKind: "rate_limited" as const,
          errorMessage: "HTTP 429",
          stoppedEarly: true,
        },
        {
          batchesProcessed: 0,
          playersChecked: 0,
          playersWithCountry: 0,
          playersWithAvatar: 0,
          playersCleared: 0,
          errorKind: "auth_error" as const,
          errorMessage: `HTTP 403 key=${TEST_API_KEY}`,
          stoppedEarly: true,
        },
        {
          batchesProcessed: 1,
          playersChecked: 1,
          playersWithCountry: 1,
          playersWithAvatar: 1,
          playersCleared: 0,
          stoppedEarly: false,
        },
      ];

      const syncCycleFn = vi.fn(async () => responses.shift()!);
      const controller = createSteamCountrySyncController({
        db: {} as Database,
        apiKey: TEST_API_KEY,
        debounceMs: 100,
        intervalMs: 21_600_000,
        now: () => nowMs,
        syncCycleFn,
        logger,
      });

      // 1st failure: 60s backoff
      controller.trigger();
      await vi.advanceTimersByTimeAsync(100);
      expect(syncCycleFn).toHaveBeenCalledTimes(1);
      expect(controller.getBackoffUntilMs()).toBe(
        nowMs + INITIAL_TRANSIENT_BACKOFF_MS,
      );

      // Suppressed during backoff
      controller.trigger();
      await vi.advanceTimersByTimeAsync(100);
      expect(syncCycleFn).toHaveBeenCalledTimes(1);

      // 2nd failure after 60s: 120s backoff
      nowMs += INITIAL_TRANSIENT_BACKOFF_MS;
      controller.trigger();
      await vi.advanceTimersByTimeAsync(100);
      expect(syncCycleFn).toHaveBeenCalledTimes(2);
      expect(controller.getBackoffUntilMs()).toBe(
        nowMs + Math.min(INITIAL_TRANSIENT_BACKOFF_MS * 2, MAX_TRANSIENT_BACKOFF_MS),
      );

      // 3rd failure: auth_error -> 1h backoff + loud redacted log
      nowMs += INITIAL_TRANSIENT_BACKOFF_MS * 2;
      controller.trigger();
      await vi.advanceTimersByTimeAsync(100);
      expect(syncCycleFn).toHaveBeenCalledTimes(3);
      expect(controller.getBackoffUntilMs()).toBe(nowMs + AUTH_ERROR_BACKOFF_MS);

      const authLog = entries.find(
        (e) => e.event === "steam_country_sync_auth_error",
      );
      expect(authLog).toBeDefined();
      expect(JSON.stringify(authLog)).not.toContain(TEST_API_KEY);

      // 4th run after 1h succeeds and resets backoff
      nowMs += AUTH_ERROR_BACKOFF_MS;
      controller.trigger();
      await vi.advanceTimersByTimeAsync(100);
      expect(syncCycleFn).toHaveBeenCalledTimes(4);
      expect(controller.getBackoffUntilMs()).toBe(0);

      await controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not log backoff or failure warnings when stop() aborts an in-flight Steam fetch", async () => {
    const { logger, entries } = createTestLogger();
    let fetchStartedResolve!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      fetchStartedResolve = resolve;
    });

    const fetchMock = vi.fn<typeof fetch>((_input, init) => {
      fetchStartedResolve();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            const abortErr = new Error("The operation was aborted");
            abortErr.name = "AbortError";
            reject(abortErr);
          },
          { once: true },
        );
      });
    });

    const controller = createSteamCountrySyncController({
      db: {} as Database,
      apiKey: TEST_API_KEY,
      debounceMs: 0,
      intervalMs: 21_600_000,
      syncCycleFn: (db, opts) =>
        syncSteamCountriesCycle(db, {
          ...opts,
          selectBatchFn: async () => [
            { steamId: makeSteamId(1), countryCode: null },
          ],
          fetchFn: fetchMock,
        }),
      logger,
    });

    controller.start();
    await fetchStarted;
    await controller.stop();

    expect(controller.getBackoffUntilMs()).toBe(0);
    expect(
      entries.some(
        (e) =>
          e.event === "steam_country_sync_backoff" ||
          e.event === "steam_country_sync_cycle_failed",
      ),
    ).toBe(false);
  });
});

describe("Event-driven ingest triggers for unsynced Steam countries", () => {
  it("ingestMatch sets hasUnsyncedSteamCountry based on whether human participants have NULL steam_country_synced_at", async () => {
    const runWithUnsyncedRows = async (unsyncedRows: Array<{ steamId: string }>) => {
      let selectIndex = 0;
      const tx = {
        select: () => ({
          from: () => ({
            where: () => ({
              limit: async () => {
                selectIndex += 1;
                if (selectIndex === 1) {
                  // 1. Server lookup
                  return [{ id: 1, region: "eu-west" }];
                }
                if (selectIndex === 2) {
                  // 3. Existing match check
                  return [];
                }
                // Unsynced steam country check
                return unsyncedRows;
              },
            }),
          }),
        }),
        execute: async () => ({}),
        insert: () => ({
          values: () => ({
            onConflictDoUpdate: async () => ({}),
            onConflictDoNothing: () => ({
              returning: async () => [{ id: 42 }],
            }),
            then: (resolve: (val: unknown) => void) => resolve({}),
          }),
        }),
      };

      const mockDb = {
        transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx),
      } as unknown as Database;

      // Use a short unranked match (durationSeconds < 120) so rating replay queries aren't needed
      const payload = createSampleMatchLog({ durationSeconds: 45 });
      return ingestMatch(mockDb, payload, { skipCupAutoPull: true });
    };

    const resUnsynced = await runWithUnsyncedRows([
      { steamId: "76561198000000001" },
    ]);
    expect(resUnsynced.status).toBe("ingested");
    if (resUnsynced.status === "ingested") {
      expect(resUnsynced.hasUnsyncedSteamCountry).toBe(true);
    }

    const resAlreadySynced = await runWithUnsyncedRows([]);
    expect(resAlreadySynced.status).toBe("ingested");
    if (resAlreadySynced.status === "ingested") {
      expect(resAlreadySynced.hasUnsyncedSteamCountry).toBe(false);
    }
  });

  it("triggers onUnsyncedSteamPlayers on HTTP ingest and isolates trigger errors", async () => {
    const token = generateApiToken();
    const tokenHash = hashApiToken(token);
    const authServer: AuthenticatedServer = {
      id: 1,
      slug: "eu-duel-1",
      name: "EU Duel 1",
      region: "eu-west",
      isActive: true,
      apiTokenHash: tokenHash,
    };

    let hasUnsynced = true;
    const onUnsyncedSteamPlayers = vi.fn(() => {
      if (hasUnsynced) {
        throw new Error("boom");
      }
    });

    const server = createInternalApiServer({
      findServerByTokenHashFn: async (hash) =>
        hash === tokenHash ? authServer : null,
      ingestMatchFn: async (): Promise<IngestMatchResult> => ({
        status: "ingested",
        matchUuid: "1787850600_duel_wfdm12_a4f9c2",
        matchId: 101,
        region: "eu-west",
        mapName: "wfdm12",
        isRanked: true,
        unrankedReason: null,
        winnerTeam: 0,
        demoFilename: null,
        ratingResult: null,
        hasUnsyncedSteamCountry: hasUnsynced,
      }),
      onUnsyncedSteamPlayers,
      now: () => Date.parse("2026-08-27T17:25:00Z"),
    });

    const port = await startInternalApiServer(server, "127.0.0.1", 0);
    try {
      const payload = JSON.stringify(createSampleMatchLog());

      // When hasUnsyncedSteamCountry is true, callback fires and throwing does NOT break HTTP 200
      const res1 = await sendHttpRequest(port, "/api/internal/matches/ingest", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: payload,
      });
      expect(res1.status).toBe(200);
      expect(onUnsyncedSteamPlayers).toHaveBeenCalledTimes(1);

      // When hasUnsyncedSteamCountry is false, callback is not invoked
      hasUnsynced = false;
      const res2 = await sendHttpRequest(port, "/api/internal/matches/ingest", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: payload,
      });
      expect(res2.status).toBe(200);
      expect(onUnsyncedSteamPlayers).toHaveBeenCalledTimes(1);
    } finally {
      await stopInternalApiServer(server);
    }
  });

  it("triggers onUnsyncedSteamPlayers on SFTP poll ingestion and isolates trigger errors", async () => {
    const matchLog = createSampleMatchLog({
      matchUuid: "1787850600_duel_wfdm12_sftp1",
      demoFilename: null,
    });
    const jsonBytes = Buffer.from(JSON.stringify(matchLog), "utf8");
    const jsonEntry: SftpFileEntry = {
      name: `${matchLog.matchUuid}.json`,
      type: "-",
      size: jsonBytes.byteLength,
      modifyTime: Date.parse("2026-08-27T17:20:00Z"),
    };

    const fakeClient: SftpClientLike = {
      connect: async () => {},
      exists: async (p) => (p.endsWith("matchlogs") ? "d" : false),
      list: async (p) => (p.endsWith("matchlogs") ? [jsonEntry] : []),
      get: async () => jsonBytes,
      mkdir: async () => {},
      rename: async () => {},
      end: async () => {},
    };

    const serverTarget: SftpServerTarget = {
      id: 1,
      slug: "eu-duel-1",
      host: "198.51.100.10",
      sftpBasePath: "/basewf",
    };

    const onUnsyncedSteamPlayers = vi.fn(() => {
      throw new Error("trigger failed");
    });

    const summary = await pollServerSftp(null, serverTarget, {
      dryRun: false,
      archiveProcessed: false,
      r2Uploader: {
        enabled: false,
        uploadDemo: vi.fn(),
      },
      sftpConfig: {
        host: "198.51.100.10",
        port: 22,
        username: "warfork",
        password: "test-password",
        strictHostKey: false,
        basePath: "/basewf",
      },
      createClient: () => fakeClient,
      findExistingMatchesFn: async () => new Map(),
      findClaimedDemoFilenamesFn: async () => new Set(),
      ingestMatchFn: async (): Promise<IngestMatchResult> => ({
        status: "ingested",
        matchUuid: matchLog.matchUuid,
        matchId: 202,
        region: "eu-west",
        mapName: "wfdm12",
        isRanked: true,
        unrankedReason: null,
        winnerTeam: 0,
        demoFilename: null,
        ratingResult: null,
        hasUnsyncedSteamCountry: true,
      }),
      onUnsyncedSteamPlayers,
      missingDemoGraceMs: 0,
      now: () => Date.parse("2026-08-27T17:25:00Z"),
    });

    expect(summary.ingested).toBe(1);
    expect(summary.errors).toBe(0);
    expect(onUnsyncedSteamPlayers).toHaveBeenCalledTimes(1);
  });
});

describe("Steam persona name fallback for unplayed cup registrants", () => {
  it("extracts and sanitizes personaname from GetPlayerSummaries responses", async () => {
    const id1 = makeSteamId(101);
    const id2 = makeSteamId(102);
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          response: {
            players: [
              {
                steamid: id1,
                personaname: "  Quake\u0007  Pro\nName  ",
                loccountrycode: "se",
                avatarhash: "a".repeat(40),
              },
              {
                steamid: id2,
                personaname: "   ",
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const result = await fetchSteamPlayerCountries([id1, id2], TEST_API_KEY, {
      fetchFn: fetchMock,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.personaNamesBySteamId.get(id1)).toBe("Quake Pro Name");
      expect(result.personaNamesBySteamId.get(id2)).toBeNull();
      expect(result.countriesBySteamId.get(id1)).toBe("SE");
      expect(result.avatarsBySteamId.get(id1)).toBe("a".repeat(40));
    }
  });

  it("includes unsynced cup_registrations SteamIDs when players table has remaining batch capacity", async () => {
    const playerId = makeSteamId(201);
    const cupOnlyId = makeSteamId(202);
    const executeCalls: unknown[] = [];

    const mockDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: async () => [{ steamId: playerId, countryCode: null }],
            }),
          }),
        }),
      }),
      execute: async (q: unknown) => {
        executeCalls.push(q);
        return { rows: [{ steamId: cupOnlyId, countryCode: null }] };
      },
    } as unknown as Database;

    const batch = await selectSteamCountrySyncBatch(mockDb, {
      limit: 5,
      ttlHours: 168,
      onlyUnsynced: true,
    });

    expect(executeCalls).toHaveLength(1);
    expect(batch).toEqual([
      { steamId: playerId, countryCode: null },
      { steamId: cupOnlyId, countryCode: null },
    ]);
  });

  it("upserts steam_player_summaries alongside updating players when avatars/persona names are provided", async () => {
    const executedQueries: unknown[] = [];
    const mockDb = {
      transaction: async (
        fn: (tx: { execute: (q: unknown) => Promise<unknown> }) => Promise<void>,
      ) => {
        await fn({
          execute: async (q: unknown) => {
            executedQueries.push(q);
            return {};
          },
        });
      },
    } as unknown as Database;

    const id1 = makeSteamId(301);
    await applySteamCountryUpdates(
      mockDb,
      new Map([[id1, "GB"]]),
      new Date("2026-09-01T12:00:00Z"),
      new Map([[id1, "b".repeat(40)]]),
      new Map([[id1, "CupNewcomer"]]),
    );

    expect(executedQueries).toHaveLength(2);
  });
});
