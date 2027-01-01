import { and, asc, desc, eq, isNotNull, isNull, notInArray, sql } from "drizzle-orm";
import {
  CLIP_JOB_PRIORITIES,
  CLIP_PUBLIC_PREVIEW_MAX_BYTES,
  frameClipBookmark,
  matchClipSchema,
  mergeOverlappingClips,
  parseDemoEvents,
  reclassifyDemoEventsForPov,
  resolveBookmarkDemoSec,
  steamId64Schema,
  type FramedClip,
  type MatchClip,
  type ParsedDemo,
} from "@warfork-ranked/shared";
import {
  clipRenderJobs,
  clipRenderPresets,
  clips,
  matches,
  matchParticipants,
  type Database,
} from "@warfork-ranked/db";
import { defaultLogger, serializeError, type Logger } from "../logger.js";
import { resolveCanonicalSteamIds } from "../admin/mergePlayerAccounts.js";
import type { R2FullUploader } from "../storage/r2.js";

export interface MatchClipIngestRecord {
  id: number;
  mapName: string;
  region: string;
  gametype: string;
  demoR2Key: string | null;
  clips: MatchClip[];
  clipsProcessedAt: Date | null;
}

export interface IngestClipsForMatchOptions {
  r2Uploader?: Pick<R2FullUploader, "enabled" | "downloadObject">;
  demoBuffer?: Buffer | null;
  logger?: Logger;
  now?: () => Date;
}

export interface IngestClipsForMatchResult {
  matchId: number;
  status: "processed" | "skipped_no_demo" | "skipped_already_processed";
  bookmarksTotal: number;
  clipsFramed: number;
  clipsInserted: number;
  jobsEnqueued: number;
}

export interface SweepPendingMatchClipsOptions {
  r2Uploader: Pick<R2FullUploader, "enabled" | "downloadObject">;
  logger?: Logger;
  limit?: number;
  now?: () => Date;
}

export interface SweepPendingMatchClipsResult {
  matchesScanned: number;
  matchesProcessed: number;
  clipsInserted: number;
  jobsEnqueued: number;
  errors: number;
}

interface ParticipantSummary {
  steamId: string | null;
  teamIndex: number;
  nameRaw: string;
  nameClean: string;
  isBot: boolean;
}

function isValidSteamId64(value: string | null | undefined): value is string {
  if (!value) {
    return false;
  }
  return steamId64Schema.safeParse(value.trim()).success;
}

function resolveNamesForClip(
  clip: FramedClip,
  participants: readonly ParticipantSummary[],
  parsedDemo: ParsedDemo,
): {
  povNameRaw: string;
  povNameClean: string;
  opponentNameRaw: string | null;
  opponentNameClean: string | null;
} {
  const povParticipant = participants.find(
    (p) => p.steamId !== null && p.steamId === clip.povSteamId,
  );

  let povNameRaw = povParticipant?.nameRaw ?? "";
  let povNameClean = povParticipant?.nameClean ?? "";

  if (!povNameClean) {
    const demoPlayers = Object.values(parsedDemo.players);
    const demoPlayer =
      demoPlayers.find((p) => p.steamId && p.steamId === clip.povSteamId) ??
      demoPlayers.find(
        (p) => clip.povClientNum !== null && p.slot === clip.povClientNum,
      );
    if (demoPlayer) {
      povNameRaw = demoPlayer.rawName || demoPlayer.cleanName;
      povNameClean = demoPlayer.cleanName || demoPlayer.rawName;
    }
  }

  if (!povNameClean) {
    povNameRaw = clip.povSteamId;
    povNameClean = clip.povSteamId;
  }

  const opponentParticipant = participants.find(
    (p) =>
      !p.isBot &&
      (povParticipant
        ? p.teamIndex !== povParticipant.teamIndex
        : p.steamId !== clip.povSteamId),
  );

  return {
    povNameRaw,
    povNameClean,
    opponentNameRaw: opponentParticipant?.nameRaw ?? null,
    opponentNameClean: opponentParticipant?.nameClean ?? null,
  };
}

/**
 * Parses a match's archived `.wfdz22` demo against its in-game `clips[]`
 * bookmarks, frames & merges overlapping same-POV clips, inserts `clips` rows
 * idempotently (`onConflictDoNothing` on `clip_key`), enqueues priority-100
 * `720p60` H.264 render jobs ONLY for newly inserted clips, and stamps
 * `matches.clips_processed_at`.
 */
export async function ingestClipsForMatch(
  db: Database,
  match: MatchClipIngestRecord,
  options: IngestClipsForMatchOptions = {},
): Promise<IngestClipsForMatchResult> {
  const logger = options.logger ?? defaultLogger;
  const now = options.now ?? (() => new Date());

  if (match.clipsProcessedAt !== null) {
    return {
      matchId: match.id,
      status: "skipped_already_processed",
      bookmarksTotal: Array.isArray(match.clips) ? match.clips.length : 0,
      clipsFramed: 0,
      clipsInserted: 0,
      jobsEnqueued: 0,
    };
  }

  const rawBookmarks = Array.isArray(match.clips) ? match.clips : [];
  if (rawBookmarks.length === 0) {
    await db
      .update(matches)
      .set({ clipsProcessedAt: now() })
      .where(eq(matches.id, match.id));
    return {
      matchId: match.id,
      status: "processed",
      bookmarksTotal: 0,
      clipsFramed: 0,
      clipsInserted: 0,
      jobsEnqueued: 0,
    };
  }

  let demoBuffer =
    options.demoBuffer && options.demoBuffer.byteLength > 0
      ? options.demoBuffer
      : null;

  if (!demoBuffer) {
    if (!match.demoR2Key || !options.r2Uploader?.enabled) {
      logger.warn("clip_ingest_demo_unavailable", {
        matchId: match.id,
        hasDemoR2Key: Boolean(match.demoR2Key),
        r2Enabled: Boolean(options.r2Uploader?.enabled),
      });
      return {
        matchId: match.id,
        status: "skipped_no_demo",
        bookmarksTotal: rawBookmarks.length,
        clipsFramed: 0,
        clipsInserted: 0,
        jobsEnqueued: 0,
      };
    }
    demoBuffer = await options.r2Uploader.downloadObject(match.demoR2Key);
  }

  const parsedBase = parseDemoEvents(
    demoBuffer,
    {},
    {
      label: match.demoR2Key ?? `match_${match.id}.wfdz22`,
      warn: (message) =>
        logger.warn("clip_ingest_demo_parser_warning", {
          matchId: match.id,
          message,
        }),
    },
  );

  const headerDuration =
    parsedBase.header?.duration && parsedBase.header.duration > 0
      ? parsedBase.header.duration
      : 0;
  const demoDurationSec = Math.max(
    0,
    headerDuration,
    parsedBase.lastDemoSec ?? 0,
  );

  const participants = await db
    .select({
      steamId: matchParticipants.steamId,
      teamIndex: matchParticipants.teamIndex,
      nameRaw: matchParticipants.nameRaw,
      nameClean: matchParticipants.nameClean,
      isBot: matchParticipants.isBot,
    })
    .from(matchParticipants)
    .where(eq(matchParticipants.matchId, match.id));

  const framedCandidates: FramedClip[] = [];

  for (const rawEntry of rawBookmarks) {
    const parsedEntry = matchClipSchema.safeParse(rawEntry);
    if (!parsedEntry.success) {
      logger.warn("clip_ingest_invalid_bookmark_skipped", {
        matchId: match.id,
        issues: parsedEntry.error.issues.map((i) => i.message),
      });
      continue;
    }

    const bookmark = parsedEntry.data;
    const reclassified = reclassifyDemoEventsForPov(parsedBase, {
      steamId: bookmark.steamId ?? null,
      targetSteamId: bookmark.targetSteamId ?? null,
      clientNum: bookmark.clientNum ?? null,
      targetClientNum: bookmark.targetClientNum ?? null,
    });

    const demoPlayerSteamId =
      reclassified.userEntNum !== null
        ? reclassified.players[reclassified.userEntNum]?.steamId
        : undefined;

    const isSpectatorBookmark =
      bookmark.targetClientNum !== null &&
      bookmark.targetClientNum !== undefined &&
      bookmark.clientNum !== null &&
      bookmark.clientNum !== undefined &&
      bookmark.targetClientNum !== bookmark.clientNum;

    const povSteamId = isValidSteamId64(bookmark.targetSteamId)
      ? bookmark.targetSteamId
      : isSpectatorBookmark
        ? isValidSteamId64(demoPlayerSteamId)
          ? demoPlayerSteamId
          : null
        : isValidSteamId64(bookmark.steamId)
          ? bookmark.steamId
          : isValidSteamId64(demoPlayerSteamId)
            ? demoPlayerSteamId
            : null;

    if (!povSteamId) {
      logger.warn("clip_ingest_unresolvable_pov_skipped", {
        matchId: match.id,
        timestampSeconds: bookmark.timestampSeconds,
      });
      continue;
    }

    const rawCreatorSteamId = isValidSteamId64(bookmark.steamId)
      ? bookmark.steamId
      : povSteamId;

    const canonicalClipIds = await resolveCanonicalSteamIds(db, [
      povSteamId,
      rawCreatorSteamId,
    ]);
    const resolvedPovSteamId = canonicalClipIds.get(povSteamId) ?? povSteamId;
    const creatorSteamId =
      canonicalClipIds.get(rawCreatorSteamId) ?? rawCreatorSteamId;

    const markerSec = resolveBookmarkDemoSec(
      bookmark.timestampSeconds,
      parsedBase.fightStartSec,
      demoDurationSec,
    );

    const framed = frameClipBookmark({
      matchId: match.id,
      creatorSteamId,
      povSteamId: resolvedPovSteamId,
      povClientNum: bookmark.targetClientNum ?? bookmark.clientNum,
      markerSec,
      timestampSeconds: bookmark.timestampSeconds,
      killCount: bookmark.killCount,
      clientNum: bookmark.clientNum,
      targetClientNum: bookmark.targetClientNum,
      parsedDemo: reclassified,
    });

    framedCandidates.push(framed);
  }

  const mergedClips = mergeOverlappingClips(framedCandidates);

  const defaultPresetRows = await db
    .select({ id: clipRenderPresets.id })
    .from(clipRenderPresets)
    .where(eq(clipRenderPresets.isActive, true))
    .orderBy(desc(clipRenderPresets.isDefault), asc(clipRenderPresets.id))
    .limit(1);

  const defaultPresetId = defaultPresetRows[0]?.id ?? null;

  let clipsInserted = 0;
  let jobsEnqueued = 0;
  const processedAt = now();

  await db.transaction(async (tx) => {
    for (const clip of mergedClips) {
      let startSec = clip.startSec;
      let endSec = clip.endSec;
      let autoStartSec = clip.autoStartSec;
      let autoEndSec = clip.autoEndSec;

      if (endSec - startSec < 1 && demoDurationSec >= 1) {
        endSec = Math.min(demoDurationSec, startSec + 1);
        if (endSec - startSec < 1) {
          startSec = Math.max(0, endSec - 1);
        }
        autoStartSec = startSec;
        autoEndSec = endSec;
      }

      if (endSec - startSec < 0.5) {
        logger.warn("clip_ingest_degenerate_duration_skipped", {
          matchId: match.id,
          clipKey: clip.clipKey,
          startSec,
          endSec,
          demoDurationSec,
        });
        continue;
      }

      const names = resolveNamesForClip(clip, participants, parsedBase);

      const inserted = await tx
        .insert(clips)
        .values({
          matchId: match.id,
          clipKey: clip.clipKey,
          creatorSteamId: clip.creatorSteamId,
          povSteamId: clip.povSteamId,
          povNameRaw: names.povNameRaw,
          povNameClean: names.povNameClean,
          opponentNameRaw: names.opponentNameRaw,
          opponentNameClean: names.opponentNameClean,
          mapName: match.mapName,
          region: match.region,
          gametype: match.gametype,
          demoDurationSec: clip.demoDurationSec,
          fightStartSec: clip.fightStartSec,
          markerSec: clip.markerSec,
          killCount: clip.killCount,
          markersJson: clip.markers,
          source: clip.source,
          primaryWeapon: clip.primaryWeapon,
          capturedKillsJson: clip.capturedKills,
          nearbyEventsJson: clip.nearbyEvents,
          autoStartSec,
          autoEndSec,
          startSec,
          endSec,
          previewStatus: "queued",
          takeNumber: 0,
        })
        .onConflictDoNothing({ target: clips.clipKey })
        .returning({ id: clips.id });

      const newClip = inserted[0];
      if (!newClip) {
        continue;
      }

      clipsInserted += 1;

      await tx.insert(clipRenderJobs).values({
        jobKind: "public_preview",
        clipId: newClip.id,
        exportId: null,
        presetId: defaultPresetId,
        tier: "720p60",
        codec: "h264",
        targetMaxBytes: CLIP_PUBLIC_PREVIEW_MAX_BYTES,
        startSec,
        endSec,
        priority: CLIP_JOB_PRIORITIES.publicPreview,
        status: "queued",
        requestedBySteamId: clip.creatorSteamId,
      });

      jobsEnqueued += 1;
    }

    await tx
      .update(matches)
      .set({ clipsProcessedAt: processedAt })
      .where(eq(matches.id, match.id));
  });

  logger.info("clip_ingest_match_processed", {
    matchId: match.id,
    bookmarksTotal: rawBookmarks.length,
    clipsFramed: mergedClips.length,
    clipsInserted,
    jobsEnqueued,
  });

  return {
    matchId: match.id,
    status: "processed",
    bookmarksTotal: rawBookmarks.length,
    clipsFramed: mergedClips.length,
    clipsInserted,
    jobsEnqueued,
  };
}

/**
 * Loads a match by ID and runs `ingestClipsForMatch` if it has pending clips.
 */
export async function ingestClipsForMatchById(
  db: Database,
  matchId: number,
  options: IngestClipsForMatchOptions = {},
): Promise<IngestClipsForMatchResult | null> {
  const rows = await db
    .select({
      id: matches.id,
      mapName: matches.mapName,
      region: matches.region,
      gametype: matches.gametype,
      demoR2Key: matches.demoR2Key,
      clips: matches.clips,
      clipsProcessedAt: matches.clipsProcessedAt,
    })
    .from(matches)
    .where(eq(matches.id, matchId))
    .limit(1);

  const match = rows[0];
  if (!match) {
    return null;
  }

  if (!Array.isArray(match.clips) || match.clips.length === 0) {
    if (match.clipsProcessedAt === null) {
      const now = options.now ?? (() => new Date());
      await db
        .update(matches)
        .set({ clipsProcessedAt: now() })
        .where(eq(matches.id, match.id));
    }
    return null;
  }

  return ingestClipsForMatch(db, match, options);
}

const MAX_SWEEP_TRANSIENT_FAILURES = 5;
const sweepBackoffByMatchId = new Map<
  number,
  { failures: number; retryAfterMs: number }
>();

function isPermanentDemoIngestError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const e = err as {
    name?: string;
    Code?: string;
    code?: string;
    message?: string;
    $metadata?: { httpStatusCode?: number };
  };
  if (
    e.name === "NoSuchKey" ||
    e.name === "NotFound" ||
    e.Code === "NoSuchKey" ||
    e.code === "NoSuchKey" ||
    e.$metadata?.httpStatusCode === 404
  ) {
    return true;
  }
  if (
    e.code === "Z_DATA_ERROR" ||
    e.code === "Z_BUF_ERROR" ||
    e.code === "ERR_BUFFER_TOO_LARGE"
  ) {
    return true;
  }
  const msg = typeof e.message === "string" ? e.message : "";
  return (
    msg.includes("exceeds max download size") ||
    msg.includes("byte limit") ||
    msg.includes("incorrect header check")
  );
}

export function resetClipIngestBackoffForTest(): void {
  sweepBackoffByMatchId.clear();
}

/**
 * Sweeps matches with unprocessed in-game clip bookmarks and an archived R2
 * demo, parsing demos and enqueuing `720p60` public preview render jobs.
 */
export async function sweepPendingMatchClips(
  db: Database,
  options: SweepPendingMatchClipsOptions,
): Promise<SweepPendingMatchClipsResult> {
  const logger = options.logger ?? defaultLogger;
  const limit = options.limit ?? 10;
  const nowFn = options.now ?? (() => new Date());
  const nowMs = nowFn().getTime();

  if (!options.r2Uploader.enabled) {
    return {
      matchesScanned: 0,
      matchesProcessed: 0,
      clipsInserted: 0,
      jobsEnqueued: 0,
      errors: 0,
    };
  }

  const activeBackoffIds: number[] = [];
  for (const [id, state] of sweepBackoffByMatchId.entries()) {
    if (state.retryAfterMs <= nowMs) {
      sweepBackoffByMatchId.delete(id);
    } else {
      activeBackoffIds.push(id);
    }
  }

  const whereClauses = [
    sql`jsonb_array_length(${matches.clips}) > 0`,
    isNotNull(matches.demoR2Key),
    isNull(matches.clipsProcessedAt),
  ];
  if (activeBackoffIds.length > 0) {
    whereClauses.push(notInArray(matches.id, activeBackoffIds));
  }

  const pendingMatches = await db
    .select({
      id: matches.id,
      mapName: matches.mapName,
      region: matches.region,
      gametype: matches.gametype,
      demoR2Key: matches.demoR2Key,
      clips: matches.clips,
      clipsProcessedAt: matches.clipsProcessedAt,
    })
    .from(matches)
    .where(and(...whereClauses))
    .orderBy(asc(matches.endedAt))
    .limit(limit);

  let matchesProcessed = 0;
  let clipsInserted = 0;
  let jobsEnqueued = 0;
  let errors = 0;

  for (const match of pendingMatches) {
    try {
      const result = await ingestClipsForMatch(db, match, {
        r2Uploader: options.r2Uploader,
        logger,
        now: nowFn,
      });
      sweepBackoffByMatchId.delete(match.id);
      if (result.status === "processed") {
        matchesProcessed += 1;
        clipsInserted += result.clipsInserted;
        jobsEnqueued += result.jobsEnqueued;
      }
    } catch (err: unknown) {
      errors += 1;
      const prev = sweepBackoffByMatchId.get(match.id);
      const failures = (prev?.failures ?? 0) + 1;
      const permanent =
        isPermanentDemoIngestError(err) ||
        failures >= MAX_SWEEP_TRANSIENT_FAILURES;

      if (permanent) {
        sweepBackoffByMatchId.delete(match.id);
        logger.error("clip_ingest_demo_unrecoverable", {
          matchId: match.id,
          demoR2Key: match.demoR2Key,
          failures,
          error: serializeError(err),
        });
        await db
          .update(matches)
          .set({ clipsProcessedAt: nowFn() })
          .where(eq(matches.id, match.id))
          .catch(() => {});
      } else {
        const backoffMs = Math.min(30 * 60_000, 60_000 * 2 ** (failures - 1));
        sweepBackoffByMatchId.set(match.id, {
          failures,
          retryAfterMs: nowMs + backoffMs,
        });
        logger.error("clip_ingest_sweep_match_error", {
          matchId: match.id,
          demoR2Key: match.demoR2Key,
          failures,
          retryInSec: Math.round(backoffMs / 1000),
          error: serializeError(err),
        });
      }
    }
  }

  return {
    matchesScanned: pendingMatches.length,
    matchesProcessed,
    clipsInserted,
    jobsEnqueued,
    errors,
  };
}
