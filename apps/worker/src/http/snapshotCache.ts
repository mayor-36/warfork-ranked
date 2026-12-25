export const DEFAULT_RATINGS_CACHE_TTL_MS = 15_000;
export const DEFAULT_MODERATION_CACHE_TTL_MS = 10_000;
export const DEFAULT_CLIP_PERMISSIONS_CACHE_TTL_MS = 10_000;
export const DEFAULT_MAPPOOLS_CACHE_TTL_MS = 10_000;

export interface CachedSnapshotEntry {
  version: string;
  etag: string;
  serializedBody: string;
}

interface StoredSnapshotEntry extends CachedSnapshotEntry {
  expiresAtMs: number;
  globalEpoch: number;
  scopeEpoch: number;
}

interface InFlightEntry {
  globalEpoch: number;
  scopeEpoch: number;
  promise: Promise<CachedSnapshotEntry>;
}

let ratingsGlobalEpoch = 0;
const ratingsRegionEpochs = new Map<string, number>();
let moderationEpoch = 0;
let clipPermissionsEpoch = 0;
let mappoolsEpoch = 0;

function normalizeRegionKey(region: string): string {
  return region.trim().toLowerCase();
}

function getRatingsEpochs(region: string): {
  globalEpoch: number;
  scopeEpoch: number;
} {
  const key = normalizeRegionKey(region);
  return {
    globalEpoch: ratingsGlobalEpoch,
    scopeEpoch: ratingsRegionEpochs.get(key) ?? 0,
  };
}

/**
 * Invalidates cached ratings snapshots for a specific region, or across all
 * regions when `region` is omitted.
 */
export function invalidateRatingsSnapshotCache(region?: string): void {
  if (region && region.trim().length > 0) {
    const key = normalizeRegionKey(region);
    ratingsRegionEpochs.set(key, (ratingsRegionEpochs.get(key) ?? 0) + 1);
    return;
  }
  ratingsGlobalEpoch += 1;
}

export function invalidateModerationSnapshotCache(): void {
  moderationEpoch += 1;
}

export function invalidateClipPermissionsSnapshotCache(): void {
  clipPermissionsEpoch += 1;
}

export function invalidateMappoolsSnapshotCache(): void {
  mappoolsEpoch += 1;
}

export function invalidateAllSnapshotCaches(): void {
  ratingsGlobalEpoch += 1;
  moderationEpoch += 1;
  clipPermissionsEpoch += 1;
  mappoolsEpoch += 1;
}

export interface InternalSnapshotCacheOptions {
  ratingsTtlMs?: number;
  moderationTtlMs?: number;
  clipPermissionsTtlMs?: number;
  mappoolsTtlMs?: number;
  now?: () => number;
}

export interface InternalSnapshotCache {
  getRatings(
    params: { region: string; gametype: string; seasonId: string },
    loader: () => Promise<{ version: string }>,
  ): Promise<CachedSnapshotEntry>;
  getModeration(
    loader: () => Promise<{ version: string }>,
  ): Promise<CachedSnapshotEntry>;
  getClipPermissions(
    loader: () => Promise<{ version: string }>,
  ): Promise<CachedSnapshotEntry>;
  getMappools(
    loader: () => Promise<{ version: string }>,
  ): Promise<CachedSnapshotEntry>;
  invalidateRatings(region?: string): void;
}

/**
 * Creates a per-server in-memory snapshot cache with single-flight coalescing,
 * short safety TTLs, and explicit invalidation hooks.
 */
export function createInternalSnapshotCache(
  options: InternalSnapshotCacheOptions = {},
): InternalSnapshotCache {
  const ratingsTtlMs = options.ratingsTtlMs ?? DEFAULT_RATINGS_CACHE_TTL_MS;
  const moderationTtlMs =
    options.moderationTtlMs ?? DEFAULT_MODERATION_CACHE_TTL_MS;
  const clipPermissionsTtlMs =
    options.clipPermissionsTtlMs ?? DEFAULT_CLIP_PERMISSIONS_CACHE_TTL_MS;
  const mappoolsTtlMs = options.mappoolsTtlMs ?? DEFAULT_MAPPOOLS_CACHE_TTL_MS;
  const nowFn = options.now ?? Date.now;

  const entries = new Map<string, StoredSnapshotEntry>();
  const inFlight = new Map<string, InFlightEntry>();

  const getOrLoad = (
    cacheKey: string,
    ttlMs: number,
    readEpochs: () => { globalEpoch: number; scopeEpoch: number },
    loader: () => Promise<{ version: string }>,
  ): Promise<CachedSnapshotEntry> => {
    const nowMs = nowFn();
    const { globalEpoch, scopeEpoch } = readEpochs();

    const cached = entries.get(cacheKey);
    if (
      cached &&
      ttlMs > 0 &&
      nowMs < cached.expiresAtMs &&
      cached.globalEpoch === globalEpoch &&
      cached.scopeEpoch === scopeEpoch
    ) {
      return Promise.resolve({
        version: cached.version,
        etag: cached.etag,
        serializedBody: cached.serializedBody,
      });
    }

    const active = inFlight.get(cacheKey);
    if (
      active &&
      active.globalEpoch === globalEpoch &&
      active.scopeEpoch === scopeEpoch
    ) {
      return active.promise;
    }

    const loadPromise = (async (): Promise<CachedSnapshotEntry> => {
      const snapshot = await loader();
      const serializedBody = JSON.stringify(snapshot);
      const result: CachedSnapshotEntry = {
        version: snapshot.version,
        etag: `"${snapshot.version}"`,
        serializedBody,
      };

      const afterEpochs = readEpochs();
      if (
        ttlMs > 0 &&
        afterEpochs.globalEpoch === globalEpoch &&
        afterEpochs.scopeEpoch === scopeEpoch
      ) {
        entries.set(cacheKey, {
          ...result,
          expiresAtMs: nowFn() + ttlMs,
          globalEpoch,
          scopeEpoch,
        });
      }

      return result;
    })();

    const flightRecord: InFlightEntry = {
      globalEpoch,
      scopeEpoch,
      promise: loadPromise,
    };
    inFlight.set(cacheKey, flightRecord);

    void loadPromise
      .finally(() => {
        if (inFlight.get(cacheKey) === flightRecord) {
          inFlight.delete(cacheKey);
        }
      })
      .catch(() => {});

    return loadPromise;
  };

  return {
    getRatings(params, loader) {
      const regionKey = normalizeRegionKey(params.region);
      const cacheKey = `ratings:${regionKey}:${params.gametype}:${params.seasonId}`;
      return getOrLoad(
        cacheKey,
        ratingsTtlMs,
        () => getRatingsEpochs(regionKey),
        loader,
      );
    },

    getModeration(loader) {
      return getOrLoad(
        "moderation",
        moderationTtlMs,
        () => ({ globalEpoch: 0, scopeEpoch: moderationEpoch }),
        loader,
      );
    },

    getClipPermissions(loader) {
      return getOrLoad(
        "clip_permissions",
        clipPermissionsTtlMs,
        () => ({ globalEpoch: 0, scopeEpoch: clipPermissionsEpoch }),
        loader,
      );
    },

    getMappools(loader) {
      return getOrLoad(
        "mappools",
        mappoolsTtlMs,
        () => ({ globalEpoch: 0, scopeEpoch: mappoolsEpoch }),
        loader,
      );
    },

    invalidateRatings(region?: string) {
      if (region && region.trim().length > 0) {
        const prefix = `ratings:${normalizeRegionKey(region)}:`;
        for (const key of entries.keys()) {
          if (key.startsWith(prefix)) {
            entries.delete(key);
          }
        }
        for (const key of inFlight.keys()) {
          if (key.startsWith(prefix)) {
            inFlight.delete(key);
          }
        }
        return;
      }

      for (const key of entries.keys()) {
        if (key.startsWith("ratings:")) {
          entries.delete(key);
        }
      }
      for (const key of inFlight.keys()) {
        if (key.startsWith("ratings:")) {
          inFlight.delete(key);
        }
      }
    },
  };
}
