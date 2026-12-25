import { createHash } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  COMPETITION_POOL_SLUG_REGEX,
  normalizeMapSlug,
} from "@warfork-ranked/shared";
import {
  competitions,
  maps,
  pickupMappools,
  type Database,
} from "@warfork-ranked/db";

export const DEFAULT_MAPPOOL_SLUG = "default";
export const DEFAULT_MAPPOOL_DISPLAY_NAME = "Default Ranked Duel";

export const ACTIVE_COMPETITION_MAPPOOL_STATUSES = [
  "registration",
  "check_in",
  "check_in_closed",
  "ceremonial_dm",
  "in_progress",
] as const;

const SAFE_MAPPOOL_MAP_SLUG_REGEX = /^[#a-z0-9_-]{1,64}$/;

export type InternalMappoolSource = "default" | "competition" | "pickup";

export interface InternalMappoolEntry {
  slug: string;
  displayName: string;
  source: InternalMappoolSource;
  maps: string[];
}

export interface InternalMappoolsSnapshot {
  version: string;
  generatedAt: string;
  pools: InternalMappoolEntry[];
}

function sanitizeMappoolMaps(rawMaps: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawMaps) {
    const slug = normalizeMapSlug(raw);
    if (!slug || !SAFE_MAPPOOL_MAP_SLUG_REGEX.test(slug)) {
      continue;
    }
    if (!seen.has(slug)) {
      seen.add(slug);
      out.push(slug);
    }
  }
  return out;
}

function sanitizePoolSlug(rawSlug: string): string | null {
  const slug = rawSlug.trim().toLowerCase();
  if (!slug || !COMPETITION_POOL_SLUG_REGEX.test(slug)) {
    return null;
  }
  return slug;
}

/**
 * Computes a deterministic 16-hex-char SHA-256 ETag/version over canonicalized
 * mappool snapshot entries (excluding `generatedAt`).
 */
export function computeMappoolsSnapshotVersion(
  pools: readonly InternalMappoolEntry[],
): string {
  const canonical = JSON.stringify(
    pools.map((pool) => ({
      slug: pool.slug,
      displayName: pool.displayName,
      source: pool.source,
      maps: [...pool.maps],
    })),
  );
  return createHash("sha256")
    .update(canonical, "utf8")
    .digest("hex")
    .slice(0, 16);
}

/**
 * Aggregates default Duel maps, open/upcoming/active competitions, and active
 * global `pickup_mappools` into a deduplicated snapshot. Competition pools take
 * precedence over pickup pools on slug collisions, and `"default"` is reserved.
 */
export function buildMappoolsSnapshot(input: {
  defaultMaps: readonly string[];
  competitions: readonly {
    slug: string;
    title: string;
    mappoolSlugs: readonly string[];
  }[];
  pickupPools: readonly {
    slug: string;
    displayName: string;
    mapSlugs: readonly string[];
  }[];
  generatedAt?: string;
}): InternalMappoolsSnapshot {
  const pools: InternalMappoolEntry[] = [];
  const seenSlugs = new Set<string>();

  pools.push({
    slug: DEFAULT_MAPPOOL_SLUG,
    displayName: DEFAULT_MAPPOOL_DISPLAY_NAME,
    source: "default",
    maps: sanitizeMappoolMaps(input.defaultMaps),
  });
  seenSlugs.add(DEFAULT_MAPPOOL_SLUG);

  const sortedCompetitions = [...input.competitions].sort((a, b) =>
    a.slug.localeCompare(b.slug),
  );
  for (const comp of sortedCompetitions) {
    const slug = sanitizePoolSlug(comp.slug);
    if (!slug || seenSlugs.has(slug)) {
      continue;
    }
    const poolMaps = sanitizeMappoolMaps(comp.mappoolSlugs);
    if (poolMaps.length === 0) {
      continue;
    }
    seenSlugs.add(slug);
    pools.push({
      slug,
      displayName: comp.title.trim() || slug,
      source: "competition",
      maps: poolMaps,
    });
  }

  const sortedPickups = [...input.pickupPools].sort((a, b) =>
    a.slug.localeCompare(b.slug),
  );
  for (const pickup of sortedPickups) {
    const slug = sanitizePoolSlug(pickup.slug);
    if (!slug || seenSlugs.has(slug)) {
      continue;
    }
    const poolMaps = sanitizeMappoolMaps(pickup.mapSlugs);
    if (poolMaps.length === 0) {
      continue;
    }
    seenSlugs.add(slug);
    pools.push({
      slug,
      displayName: pickup.displayName.trim() || slug,
      source: "pickup",
      maps: poolMaps,
    });
  }

  return {
    version: computeMappoolsSnapshotVersion(pools),
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    pools,
  };
}

/**
 * Queries active Duel maps, open/upcoming/active competitions, and active
 * global `pickup_mappools` for `GET /api/internal/mappools`.
 */
export async function getMappoolsSnapshot(
  db: Database,
): Promise<InternalMappoolsSnapshot> {
  const [mapRows, competitionRows, pickupRows] = await Promise.all([
    db
      .select({ slug: maps.slug })
      .from(maps)
      .where(and(eq(maps.isActive, true), sql`'duel' = ANY(${maps.gametypes})`))
      .orderBy(asc(maps.slug)),
    db
      .select({
        slug: competitions.slug,
        title: competitions.title,
        mappoolSlugs: competitions.mappoolSlugs,
      })
      .from(competitions)
      .where(
        and(
          eq(competitions.gametype, "duel"),
          inArray(competitions.status, [...ACTIVE_COMPETITION_MAPPOOL_STATUSES]),
        ),
      )
      .orderBy(asc(competitions.slug)),
    db
      .select({
        slug: pickupMappools.slug,
        displayName: pickupMappools.displayName,
        mapSlugs: pickupMappools.mapSlugs,
      })
      .from(pickupMappools)
      .where(
        and(
          eq(pickupMappools.gametype, "duel"),
          eq(pickupMappools.isActive, true),
        ),
      )
      .orderBy(asc(pickupMappools.slug)),
  ]);

  return buildMappoolsSnapshot({
    defaultMaps: mapRows.map((row) => row.slug),
    competitions: competitionRows,
    pickupPools: pickupRows,
  });
}
