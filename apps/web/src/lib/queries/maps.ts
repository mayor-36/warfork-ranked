import { and, asc, count, eq, sql } from "drizzle-orm";
import {
  ENABLED_REGIONS,
  isEnabledRegion,
  normalizeMapSlug,
  normalizeRegionSlug,
  type EnabledRegionSlug,
} from "@warfork-ranked/shared";
import { maps, matches, type Database } from "@warfork-ranked/db";
import { notBotMatchCondition } from "./matches.js";

export interface RegisteredMapOption {
  slug: string;
  displayName: string;
}

export interface MapWithStats {
  slug: string;
  displayName: string;
  author: string | null;
  gametypes: string[];
  isStock: boolean;
  pk3Filename: string | null;
  pk3R2Key: string | null;
  pk3SizeBytes: number | null;
  pk3Sha256: string | null;
  thumbnailR2Key: string | null;
  notes: string | null;
  duelMatchCount: number;
  rankedRegions: EnabledRegionSlug[];
}

export async function getRegisteredMapsForGametype(
  db: Database,
  gametype = "duel",
): Promise<RegisteredMapOption[]> {
  const rows = await db
    .select({
      slug: maps.slug,
      displayName: maps.displayName,
    })
    .from(maps)
    .where(and(eq(maps.isActive, true), sql`${gametype} = ANY(${maps.gametypes})`))
    .orderBy(asc(maps.slug));

  return rows
    .map((m) => ({
      slug: normalizeMapSlug(m.slug),
      displayName: normalizeMapSlug(m.displayName) || normalizeMapSlug(m.slug),
    }))
    .sort((a, b) =>
      a.slug.localeCompare(b.slug, undefined, { numeric: true }),
    );
}

export async function getMapsWithStats(db: Database): Promise<MapWithStats[]> {
  const [mapRows, duelCounts, rankedRegionRows] = await Promise.all([
    db.select().from(maps).where(eq(maps.isActive, true)).orderBy(asc(maps.slug)),
    db
      .select({
        mapName: matches.mapName,
        matchCount: count(),
      })
      .from(matches)
      .where(
        and(
          eq(matches.gametype, "duel"),
          eq(matches.isHidden, false),
          notBotMatchCondition(),
        ),
      )
      .groupBy(matches.mapName),
    db
      .selectDistinct({
        mapName: matches.mapName,
        region: matches.region,
      })
      .from(matches)
      .where(
        and(
          eq(matches.gametype, "duel"),
          eq(matches.isRanked, true),
          eq(matches.isHidden, false),
          notBotMatchCondition(),
        ),
      ),
  ]);

  const countBySlug = new Map<string, number>();
  for (const row of duelCounts) {
    countBySlug.set(normalizeMapSlug(row.mapName), Number(row.matchCount));
  }

  const regionSetBySlug = new Map<string, Set<EnabledRegionSlug>>();
  for (const row of rankedRegionRows) {
    const slug = normalizeMapSlug(row.mapName);
    const region = normalizeRegionSlug(row.region);
    if (!slug || !region || !isEnabledRegion(region)) {
      continue;
    }
    const set = regionSetBySlug.get(slug) ?? new Set<EnabledRegionSlug>();
    set.add(region);
    regionSetBySlug.set(slug, set);
  }

  return mapRows
    .map((m) => {
      const slug = normalizeMapSlug(m.slug);
      const regionSet = regionSetBySlug.get(slug);
      const rankedRegions = regionSet
        ? ENABLED_REGIONS.filter((r) => regionSet.has(r))
        : [];

      return {
        slug,
        displayName: normalizeMapSlug(m.displayName) || slug,
        author: m.author,
        gametypes: m.gametypes,
        isStock: m.isStock,
        pk3Filename: m.pk3Filename,
        pk3R2Key: m.pk3R2Key,
        pk3SizeBytes: m.pk3SizeBytes,
        pk3Sha256: m.pk3Sha256,
        thumbnailR2Key: m.thumbnailR2Key,
        notes: m.notes,
        duelMatchCount: countBySlug.get(slug) ?? 0,
        rankedRegions,
      };
    })
    .sort(
      (a, b) =>
        b.duelMatchCount - a.duelMatchCount ||
        a.slug.localeCompare(b.slug, undefined, { numeric: true }),
    );
}
