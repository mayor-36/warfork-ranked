import { and, asc, desc, isNull, lt, notInArray, sql } from "drizzle-orm";
import type { CountryCode } from "@warfork-ranked/shared";
import { players, type Database } from "@warfork-ranked/db";
import { defaultLogger, serializeError, type Logger } from "../logger.js";
import {
  DEFAULT_STEAM_API_TIMEOUT_MS,
  STEAM_PLAYER_SUMMARIES_MAX_BATCH,
  fetchSteamPlayerCountries,
  redactSteamApiKey,
  type FetchSteamCountriesResult,
  type SteamCountriesErrorKind,
} from "./playerSummaries.js";

export const DEFAULT_STEAM_COUNTRY_SYNC_INTERVAL_MS = 21_600_000;
export const DEFAULT_STEAM_COUNTRY_SYNC_TTL_HOURS = 168;
export const DEFAULT_STEAM_COUNTRY_SYNC_MAX_BATCHES = 5;
export const DEFAULT_STEAM_COUNTRY_SYNC_DEBOUNCE_MS = 500;
export const DEFAULT_STEAM_COUNTRY_SYNC_BATCH_DELAY_MS = 500;
export const DEFAULT_STEAM_CUP_WATCH_INTERVAL_MS = 60_000;
export const INITIAL_TRANSIENT_BACKOFF_MS = 60_000;
export const AUTH_ERROR_BACKOFF_MS = 3_600_000;
export const MAX_TRANSIENT_BACKOFF_MS = 1_800_000;

export interface SteamCountrySyncCandidate {
  steamId: string;
  countryCode: string | null;
}

export interface SelectSteamCountrySyncBatchOptions {
  limit: number;
  ttlHours: number;
  force?: boolean;
  onlyUnsynced?: boolean;
  now?: Date;
  excludeSteamIds?: ReadonlySet<string>;
}

async function selectUnsyncedCupRegistrantCandidates(
  db: Database,
  limit: number,
  excludeSet: ReadonlySet<string>,
): Promise<SteamCountrySyncCandidate[]> {
  if (limit <= 0 || typeof db.execute !== "function") {
    return [];
  }
  const excluded = [...excludeSet];
  const excludeSql =
    excluded.length > 0
      ? sql`AND cr.steam_id NOT IN (${sql.join(
          excluded.map((id) => sql`${id}::varchar`),
          sql`, `,
        )})`
      : sql``;
  const res = await db.execute(sql`
    SELECT cr.steam_id AS "steamId", NULL::varchar AS "countryCode"
    FROM cup_registrations cr
    LEFT JOIN steam_player_summaries s ON s.steam_id = cr.steam_id
    WHERE s.steam_id IS NULL
      ${excludeSql}
    GROUP BY cr.steam_id
    ORDER BY MAX(cr.registered_at) DESC, cr.steam_id ASC
    LIMIT ${limit}
  `);
  const rows = Array.isArray((res as { rows?: unknown }).rows)
    ? ((res as { rows: Array<{ steamId?: unknown; countryCode?: unknown }> }).rows)
    : Array.isArray(res)
      ? (res as Array<{ steamId?: unknown; countryCode?: unknown }>)
      : [];
  return rows
    .filter((r): r is { steamId: string; countryCode: string | null } => typeof r.steamId === "string" && r.steamId.length > 0)
    .map((r) => ({ steamId: r.steamId, countryCode: typeof r.countryCode === "string" ? r.countryCode : null }));
}

async function selectStaleCupRegistrantCandidates(
  db: Database,
  limit: number,
  cutoff: Date,
  excludeSet: ReadonlySet<string>,
): Promise<SteamCountrySyncCandidate[]> {
  if (limit <= 0 || typeof db.execute !== "function") {
    return [];
  }
  const excluded = [...excludeSet];
  const excludeSql =
    excluded.length > 0
      ? sql`AND s.steam_id NOT IN (${sql.join(
          excluded.map((id) => sql`${id}::varchar`),
          sql`, `,
        )})`
      : sql``;
  const res = await db.execute(sql`
    SELECT s.steam_id AS "steamId", s.country_code AS "countryCode"
    FROM steam_player_summaries s
    WHERE s.synced_at < ${cutoff}
      AND EXISTS (SELECT 1 FROM cup_registrations cr WHERE cr.steam_id = s.steam_id)
      AND NOT EXISTS (SELECT 1 FROM players p WHERE p.steam_id = s.steam_id)
      ${excludeSql}
    ORDER BY s.synced_at ASC, s.steam_id ASC
    LIMIT ${limit}
  `);
  const rows = Array.isArray((res as { rows?: unknown }).rows)
    ? ((res as { rows: Array<{ steamId?: unknown; countryCode?: unknown }> }).rows)
    : Array.isArray(res)
      ? (res as Array<{ steamId?: unknown; countryCode?: unknown }>)
      : [];
  return rows
    .filter((r): r is { steamId: string; countryCode: string | null } => typeof r.steamId === "string" && r.steamId.length > 0)
    .map((r) => ({ steamId: r.steamId, countryCode: typeof r.countryCode === "string" ? r.countryCode : null }));
}

export async function hasUnsyncedCupRegistrants(db: Database): Promise<boolean> {
  if (typeof db.execute !== "function") {
    return false;
  }
  const res = await db.execute(sql`
    SELECT 1 AS found
    FROM cup_registrations cr
    LEFT JOIN steam_player_summaries s ON s.steam_id = cr.steam_id
    WHERE s.steam_id IS NULL
    LIMIT 1
  `);
  const rows = Array.isArray((res as { rows?: unknown }).rows)
    ? ((res as { rows: unknown[] }).rows)
    : Array.isArray(res)
      ? (res as unknown[])
      : [];
  return rows.length > 0;
}

export async function selectSteamCountrySyncBatch(
  db: Database,
  options: SelectSteamCountrySyncBatchOptions,
): Promise<SteamCountrySyncCandidate[]> {
  const limit = Math.max(0, Math.floor(options.limit));
  if (limit === 0) {
    return [];
  }

  const now = options.now ?? new Date();
  const excluded =
    options.excludeSteamIds && options.excludeSteamIds.size > 0
      ? [...options.excludeSteamIds]
      : null;

  if (options.force) {
    const query = db
      .select({
        steamId: players.steamId,
        countryCode: players.countryCode,
      })
      .from(players);

    const rows = excluded
      ? await query
          .where(notInArray(players.steamId, excluded))
          .orderBy(
            sql`${players.steamCountrySyncedAt} ASC NULLS FIRST`,
            desc(players.lastSeenAt),
            asc(players.steamId),
          )
          .limit(limit)
      : await query
          .orderBy(
            sql`${players.steamCountrySyncedAt} ASC NULLS FIRST`,
            desc(players.lastSeenAt),
            asc(players.steamId),
          )
          .limit(limit);

    if (rows.length >= limit) {
      return rows;
    }

    const seenSet = new Set<string>([
      ...(excluded ?? []),
      ...rows.map((r) => r.steamId),
    ]);
    const extraCupRows = await selectUnsyncedCupRegistrantCandidates(
      db,
      limit - rows.length,
      seenSet,
    );
    return [...rows, ...extraCupRows];
  }

  const unsyncedCond = excluded
    ? and(
        isNull(players.steamCountrySyncedAt),
        notInArray(players.steamId, excluded),
      )
    : isNull(players.steamCountrySyncedAt);

  const unsyncedRows = await db
    .select({
      steamId: players.steamId,
      countryCode: players.countryCode,
    })
    .from(players)
    .where(unsyncedCond)
    .orderBy(desc(players.lastSeenAt), asc(players.steamId))
    .limit(limit);

  const picked: SteamCountrySyncCandidate[] = [...unsyncedRows];
  const seenSet = new Set<string>([
    ...(excluded ?? []),
    ...picked.map((r) => r.steamId),
  ]);

  if (picked.length < limit) {
    const unsyncedCupRows = await selectUnsyncedCupRegistrantCandidates(
      db,
      limit - picked.length,
      seenSet,
    );
    for (const row of unsyncedCupRows) {
      seenSet.add(row.steamId);
      picked.push(row);
    }
  }

  if (picked.length >= limit || options.onlyUnsynced) {
    return picked;
  }

  const remaining = limit - picked.length;
  const cutoff = new Date(now.getTime() - options.ttlHours * 3_600_000);
  const staleCond = excluded
    ? and(
        lt(players.steamCountrySyncedAt, cutoff),
        notInArray(players.steamId, excluded),
      )
    : lt(players.steamCountrySyncedAt, cutoff);

  const staleRows = await db
    .select({
      steamId: players.steamId,
      countryCode: players.countryCode,
    })
    .from(players)
    .where(staleCond)
    .orderBy(
      asc(players.steamCountrySyncedAt),
      desc(players.lastSeenAt),
      asc(players.steamId),
    )
    .limit(remaining);

  for (const row of staleRows) {
    if (!seenSet.has(row.steamId)) {
      seenSet.add(row.steamId);
      picked.push(row);
    }
  }

  if (picked.length < limit) {
    const staleCupRows = await selectStaleCupRegistrantCandidates(
      db,
      limit - picked.length,
      cutoff,
      seenSet,
    );
    for (const row of staleCupRows) {
      seenSet.add(row.steamId);
      picked.push(row);
    }
  }

  return picked;
}

export async function applySteamCountryUpdates(
  db: Database,
  countriesBySteamId: ReadonlyMap<string, CountryCode | null>,
  syncedAt: Date,
  avatarsBySteamId?: ReadonlyMap<string, string | null>,
  personaNamesBySteamId?: ReadonlyMap<string, string | null>,
): Promise<void> {
  if (countriesBySteamId.size === 0) {
    return;
  }

  if (avatarsBySteamId || personaNamesBySteamId) {
    const valueTuples = [...countriesBySteamId.entries()].map(
      ([steamId, countryCode]) =>
        sql`(${steamId}::varchar, ${countryCode}::varchar, ${avatarsBySteamId?.get(steamId) ?? null}::varchar)`,
    );

    const summaryTuples = [...countriesBySteamId.entries()].map(
      ([steamId, countryCode]) =>
        sql`(${steamId}::varchar, ${personaNamesBySteamId?.get(steamId) ?? null}::text, ${countryCode}::varchar, ${avatarsBySteamId?.get(steamId) ?? null}::varchar, ${syncedAt}, ${syncedAt})`,
    );

    await db.transaction(async (tx) => {
      await tx.execute(
        sql`UPDATE players AS p
            SET country_code = v.country_code,
                steam_avatar_hash = v.steam_avatar_hash,
                steam_country_synced_at = ${syncedAt}
            FROM (VALUES ${sql.join(valueTuples, sql`, `)}) AS v(steam_id, country_code, steam_avatar_hash)
            WHERE p.steam_id = v.steam_id`,
      );
      await tx.execute(
        sql`INSERT INTO steam_player_summaries (steam_id, persona_name, country_code, steam_avatar_hash, synced_at, updated_at)
            VALUES ${sql.join(summaryTuples, sql`, `)}
            ON CONFLICT (steam_id) DO UPDATE SET
              persona_name = COALESCE(EXCLUDED.persona_name, steam_player_summaries.persona_name),
              country_code = EXCLUDED.country_code,
              steam_avatar_hash = EXCLUDED.steam_avatar_hash,
              synced_at = EXCLUDED.synced_at,
              updated_at = EXCLUDED.updated_at`,
      );
    });
    return;
  }

  const valueTuples = [...countriesBySteamId.entries()].map(
    ([steamId, countryCode]) =>
      sql`(${steamId}::varchar, ${countryCode}::varchar)`,
  );

  await db.transaction(async (tx) => {
    await tx.execute(
      sql`UPDATE players AS p
          SET country_code = v.country_code,
              steam_country_synced_at = ${syncedAt}
          FROM (VALUES ${sql.join(valueTuples, sql`, `)}) AS v(steam_id, country_code)
          WHERE p.steam_id = v.steam_id`,
    );
  });
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface SyncSteamCountriesCycleOptions {
  apiKey: string;
  ttlHours?: number;
  maxBatches?: number;
  batchSize?: number;
  totalLimit?: number;
  batchDelayMs?: number;
  force?: boolean;
  onlyUnsynced?: boolean;
  dryRun?: boolean;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  endpointUrl?: string;
  signal?: AbortSignal;
  now?: () => Date;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  selectBatchFn?: (
    db: Database,
    options: SelectSteamCountrySyncBatchOptions,
  ) => Promise<SteamCountrySyncCandidate[]>;
  applyBatchFn?: (
    db: Database,
    countriesBySteamId: ReadonlyMap<string, CountryCode | null>,
    syncedAt: Date,
    avatarsBySteamId?: ReadonlyMap<string, string | null>,
    personaNamesBySteamId?: ReadonlyMap<string, string | null>,
  ) => Promise<void>;
  fetchCountriesFn?: (
    steamIds: readonly string[],
    apiKey: string,
    options?: {
      fetchFn?: typeof fetch;
      timeoutMs?: number;
      endpointUrl?: string;
      signal?: AbortSignal;
    },
  ) => Promise<FetchSteamCountriesResult>;
  logger?: Logger;
}

export interface SyncSteamCountriesCycleResult {
  batchesProcessed: number;
  playersChecked: number;
  playersWithCountry: number;
  playersWithAvatar: number;
  playersCleared: number;
  errorKind?: SteamCountriesErrorKind;
  errorMessage?: string;
  stoppedEarly: boolean;
}

export async function syncSteamCountriesCycle(
  db: Database,
  options: SyncSteamCountriesCycleOptions,
): Promise<SyncSteamCountriesCycleResult> {
  const ttlHours = options.ttlHours ?? DEFAULT_STEAM_COUNTRY_SYNC_TTL_HOURS;
  const maxBatches = Math.max(
    1,
    options.maxBatches ?? DEFAULT_STEAM_COUNTRY_SYNC_MAX_BATCHES,
  );
  const batchSize = Math.min(
    STEAM_PLAYER_SUMMARIES_MAX_BATCH,
    Math.max(1, options.batchSize ?? STEAM_PLAYER_SUMMARIES_MAX_BATCH),
  );
  const batchDelayMs =
    options.batchDelayMs ?? DEFAULT_STEAM_COUNTRY_SYNC_BATCH_DELAY_MS;
  const nowFn = options.now ?? (() => new Date());
  const sleepFn = options.sleepFn ?? abortableSleep;
  const selectBatch = options.selectBatchFn ?? selectSteamCountrySyncBatch;
  const applyBatch = options.applyBatchFn ?? applySteamCountryUpdates;
  const fetchCountries = options.fetchCountriesFn ?? fetchSteamPlayerCountries;
  const dryRun = options.dryRun ?? false;
  const force = options.force ?? false;
  const trackProcessedIds = force || dryRun;
  const processedSteamIds = trackProcessedIds ? new Set<string>() : undefined;

  let batchesProcessed = 0;
  let playersChecked = 0;
  let playersWithCountry = 0;
  let playersWithAvatar = 0;
  let playersCleared = 0;
  let remainingTotal =
    options.totalLimit !== undefined
      ? Math.max(0, Math.floor(options.totalLimit))
      : Number.POSITIVE_INFINITY;

  for (let batchIndex = 0; batchIndex < maxBatches; batchIndex++) {
    if (options.signal?.aborted) {
      return {
        batchesProcessed,
        playersChecked,
        playersWithCountry,
        playersWithAvatar,
        playersCleared,
        stoppedEarly: true,
      };
    }

    const requestLimit = Math.min(batchSize, remainingTotal);
    if (requestLimit <= 0) {
      break;
    }

    const candidates = await selectBatch(db, {
      limit: requestLimit,
      ttlHours,
      force,
      onlyUnsynced: options.onlyUnsynced,
      now: nowFn(),
      excludeSteamIds: processedSteamIds,
    });

    if (candidates.length === 0) {
      break;
    }

    if (batchIndex > 0 && batchDelayMs > 0) {
      await sleepFn(batchDelayMs, options.signal);
      if (options.signal?.aborted) {
        return {
          batchesProcessed,
          playersChecked,
          playersWithCountry,
          playersWithAvatar,
          playersCleared,
          stoppedEarly: true,
        };
      }
    }

    const steamIds = candidates.map((c) => c.steamId);
    const res = await fetchCountries(steamIds, options.apiKey, {
      fetchFn: options.fetchFn,
      timeoutMs: options.timeoutMs ?? DEFAULT_STEAM_API_TIMEOUT_MS,
      endpointUrl: options.endpointUrl,
      signal: options.signal,
    });

    if (!res.ok) {
      return {
        batchesProcessed,
        playersChecked,
        playersWithCountry,
        playersWithAvatar,
        playersCleared,
        errorKind: res.kind,
        errorMessage: redactSteamApiKey(res.message),
        stoppedEarly: true,
      };
    }

    if (!dryRun) {
      await applyBatch(
        db,
        res.countriesBySteamId,
        nowFn(),
        res.avatarsBySteamId,
        res.personaNamesBySteamId,
      );
    }

    batchesProcessed += 1;
    playersChecked += candidates.length;
    remainingTotal -= candidates.length;

    for (const candidate of candidates) {
      processedSteamIds?.add(candidate.steamId);
      const resolved = res.countriesBySteamId.get(candidate.steamId) ?? null;
      if (resolved !== null) {
        playersWithCountry += 1;
      } else if (candidate.countryCode !== null) {
        playersCleared += 1;
      }
      if ((res.avatarsBySteamId?.get(candidate.steamId) ?? null) !== null) {
        playersWithAvatar += 1;
      }
    }

    if (candidates.length < requestLimit) {
      break;
    }
  }

  return {
    batchesProcessed,
    playersChecked,
    playersWithCountry,
    playersWithAvatar,
    playersCleared,
    stoppedEarly: false,
  };
}

export interface SteamCountrySyncControllerOptions {
  db: Database;
  apiKey: string;
  intervalMs?: number;
  ttlHours?: number;
  maxBatches?: number;
  debounceMs?: number;
  batchDelayMs?: number;
  cupWatchIntervalMs?: number;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  endpointUrl?: string;
  syncCycleFn?: (
    db: Database,
    options: SyncSteamCountriesCycleOptions,
  ) => Promise<SyncSteamCountriesCycleResult>;
  now?: () => number;
  logger?: Logger;
}

export interface SteamCountrySyncController {
  start(): void;
  trigger(): void;
  stop(): Promise<void>;
  getBackoffUntilMs(): number;
}

export function createSteamCountrySyncController(
  options: SteamCountrySyncControllerOptions,
): SteamCountrySyncController {
  const intervalMs =
    options.intervalMs ?? DEFAULT_STEAM_COUNTRY_SYNC_INTERVAL_MS;
  const ttlHours = options.ttlHours ?? DEFAULT_STEAM_COUNTRY_SYNC_TTL_HOURS;
  const maxBatches =
    options.maxBatches ?? DEFAULT_STEAM_COUNTRY_SYNC_MAX_BATCHES;
  const debounceMs =
    options.debounceMs ?? DEFAULT_STEAM_COUNTRY_SYNC_DEBOUNCE_MS;
  const batchDelayMs =
    options.batchDelayMs ?? DEFAULT_STEAM_COUNTRY_SYNC_BATCH_DELAY_MS;
  const cupWatchIntervalMs =
    options.cupWatchIntervalMs ?? DEFAULT_STEAM_CUP_WATCH_INTERVAL_MS;
  const syncCycle = options.syncCycleFn ?? syncSteamCountriesCycle;
  const nowFn = options.now ?? (() => Date.now());
  const logger = options.logger ?? defaultLogger;

  let started = false;
  let stopped = false;
  let inFlight: Promise<void> | null = null;
  let pendingTrigger = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  let cupWatchTimer: ReturnType<typeof setInterval> | null = null;
  let activeAbortController: AbortController | null = null;
  let backoffUntilMs = 0;
  let consecutiveTransientFailures = 0;

  const scheduleDebouncedTrigger = (): void => {
    if (stopped || debounceTimer !== null) {
      return;
    }
    if (nowFn() < backoffUntilMs) {
      return;
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (stopped) {
        return;
      }
      runCycle("event_trigger");
    }, debounceMs);
  };

  const runCycle = (
    reason: "startup_backfill" | "periodic_sweep" | "event_trigger",
  ): void => {
    if (stopped) {
      return;
    }
    if (nowFn() < backoffUntilMs) {
      return;
    }
    if (inFlight !== null) {
      if (reason === "event_trigger") {
        pendingTrigger = true;
      }
      return;
    }

    const abortController = new AbortController();
    activeAbortController = abortController;

    inFlight = (async () => {
      try {
        const result = await syncCycle(options.db, {
          apiKey: options.apiKey,
          ttlHours,
          maxBatches,
          batchDelayMs,
          fetchFn: options.fetchFn,
          timeoutMs: options.timeoutMs,
          endpointUrl: options.endpointUrl,
          signal: abortController.signal,
          logger,
        });

        if (stopped || abortController.signal.aborted) {
          return;
        }

        if (result.errorKind === "auth_error") {
          backoffUntilMs = nowFn() + AUTH_ERROR_BACKOFF_MS;
          logger.error("steam_country_sync_auth_error", {
            reason,
            backoffMs: AUTH_ERROR_BACKOFF_MS,
            message: redactSteamApiKey(
              result.errorMessage ?? "Steam Web API authentication failed",
            ),
          });
        } else if (
          result.errorKind === "rate_limited" ||
          result.errorKind === "transient_error"
        ) {
          consecutiveTransientFailures += 1;
          const backoffMs = Math.min(
            INITIAL_TRANSIENT_BACKOFF_MS *
              2 ** (consecutiveTransientFailures - 1),
            MAX_TRANSIENT_BACKOFF_MS,
          );
          backoffUntilMs = nowFn() + backoffMs;
          logger.warn("steam_country_sync_backoff", {
            reason,
            errorKind: result.errorKind,
            consecutiveFailures: consecutiveTransientFailures,
            backoffMs,
            message: result.errorMessage
              ? redactSteamApiKey(result.errorMessage)
              : undefined,
          });
        } else {
          consecutiveTransientFailures = 0;
          backoffUntilMs = 0;
          if (result.playersChecked > 0) {
            logger.info("steam_country_sync_cycle_complete", {
              reason,
              batchesProcessed: result.batchesProcessed,
              playersChecked: result.playersChecked,
              playersWithCountry: result.playersWithCountry,
              playersWithAvatar: result.playersWithAvatar,
              playersCleared: result.playersCleared,
            });
          }
        }
      } catch (err: unknown) {
        if (stopped || abortController.signal.aborted) {
          return;
        }
        consecutiveTransientFailures += 1;
        const backoffMs = Math.min(
          INITIAL_TRANSIENT_BACKOFF_MS *
            2 ** (consecutiveTransientFailures - 1),
          MAX_TRANSIENT_BACKOFF_MS,
        );
        backoffUntilMs = nowFn() + backoffMs;
        const serialized = serializeError(err);
        logger.error("steam_country_sync_cycle_failed", {
          reason,
          backoffMs,
          error: {
            ...serialized,
            message: redactSteamApiKey(serialized.message),
          },
        });
      } finally {
        if (activeAbortController === abortController) {
          activeAbortController = null;
        }
        inFlight = null;

        if (!stopped && pendingTrigger) {
          pendingTrigger = false;
          if (nowFn() >= backoffUntilMs) {
            scheduleDebouncedTrigger();
          }
        }
      }
    })();
  };

  return {
    start: () => {
      if (started || stopped) {
        return;
      }
      started = true;
      sweepTimer = setInterval(() => {
        runCycle("periodic_sweep");
      }, intervalMs);
      if (
        !options.syncCycleFn &&
        cupWatchIntervalMs > 0 &&
        typeof options.db?.execute === "function"
      ) {
        cupWatchTimer = setInterval(() => {
          if (stopped || inFlight !== null || nowFn() < backoffUntilMs) {
            return;
          }
          void hasUnsyncedCupRegistrants(options.db)
            .then((hasNew) => {
              if (hasNew && !stopped) {
                runCycle("event_trigger");
              }
            })
            .catch(() => {
              // ignore transient watch errors; periodic sweep & next watch tick will retry
            });
        }, cupWatchIntervalMs);
      }
      runCycle("startup_backfill");
    },

    trigger: () => {
      if (stopped) {
        return;
      }
      if (nowFn() < backoffUntilMs) {
        return;
      }
      if (inFlight !== null) {
        pendingTrigger = true;
        return;
      }
      scheduleDebouncedTrigger();
    },

    stop: async () => {
      stopped = true;
      pendingTrigger = false;
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (sweepTimer !== null) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
      if (cupWatchTimer !== null) {
        clearInterval(cupWatchTimer);
        cupWatchTimer = null;
      }
      activeAbortController?.abort();
      if (inFlight !== null) {
        await inFlight;
      }
    },

    getBackoffUntilMs: () => backoffUntilMs,
  };
}
