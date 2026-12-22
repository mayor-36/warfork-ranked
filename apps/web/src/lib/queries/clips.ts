import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  clipRenderJobs,
  clips,
  matches,
  type Database,
} from "@warfork-ranked/db";
import {
  STEAM_ID_64_REGEX,
  type ClipCapturedKill,
  type ClipMarkerEntry,
  type ClipNearbyEvent,
} from "@warfork-ranked/shared";
import { buildR2PublicUrl } from "../env.js";
import { escapeLikePattern } from "../format.js";
import { loadPublicModerationContext, notHiddenProfileSql } from "./moderation.js";

export const CLIPS_PAGE_SIZE = 24;

export interface PublicClipItem {
  id: number;
  matchId: number;
  povSteamId: string;
  povNameRaw: string;
  povNameClean: string;
  opponentNameRaw: string | null;
  opponentNameClean: string | null;
  mapName: string;
  region: string;
  gametype: string;
  primaryWeapon: string | null;
  killCount: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  previewStatus: string;
  previewUrl: string | null;
  thumbnailUrl: string | null;
  takeNumber: number;
  createdAt: Date;
}

export interface ClipFilters {
  map?: string;
  player?: string;
  weapon?: string;
  region?: string;
}

function visibleClipPredicate(): SQL {
  return and(
    eq(clips.isHidden, false),
    eq(matches.isHidden, false),
    sql`${clips.previewStatus} <> 'failed'`,
    notHiddenProfileSql(clips.povSteamId),
  ) as SQL;
}

function filterPredicates(filters: ClipFilters): SQL[] {
  const preds: SQL[] = [];
  if (filters.map) {
    preds.push(eq(clips.mapName, filters.map));
  }
  if (filters.region) {
    preds.push(eq(clips.region, filters.region));
  }
  if (filters.weapon) {
    preds.push(eq(clips.primaryWeapon, filters.weapon));
  }
  if (filters.player) {
    const q = filters.player.trim();
    if (STEAM_ID_64_REGEX.test(q)) {
      preds.push(eq(clips.povSteamId, q));
    } else if (q.length > 0) {
      preds.push(
        sql`${clips.povNameClean} ILIKE ${"%" + escapeLikePattern(q) + "%"}`,
      );
    }
  }
  return preds;
}

type ClipListRow = {
  id: number;
  matchId: number;
  povSteamId: string;
  povNameRaw: string;
  povNameClean: string;
  opponentNameRaw: string | null;
  opponentNameClean: string | null;
  mapName: string;
  region: string;
  gametype: string;
  primaryWeapon: string | null;
  killCount: number;
  startSec: number;
  endSec: number;
  previewStatus: string;
  previewR2Key: string | null;
  thumbnailR2Key: string | null;
  takeNumber: number;
  createdAt: Date;
};

const CLIP_LIST_COLUMNS = {
  id: clips.id,
  matchId: clips.matchId,
  povSteamId: clips.povSteamId,
  povNameRaw: clips.povNameRaw,
  povNameClean: clips.povNameClean,
  opponentNameRaw: clips.opponentNameRaw,
  opponentNameClean: clips.opponentNameClean,
  mapName: clips.mapName,
  region: clips.region,
  gametype: clips.gametype,
  primaryWeapon: clips.primaryWeapon,
  killCount: clips.killCount,
  startSec: clips.startSec,
  endSec: clips.endSec,
  previewStatus: clips.previewStatus,
  previewR2Key: clips.previewR2Key,
  thumbnailR2Key: clips.thumbnailR2Key,
  takeNumber: clips.takeNumber,
  createdAt: clips.createdAt,
};

async function mapClipRows(
  db: Database,
  rows: ClipListRow[],
): Promise<PublicClipItem[]> {
  const modCtx = await loadPublicModerationContext(
    db,
    rows.map((r) => r.povSteamId),
  );
  return rows.map((row) => {
    const pov = modCtx.resolveName(
      row.povSteamId,
      row.povNameRaw,
      row.povNameClean,
    );
    const opp =
      row.opponentNameRaw !== null
        ? modCtx.resolveName(
            null,
            row.opponentNameRaw,
            row.opponentNameClean ?? row.opponentNameRaw,
          )
        : null;
    return {
      id: row.id,
      matchId: row.matchId,
      povSteamId: row.povSteamId,
      povNameRaw: pov.nameRaw,
      povNameClean: pov.nameClean,
      opponentNameRaw: opp?.nameRaw ?? null,
      opponentNameClean: opp?.nameClean ?? null,
      mapName: row.mapName,
      region: row.region,
      gametype: row.gametype,
      primaryWeapon: row.primaryWeapon,
      killCount: row.killCount,
      startSec: row.startSec,
      endSec: row.endSec,
      durationSec: Math.max(0, row.endSec - row.startSec),
      previewStatus: row.previewStatus,
      previewUrl: buildR2PublicUrl(row.previewR2Key),
      thumbnailUrl: buildR2PublicUrl(row.thumbnailR2Key),
      takeNumber: row.takeNumber,
      createdAt: row.createdAt,
    };
  });
}

export async function listPublicClips(
  db: Database,
  params: ClipFilters & { page: number; pageSize?: number },
): Promise<{ items: PublicClipItem[]; total: number }> {
  const pageSize = params.pageSize ?? CLIPS_PAGE_SIZE;
  const page = Math.max(1, params.page);
  const where = and(visibleClipPredicate(), ...filterPredicates(params));

  const [countRows, rows] = await Promise.all([
    db
      .select({ total: sql<number>`count(*)::int` })
      .from(clips)
      .innerJoin(matches, eq(matches.id, clips.matchId))
      .where(where),
    db
      .select(CLIP_LIST_COLUMNS)
      .from(clips)
      .innerJoin(matches, eq(matches.id, clips.matchId))
      .where(where)
      .orderBy(desc(clips.createdAt), desc(clips.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
  ]);

  return {
    items: await mapClipRows(db, rows as ClipListRow[]),
    total: countRows[0]?.total ?? 0,
  };
}

export async function getClipFilterOptions(db: Database): Promise<{
  maps: string[];
  regions: string[];
  weapons: string[];
}> {
  const where = visibleClipPredicate();
  const [mapRows, regionRows, weaponRows] = await Promise.all([
    db
      .selectDistinct({ v: clips.mapName })
      .from(clips)
      .innerJoin(matches, eq(matches.id, clips.matchId))
      .where(where)
      .orderBy(asc(clips.mapName)),
    db
      .selectDistinct({ v: clips.region })
      .from(clips)
      .innerJoin(matches, eq(matches.id, clips.matchId))
      .where(where)
      .orderBy(asc(clips.region)),
    db
      .selectDistinct({ v: clips.primaryWeapon })
      .from(clips)
      .innerJoin(matches, eq(matches.id, clips.matchId))
      .where(and(where, isNotNull(clips.primaryWeapon)))
      .orderBy(asc(clips.primaryWeapon)),
  ]);
  return {
    maps: mapRows.map((r) => r.v),
    regions: regionRows.map((r) => r.v),
    weapons: weaponRows.map((r) => r.v).filter((v): v is string => !!v),
  };
}

export interface ClipDetail extends PublicClipItem {
  creatorSteamId: string;
  demoDurationSec: number;
  fightStartSec: number | null;
  markerSec: number;
  autoStartSec: number;
  autoEndSec: number;
  markersJson: ClipMarkerEntry[];
  capturedKillsJson: ClipCapturedKill[];
  nearbyEventsJson: ClipNearbyEvent[];
  isHidden: boolean;
  lastError: string | null;
  matchHidden: boolean;
  povProfileHidden: boolean;
  matchEndedAt: Date;
}

/** Loads a clip regardless of visibility; callers decide who may see it. */
export async function getClipDetail(
  db: Database,
  id: number,
): Promise<ClipDetail | null> {
  const rows = await db
    .select({
      ...CLIP_LIST_COLUMNS,
      creatorSteamId: clips.creatorSteamId,
      demoDurationSec: clips.demoDurationSec,
      fightStartSec: clips.fightStartSec,
      markerSec: clips.markerSec,
      autoStartSec: clips.autoStartSec,
      autoEndSec: clips.autoEndSec,
      markersJson: clips.markersJson,
      capturedKillsJson: clips.capturedKillsJson,
      nearbyEventsJson: clips.nearbyEventsJson,
      isHidden: clips.isHidden,
      lastError: clips.lastError,
      matchHidden: matches.isHidden,
      matchEndedAt: matches.endedAt,
      povProfileVisible: sql<boolean>`${notHiddenProfileSql(clips.povSteamId)}`,
    })
    .from(clips)
    .innerJoin(matches, eq(matches.id, clips.matchId))
    .where(eq(clips.id, id))
    .limit(1);

  const row = rows[0];
  if (!row) {
    return null;
  }
  const [item] = await mapClipRows(db, [row as ClipListRow]);
  if (!item) {
    return null;
  }
  return {
    ...item,
    creatorSteamId: row.creatorSteamId,
    demoDurationSec: row.demoDurationSec,
    fightStartSec: row.fightStartSec,
    markerSec: row.markerSec,
    autoStartSec: row.autoStartSec,
    autoEndSec: row.autoEndSec,
    markersJson: row.markersJson,
    capturedKillsJson: row.capturedKillsJson,
    nearbyEventsJson: row.nearbyEventsJson,
    isHidden: row.isHidden,
    lastError: row.lastError,
    matchHidden: row.matchHidden,
    povProfileHidden: !row.povProfileVisible,
    matchEndedAt: row.matchEndedAt,
  };
}

export function isClipPubliclyVisible(clip: ClipDetail): boolean {
  return (
    !clip.isHidden &&
    !clip.matchHidden &&
    !clip.povProfileHidden &&
    clip.previewStatus !== "failed"
  );
}

export async function getClipsForMatch(
  db: Database,
  matchId: number,
  limit = 12,
): Promise<PublicClipItem[]> {
  const rows = await db
    .select(CLIP_LIST_COLUMNS)
    .from(clips)
    .innerJoin(matches, eq(matches.id, clips.matchId))
    .where(and(visibleClipPredicate(), eq(clips.matchId, matchId)))
    .orderBy(asc(clips.markerSec), asc(clips.id))
    .limit(limit);
  return mapClipRows(db, rows as ClipListRow[]);
}

export async function getClipsForPlayer(
  db: Database,
  steamId: string,
  limit = 8,
): Promise<PublicClipItem[]> {
  const rows = await db
    .select(CLIP_LIST_COLUMNS)
    .from(clips)
    .innerJoin(matches, eq(matches.id, clips.matchId))
    .where(and(visibleClipPredicate(), eq(clips.povSteamId, steamId)))
    .orderBy(desc(clips.createdAt), desc(clips.id))
    .limit(limit);
  return mapClipRows(db, rows as ClipListRow[]);
}

export interface ClipJobStatusItem {
  id: number;
  jobKind: string;
  tier: string;
  status: string;
  progressPct: number;
  stageText: string | null;
  queuePosition: number | null;
}

export async function getClipJobStatus(
  db: Database,
  clipId: number,
): Promise<ClipJobStatusItem[]> {
  const rows = await db
    .select({
      id: clipRenderJobs.id,
      jobKind: clipRenderJobs.jobKind,
      tier: clipRenderJobs.tier,
      status: clipRenderJobs.status,
      progressPct: clipRenderJobs.progressPct,
      stageText: clipRenderJobs.stageText,
      priority: clipRenderJobs.priority,
      createdAt: clipRenderJobs.createdAt,
    })
    .from(clipRenderJobs)
    .where(
      and(
        eq(clipRenderJobs.clipId, clipId),
        inArray(clipRenderJobs.status, ["queued", "running"]),
      ),
    )
    .orderBy(asc(clipRenderJobs.id));

  const result: ClipJobStatusItem[] = [];
  for (const row of rows) {
    let queuePosition: number | null = null;
    if (row.status === "queued") {
      const ahead = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(clipRenderJobs)
        .where(
          and(
            eq(clipRenderJobs.status, "queued"),
            sql`(${clipRenderJobs.priority} > ${row.priority} OR (${clipRenderJobs.priority} = ${row.priority} AND ${clipRenderJobs.createdAt} < ${row.createdAt}))`,
          ),
        );
      queuePosition = 1 + (ahead[0]?.n ?? 0);
    }
    result.push({
      id: row.id,
      jobKind: row.jobKind,
      tier: row.tier,
      status: row.status,
      progressPct: row.progressPct,
      stageText: row.stageText,
      queuePosition,
    });
  }
  return result;
}
