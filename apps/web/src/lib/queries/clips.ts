import {
  and,
  asc,
  desc,
  eq,
  ilike,
  inArray,
  isNotNull,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  clips,
  matches,
  matchParticipants,
  playerProfiles,
  type Database,
} from "@warfork-ranked/db";
import {
  STEAM_ID_64_REGEX,
  stripWarforkColors,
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
  opponentSteamId: string | null;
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

async function buildClipFilterPredicates(
  db: Database,
  filters: ClipFilters,
  searchModCtx?: Awaited<ReturnType<typeof loadPublicModerationContext>>,
): Promise<SQL[]> {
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
    } else if (q.length >= 2) {
      const pattern = `%${escapeLikePattern(q)}%`;
      const modCtx = searchModCtx ?? (await loadPublicModerationContext(db, []));
      const [candidateProfiles, candidatePovNames] = await Promise.all([
        db
          .select({
            steamId: playerProfiles.steamId,
            preferredNameRaw: playerProfiles.preferredNameRaw,
            preferredNameClean: playerProfiles.preferredNameClean,
          })
          .from(playerProfiles)
          .where(ilike(playerProfiles.preferredNameClean, pattern))
          .limit(500),
        db
          .selectDistinct({
            povNameRaw: clips.povNameRaw,
            povNameClean: clips.povNameClean,
          })
          .from(clips)
          .where(ilike(clips.povNameClean, pattern))
          .limit(500),
      ]);

      const validPreferredSteamIds = candidateProfiles
        .filter(
          (row) =>
            row.preferredNameRaw &&
            row.preferredNameClean &&
            !modCtx.isTextSlur(row.preferredNameRaw) &&
            !modCtx.isTextSlur(row.preferredNameClean),
        )
        .map((row) => row.steamId);

      const validPovCleanNames = Array.from(
        new Set(
          candidatePovNames
            .filter(
              (row) =>
                !modCtx.isTextSlur(row.povNameRaw) &&
                !modCtx.isTextSlur(row.povNameClean),
            )
            .map((row) => row.povNameClean),
        ),
      );

      const notObscuredSql = sql`NOT EXISTS (
        SELECT 1 FROM player_moderation pm
        WHERE pm.steam_id = ${clips.povSteamId}
          AND pm.obscure_name = true
      )`;

      const namePreds: SQL[] = [];
      if (validPovCleanNames.length > 0) {
        namePreds.push(inArray(clips.povNameClean, validPovCleanNames));
      }
      if (validPreferredSteamIds.length > 0) {
        namePreds.push(inArray(clips.povSteamId, validPreferredSteamIds));
      }

      if (namePreds.length === 0) {
        preds.push(sql`false`);
      } else {
        preds.push(and(notObscuredSql, or(...namePreds)) as SQL);
      }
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
  if (rows.length === 0) {
    return [];
  }

  // Look up opponent SteamIDs from match_participants so name obscuring & overrides apply to opponents
  const matchIds = [...new Set(rows.map((r) => r.matchId))];
  const participantRows = await db
    .select({
      matchId: matchParticipants.matchId,
      steamId: matchParticipants.steamId,
      isBot: matchParticipants.isBot,
    })
    .from(matchParticipants)
    .where(inArray(matchParticipants.matchId, matchIds));

  const opponentSteamIdByRowKey = new Map<string, string>();
  const steamIds = new Set<string>(rows.map((r) => r.povSteamId));
  for (const row of rows) {
    const oppPart = participantRows.find(
      (p) =>
        p.matchId === row.matchId &&
        !p.isBot &&
        p.steamId !== null &&
        p.steamId !== row.povSteamId,
    );
    if (oppPart?.steamId) {
      opponentSteamIdByRowKey.set(`${row.matchId}:${row.povSteamId}`, oppPart.steamId);
      steamIds.add(oppPart.steamId);
    }
  }

  const modCtx = await loadPublicModerationContext(db, [...steamIds]);
  return rows.map((row) => {
    const pov = modCtx.resolveIdentityName(
      row.povSteamId,
      row.povNameRaw,
      row.povNameClean,
    );
    const oppSteamId =
      opponentSteamIdByRowKey.get(`${row.matchId}:${row.povSteamId}`) ?? null;
    const oppProfileHidden = oppSteamId
      ? modCtx.isProfileHidden(oppSteamId)
      : false;
    const opp =
      row.opponentNameRaw !== null
        ? modCtx.resolveIdentityName(
            oppSteamId,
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
      opponentSteamId: oppProfileHidden ? null : oppSteamId,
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

  let searchModCtx:
    | Awaited<ReturnType<typeof loadPublicModerationContext>>
    | undefined;
  if (params.player && params.player.trim().length > 0) {
    searchModCtx = await loadPublicModerationContext(db, []);
    if (searchModCtx.isTextSlur(params.player.trim())) {
      return { items: [], total: 0 };
    }
  }

  const filterPreds = await buildClipFilterPredicates(db, params, searchModCtx);
  const where = and(visibleClipPredicate(), ...filterPreds);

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

  // Apply slur filter & name moderation to capturedKillsJson and nearbyEventsJson
  const participants = await db
    .select({
      steamId: matchParticipants.steamId,
      nameClean: matchParticipants.nameClean,
      isBot: matchParticipants.isBot,
    })
    .from(matchParticipants)
    .where(eq(matchParticipants.matchId, row.matchId));

  const steamByCleanName = new Map<string, string>();
  const detailSteamIds = new Set<string>([row.povSteamId]);
  let matchOpponent: { steamId: string | null; nameClean: string } | null = null;
  for (const p of participants) {
    if (!p.isBot && p.steamId) {
      detailSteamIds.add(p.steamId);
      steamByCleanName.set(p.nameClean.toLowerCase(), p.steamId);
      if (p.steamId !== row.povSteamId && !matchOpponent) {
        matchOpponent = { steamId: p.steamId, nameClean: p.nameClean };
      }
    }
  }
  const modCtx = await loadPublicModerationContext(db, [...detailSteamIds]);
  const resolvedOpponentFallback = (() => {
    if (
      item.opponentNameRaw &&
      !/^player\s*[12]$/i.test(stripWarforkColors(item.opponentNameRaw).trim())
    ) {
      return item.opponentNameRaw;
    }
    if (matchOpponent) {
      const oppMod = modCtx.resolveIdentityName(
        matchOpponent.steamId,
        matchOpponent.nameClean,
        matchOpponent.nameClean,
      );
      if (
        oppMod.nameClean &&
        !/^player\s*[12]$/i.test(oppMod.nameClean.trim())
      ) {
        return oppMod.nameRaw;
      }
    }
    return "Opponent";
  })();

  const sanitizePlayerName = (raw: string): string => {
    const clean = stripWarforkColors(raw).trim();
    if (!clean || /^player\s*[12]$/i.test(clean) || /^unnamed$/i.test(clean)) {
      return resolvedOpponentFallback;
    }
    const sid = steamByCleanName.get(clean.toLowerCase()) ?? null;
    if (sid) {
      return modCtx.resolveName(sid, raw, clean).nameClean;
    }
    if (matchOpponent) {
      return resolvedOpponentFallback;
    }
    return modCtx.resolveName(null, raw, clean).nameClean;
  };

  const sanitizedKills: ClipCapturedKill[] = (row.capturedKillsJson ?? []).map(
    (k) => ({
      ...k,
      victim: sanitizePlayerName(k.victim),
    }),
  );

  const sanitizedNearby: ClipNearbyEvent[] = (row.nearbyEventsJson ?? []).map(
    (ev) => {
      if (ev.type === "user_kill") {
        return { ...ev, victim: sanitizePlayerName(ev.victim) };
      }
      if (ev.type === "user_death") {
        return { ...ev, attacker: sanitizePlayerName(ev.attacker) };
      }
      return ev;
    },
  );

  return {
    ...item,
    creatorSteamId: row.creatorSteamId,
    demoDurationSec: row.demoDurationSec,
    fightStartSec: row.fightStartSec,
    markerSec: row.markerSec,
    autoStartSec: row.autoStartSec,
    autoEndSec: row.autoEndSec,
    markersJson: row.markersJson,
    capturedKillsJson: sanitizedKills,
    nearbyEventsJson: sanitizedNearby,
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

export function isClipVisibleToViewer(
  clip: ClipDetail,
  viewer: { steamId: string; isAdmin: boolean } | null,
): boolean {
  if (viewer?.isAdmin) {
    return true;
  }
  if (isClipPubliclyVisible(clip)) {
    return true;
  }
  if (
    viewer &&
    !clip.isHidden &&
    !clip.matchHidden &&
    !(clip.povProfileHidden && viewer.steamId !== clip.povSteamId) &&
    (clip.creatorSteamId === viewer.steamId ||
      clip.povSteamId === viewer.steamId)
  ) {
    return true;
  }
  return false;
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
  viewer?: { steamId: string; isAdmin: boolean } | null,
): Promise<ClipJobStatusItem[]> {
  const res = await db.execute(sql`
    WITH queued_ranks AS (
      SELECT
        id,
        ROW_NUMBER() OVER (ORDER BY priority DESC, created_at ASC, id ASC)::int AS queue_position
      FROM clip_render_jobs
      WHERE status = 'queued'
    )
    SELECT
      j.id,
      j.job_kind AS "jobKind",
      j.tier,
      j.status,
      j.progress_pct AS "progressPct",
      j.stage_text AS "stageText",
      j.requested_by_steam_id AS "requestedBySteamId",
      qr.queue_position AS "queuePosition"
    FROM clip_render_jobs j
    LEFT JOIN queued_ranks qr ON qr.id = j.id
    WHERE j.clip_id = ${clipId}
      AND j.status IN ('queued', 'running')
    ORDER BY j.id ASC
  `);

  const rawRows = (
    Array.isArray(res)
      ? res
      : ((res as { rows?: Array<Record<string, unknown>> }).rows ?? [])
  ) as Array<{
    id: number;
    jobKind: string;
    tier: string;
    status: string;
    progressPct: number;
    stageText: string | null;
    requestedBySteamId: string | null;
    queuePosition: number | null;
  }>;

  const result: ClipJobStatusItem[] = [];
  for (const row of rawRows) {
    // Only expose personal high_quality_export progress to the requester or an admin
    if (
      row.jobKind === "high_quality_export" &&
      !viewer?.isAdmin &&
      (!viewer || row.requestedBySteamId !== viewer.steamId)
    ) {
      continue;
    }
    result.push({
      id: Number(row.id),
      jobKind: String(row.jobKind),
      tier: String(row.tier),
      status: String(row.status),
      progressPct: Number(row.progressPct) || 0,
      stageText: row.stageText ?? null,
      queuePosition:
        row.status === "queued" && row.queuePosition !== null
          ? Number(row.queuePosition)
          : null,
    });
  }
  return result;
}
