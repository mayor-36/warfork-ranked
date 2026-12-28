import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  DEFAULT_CLIP_RENDER_PRESET_CFG,
  resolvePublicPlayerName,
  type CupVodChapter,
  type CupVodCodec,
  type CupVodPovMode,
  type CupVodTier,
} from "@warfork-ranked/shared";
import {
  clipRenderPresets,
  competitions,
  cupMatches,
  cupMatchGames,
  cupVods,
  matches,
  playerModeration,
  playerProfiles,
  players,
  slurAllowlist,
  slurRules,
  type Database,
} from "@warfork-ranked/db";
import {
  claimNextRenderJob,
  type ClaimedRenderJob,
} from "./queue.js";

export const CUP_VOD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_CONCURRENT_CUP_VODS_PER_COMPETITION = 1;
export const MAX_CONCURRENT_CUP_VODS_GLOBAL = 2;
export const CUP_VOD_WATCHDOG_PER_MATCH_MS = 45 * 60 * 1000;
export const CUP_VOD_WATCHDOG_MAX_MS = 4 * 60 * 60 * 1000;
export const CUP_VOD_HEARTBEAT_INTERVAL_MS = 15_000;

export interface CupVodSourceMatch {
  id: number;
  demoR2Key: string | null;
  demoFilename: string | null;
  mapName: string | null;
  gameNumber: number;
  player1Score: number | null;
  player2Score: number | null;
}

export interface ClaimedCupVodJob {
  id: number;
  competitionId: number;
  cupMatchId: number;
  requestedBySteamId: string;
  povMode: CupVodPovMode;
  povSteamId: string | null;
  tier: CupVodTier;
  codec: CupVodCodec;
  presetId: number | null;
  includeTitleCards: boolean;
  sourceMatchIds: number[];
  attempts: number;
  competition: {
    id: number;
    slug: string;
    title: string;
  };
  cupMatch: {
    id: number;
    matchKey: string;
    stageLabel: string;
    bestOf: number;
    player1SteamId: string | null;
    player2SteamId: string | null;
    player1Wins: number;
    player2Wins: number;
    player1Name: string;
    player2Name: string;
  };
  sourceMatches: CupVodSourceMatch[];
  presetCfg: string;
}

export interface CompletedCupVodArtifacts {
  r2Key: string;
  fileSizeBytes: number;
  durationSec: number;
  chapters: CupVodChapter[];
}

export type ClaimedWorkItem =
  | { kind: "clip"; job: ClaimedRenderJob }
  | { kind: "cup_vod"; vod: ClaimedCupVodJob };

export function computeCupVodExpiresAt(completedAt: Date): Date {
  return new Date(completedAt.getTime() + CUP_VOD_TTL_MS);
}

/**
 * Dynamic watchdog timeout for stitched series VOD jobs:
 * `min(4h, sourceMatchIds.length * 45m)`.
 */
export function computeCupVodWatchdogTimeoutMs(
  sourceMatchCount: number,
): number {
  const safeCount = Math.max(1, Math.floor(sourceMatchCount));
  return Math.min(
    CUP_VOD_WATCHDOG_MAX_MS,
    safeCount * CUP_VOD_WATCHDOG_PER_MATCH_MS,
  );
}

function extractFirstIdRow(res: unknown): number | null {
  const rows = Array.isArray(res)
    ? res
    : ((res as { rows?: Array<{ id?: number | string }> }).rows ?? []);
  const first = rows[0] as { id?: number | string } | undefined;
  if (!first || first.id === undefined || first.id === null) {
    return null;
  }
  const num = typeof first.id === "number" ? first.id : Number(first.id);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

async function resolveVodPlayerNames(
  db: Database,
  steamIds: readonly (string | null)[],
): Promise<Map<string, string>> {
  const uniqueIds = Array.from(
    new Set(
      steamIds.filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  );
  const resolved = new Map<string, string>();
  if (uniqueIds.length === 0) {
    return resolved;
  }

  // Strictly select only the columns granted to `warfork_clip_renderer`
  // in packages/db/src/ensureClipRendererRole.ts.
  const [playerRows, profileRows, moderationRows, slurRuleRows, slurAllowRows] =
    await Promise.all([
      db
        .select({
          steamId: players.steamId,
          latestName: players.latestName,
          latestNameRaw: players.latestNameRaw,
        })
        .from(players)
        .where(inArray(players.steamId, uniqueIds)),
      db
        .select({
          steamId: playerProfiles.steamId,
          preferredNameClean: playerProfiles.preferredNameClean,
          preferredNameRaw: playerProfiles.preferredNameRaw,
        })
        .from(playerProfiles)
        .where(inArray(playerProfiles.steamId, uniqueIds)),
      db
        .select({
          steamId: playerModeration.steamId,
          obscureName: playerModeration.obscureName,
          displayNameOverride: playerModeration.displayNameOverride,
        })
        .from(playerModeration)
        .where(inArray(playerModeration.steamId, uniqueIds)),
      Promise.resolve()
        .then(() =>
          db
            .select({
              id: slurRules.id,
              normalizedTerm: slurRules.normalizedTerm,
              matchMode: slurRules.matchMode,
            })
            .from(slurRules)
            .where(eq(slurRules.isActive, true)),
        )
        .catch(() => []),
      Promise.resolve()
        .then(() =>
          db
            .select({ normalizedTerm: slurAllowlist.normalizedTerm })
            .from(slurAllowlist),
        )
        .catch(() => []),
    ]);

  const playerById = new Map(playerRows.map((row) => [row.steamId, row]));
  const profileById = new Map(profileRows.map((row) => [row.steamId, row]));
  const modById = new Map(moderationRows.map((row) => [row.steamId, row]));
  const activeSlurRules = Array.isArray(slurRuleRows)
    ? slurRuleRows.map((r) => ({
        id: r.id,
        normalizedTerm: r.normalizedTerm,
        matchMode: (r.matchMode === "word" ? "word" : "substring") as
          | "word"
          | "substring",
      }))
    : [];
  const activeSlurAllowlist = Array.isArray(slurAllowRows)
    ? slurAllowRows.map((r) => r.normalizedTerm)
    : [];

  for (const steamId of uniqueIds) {
    const p = playerById.get(steamId);
    const prof = profileById.get(steamId);
    const mod = modById.get(steamId);
    const display = resolvePublicPlayerName({
      rawName: p?.latestNameRaw ?? p?.latestName ?? steamId,
      cleanName: p?.latestName ?? steamId,
      preferredNameRaw: prof?.preferredNameRaw ?? null,
      preferredNameClean: prof?.preferredNameClean ?? null,
      moderation: mod
        ? {
            obscureName: mod.obscureName,
            displayNameOverride: mod.displayNameOverride,
          }
        : null,
      slurRules: activeSlurRules,
      slurAllowlist: activeSlurAllowlist,
    });
    resolved.set(steamId, display.nameClean);
  }

  return resolved;
}

/**
 * Claims strictly ONE queued `cup_vods` job ONLY when:
 * 1. No `clip_render_jobs` row is currently `queued` (strict lower priority).
 * 2. Fewer than `MAX_CONCURRENT_CUP_VODS_GLOBAL` (2) VODs are `rendering` globally.
 * 3. No other VOD for the same `competition_id` is currently `rendering` (max 1 per competition).
 * Uses a transaction-scoped advisory lock + `FOR UPDATE OF v SKIP LOCKED`
 * ordered by `created_at ASC LIMIT 1` to enforce caps atomically across workers.
 */
export async function claimNextCupVodJob(
  db: Database,
  now: Date = new Date(),
): Promise<ClaimedCupVodJob | null> {
  const claimedRow = await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('warfork_cup_vod_claim'))`,
    );

    const res = await tx.execute(sql`
      SELECT v.id
      FROM cup_vods v
      WHERE v.status = 'queued'
        AND NOT EXISTS (
          SELECT 1
          FROM clip_render_jobs crj
          WHERE crj.status = 'queued'
        )
        AND (
          SELECT COUNT(*)
          FROM cup_vods active_all
          WHERE active_all.status = 'rendering'
        ) < ${MAX_CONCURRENT_CUP_VODS_GLOBAL}
        AND NOT EXISTS (
          SELECT 1
          FROM cup_vods active_comp
          WHERE active_comp.competition_id = v.competition_id
            AND active_comp.status = 'rendering'
        )
      ORDER BY v.created_at ASC
      LIMIT 1
      FOR UPDATE OF v SKIP LOCKED
    `);

    const vodId = extractFirstIdRow(res);
    if (vodId === null) {
      return null;
    }

    const updated = await tx
      .update(cupVods)
      .set({
        status: "rendering",
        attempts: sql`${cupVods.attempts} + 1`,
        startedAt: now,
        workerHeartbeatAt: now,
        progressPct: 2,
        stageText: "preparing_assets",
        errorText: null,
      })
      .where(and(eq(cupVods.id, vodId), eq(cupVods.status, "queued")))
      .returning();

    return updated[0] ?? null;
  });

  if (!claimedRow) {
    return null;
  }

  try {
    const sourceMatchIds = Array.isArray(claimedRow.sourceMatchIds)
      ? claimedRow.sourceMatchIds.filter(
          (id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0,
        )
      : [];
    if (sourceMatchIds.length === 0) {
      throw new Error(
        `Claimed cup VOD #${claimedRow.id} has no valid source_match_ids.`,
      );
    }

    const [compRows, cupMatchRows, gameRows, matchRows, presetRows] =
      await Promise.all([
        db
          .select({
            id: competitions.id,
            slug: competitions.slug,
            title: competitions.title,
          })
          .from(competitions)
          .where(eq(competitions.id, claimedRow.competitionId))
          .limit(1),
        db
          .select({
            id: cupMatches.id,
            matchKey: cupMatches.matchKey,
            stageLabel: cupMatches.stageLabel,
            bestOf: cupMatches.bestOf,
            player1SteamId: cupMatches.player1SteamId,
            player2SteamId: cupMatches.player2SteamId,
            player1Wins: cupMatches.player1Wins,
            player2Wins: cupMatches.player2Wins,
          })
          .from(cupMatches)
          .where(eq(cupMatches.id, claimedRow.cupMatchId))
          .limit(1),
        db
          .select({
            matchId: cupMatchGames.matchId,
            gameNumber: cupMatchGames.gameNumber,
            mapName: cupMatchGames.mapName,
            player1Score: cupMatchGames.player1Score,
            player2Score: cupMatchGames.player2Score,
          })
          .from(cupMatchGames)
          .where(eq(cupMatchGames.cupMatchId, claimedRow.cupMatchId))
          .orderBy(asc(cupMatchGames.gameNumber)),
        // Strictly select only the columns granted on `matches` to `warfork_clip_renderer`.
        db
          .select({
            id: matches.id,
            demoR2Key: matches.demoR2Key,
            demoFilename: matches.demoFilename,
          })
          .from(matches)
          .where(inArray(matches.id, sourceMatchIds)),
        claimedRow.presetId !== null
          ? db
              .select({ cfgContent: clipRenderPresets.cfgContent })
              .from(clipRenderPresets)
              .where(eq(clipRenderPresets.id, claimedRow.presetId))
              .limit(1)
          : Promise.resolve([]),
      ]);

    const competition = compRows[0];
    if (!competition) {
      throw new Error(
        `Claimed cup VOD #${claimedRow.id} references missing competition #${claimedRow.competitionId}.`,
      );
    }

    const cupMatch = cupMatchRows[0];
    if (!cupMatch) {
      throw new Error(
        `Claimed cup VOD #${claimedRow.id} references missing cup_match #${claimedRow.cupMatchId}.`,
      );
    }

    const playerNames = await resolveVodPlayerNames(db, [
      cupMatch.player1SteamId,
      cupMatch.player2SteamId,
    ]);
    const matchById = new Map(matchRows.map((row) => [row.id, row]));
    const gameByMatchId = new Map(
      gameRows
        .filter((row): row is typeof row & { matchId: number } => row.matchId !== null)
        .map((row) => [row.matchId, row]),
    );

    const sourceMatches: CupVodSourceMatch[] = sourceMatchIds.map((matchId, idx) => {
      const m = matchById.get(matchId);
      if (!m) {
        throw new Error(
          `Claimed cup VOD #${claimedRow.id} references missing match #${matchId}.`,
        );
      }
      const g = gameByMatchId.get(matchId);
      return {
        id: m.id,
        demoR2Key: m.demoR2Key,
        demoFilename: m.demoFilename,
        mapName: g?.mapName ?? null,
        gameNumber: g?.gameNumber ?? idx + 1,
        player1Score: g?.player1Score ?? null,
        player2Score: g?.player2Score ?? null,
      };
    });

    const presetCfg = presetRows[0]?.cfgContent || DEFAULT_CLIP_RENDER_PRESET_CFG;

    return {
      id: claimedRow.id,
      competitionId: claimedRow.competitionId,
      cupMatchId: claimedRow.cupMatchId,
      requestedBySteamId: claimedRow.requestedBySteamId,
      povMode: claimedRow.povMode as CupVodPovMode,
      povSteamId: claimedRow.povSteamId,
      tier: claimedRow.tier as CupVodTier,
      codec: claimedRow.codec as CupVodCodec,
      presetId: claimedRow.presetId,
      includeTitleCards: claimedRow.includeTitleCards,
      sourceMatchIds,
      attempts: claimedRow.attempts,
      competition,
      cupMatch: {
        ...cupMatch,
        player1Name:
          (cupMatch.player1SteamId
            ? playerNames.get(cupMatch.player1SteamId)
            : undefined) ?? "Player 1",
        player2Name:
          (cupMatch.player2SteamId
            ? playerNames.get(cupMatch.player2SteamId)
            : undefined) ?? "Player 2",
      },
      sourceMatches,
      presetCfg,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    await failCupVodJob(db, claimedRow.id, msg, now).catch(() => {});
    throw err;
  }
}

/**
 * Single priority-ordered queue entrypoint for the renderer loop:
 * always claims `clip_render_jobs` before `cup_vods`.
 */
export async function claimNextWorkItem(
  db: Database,
  now: Date = new Date(),
  deps: {
    claimClipJob?: (
      db: Database,
      now: Date,
    ) => Promise<ClaimedRenderJob | null>;
    claimVodJob?: (
      db: Database,
      now: Date,
    ) => Promise<ClaimedCupVodJob | null>;
  } = {},
): Promise<ClaimedWorkItem | null> {
  const claimClip = deps.claimClipJob ?? claimNextRenderJob;
  const claimVod = deps.claimVodJob ?? claimNextCupVodJob;

  const clipJob = await claimClip(db, now);
  if (clipJob) {
    return { kind: "clip", job: clipJob };
  }

  const vodJob = await claimVod(db, now);
  if (vodJob) {
    return { kind: "cup_vod", vod: vodJob };
  }

  return null;
}

export async function updateCupVodProgress(
  db: Database,
  vodId: number,
  progressPct: number,
  stageText: string,
  now: Date = new Date(),
): Promise<void> {
  const clamped = Math.max(0, Math.min(100, Math.round(progressPct)));
  await db
    .update(cupVods)
    .set({
      progressPct: clamped,
      stageText,
      workerHeartbeatAt: now,
    })
    .where(and(eq(cupVods.id, vodId), eq(cupVods.status, "rendering")));
}

export async function touchCupVodHeartbeat(
  db: Database,
  vodId: number,
  now: Date = new Date(),
  expectedAttempts?: number,
): Promise<boolean> {
  const whereClause =
    expectedAttempts !== undefined
      ? and(
          eq(cupVods.id, vodId),
          eq(cupVods.status, "rendering"),
          eq(cupVods.attempts, expectedAttempts),
        )
      : and(eq(cupVods.id, vodId), eq(cupVods.status, "rendering"));

  const updated = await db
    .update(cupVods)
    .set({ workerHeartbeatAt: now })
    .where(whereClause)
    .returning({ id: cupVods.id });
  return updated.length > 0;
}

export async function completeCupVodJob(
  db: Database,
  vodId: number,
  artifacts: CompletedCupVodArtifacts,
  now: Date = new Date(),
  expectedAttempts?: number,
): Promise<boolean> {
  const whereClause =
    expectedAttempts !== undefined
      ? and(
          eq(cupVods.id, vodId),
          eq(cupVods.status, "rendering"),
          eq(cupVods.attempts, expectedAttempts),
        )
      : and(eq(cupVods.id, vodId), eq(cupVods.status, "rendering"));

  const updated = await db
    .update(cupVods)
    .set({
      status: "ready",
      progressPct: 100,
      stageText: "completed",
      errorText: null,
      workerHeartbeatAt: now,
      completedAt: now,
      expiresAt: computeCupVodExpiresAt(now),
      r2Key: artifacts.r2Key,
      fileSizeBytes: artifacts.fileSizeBytes,
      durationSec: artifacts.durationSec,
      chaptersJson: artifacts.chapters,
    })
    .where(whereClause)
    .returning({ id: cupVods.id });

  return updated.length > 0;
}

export async function failCupVodJob(
  db: Database,
  vodId: number,
  errorMessage: string,
  now: Date = new Date(),
  expectedAttempts?: number,
): Promise<boolean> {
  const truncated = errorMessage.slice(0, 2000);
  const whereClause =
    expectedAttempts !== undefined
      ? and(
          eq(cupVods.id, vodId),
          eq(cupVods.status, "rendering"),
          eq(cupVods.attempts, expectedAttempts),
        )
      : and(eq(cupVods.id, vodId), eq(cupVods.status, "rendering"));

  const updated = await db
    .update(cupVods)
    .set({
      status: "failed",
      stageText: "failed",
      errorText: truncated,
      workerHeartbeatAt: now,
      completedAt: now,
    })
    .where(whereClause)
    .returning({ id: cupVods.id });

  return updated.length > 0;
}
