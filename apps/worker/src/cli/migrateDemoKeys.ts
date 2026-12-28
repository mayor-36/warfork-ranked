import { and, asc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import {
  containsSlur,
  stripWarforkColors,
  type SlurMatchMode,
  type SlurRuleLike,
} from "@warfork-ranked/shared";
import {
  clipRenderJobs,
  clips,
  createDb,
  cupMatchGames,
  cupVods,
  matches,
  matchParticipants,
  playerBans,
  playerModeration,
  servers,
  slurAllowlist,
  slurRules,
  type Database,
} from "@warfork-ranked/db";
import { isMainModule, loadWorkspaceEnv, parseWorkerEnv } from "../env.js";
import {
  createJsonLogger,
  defaultLogger,
  serializeError,
  type Logger,
} from "../logger.js";
import {
  buildDemoR2Key,
  buildNeutralDemoR2Key,
  createR2Uploader,
  type R2FullUploader,
} from "../storage/r2.js";

export interface SyncDemoKeysOptions {
  dryRun?: boolean;
  logger?: Logger;
}

export interface SyncDemoKeysResult {
  scanned: number;
  unchanged: number;
  migratedToNeutral: number;
  restoredToNormal: number;
  errors: number;
}

/**
 * Synchronizes R2 demo object keys with current moderation state:
 * - Matches with an obscured participant, active `hide_profile = true` ban,
 *   or slur in participant name / demo filename use neutral
 *   `demos/<gametype>/<YYYY>/<MM>/<matchUuid>.wfdz22` keys.
 * - Normal unmoderated matches retain their original demo filename
 *   `demos/<gametype>/<YYYY>/<MM>/<demoFilename>` and matching Content-Disposition.
 *
 * Performs 0 R2 API calls when all matches are already using their desired key.
 */
export async function syncDemoKeysWithModeration(
  db: Database,
  r2Uploader: R2FullUploader,
  options: SyncDemoKeysOptions = {},
): Promise<SyncDemoKeysResult> {
  const logger = options.logger ?? defaultLogger;
  const dryRun = options.dryRun ?? false;

  if (!r2Uploader.enabled) {
    return {
      scanned: 0,
      unchanged: 0,
      migratedToNeutral: 0,
      restoredToNormal: 0,
      errors: 0,
    };
  }

  const [ruleRows, allowRows, obscuredRows, hiddenBanRows] =
    await Promise.all([
      db
        .select({
          id: slurRules.id,
          normalizedTerm: slurRules.normalizedTerm,
          matchMode: slurRules.matchMode,
        })
        .from(slurRules)
        .where(eq(slurRules.isActive, true)),
      db
        .select({ normalizedTerm: slurAllowlist.normalizedTerm })
        .from(slurAllowlist),
      db
        .select({ steamId: playerModeration.steamId })
        .from(playerModeration)
        .where(eq(playerModeration.obscureName, true)),
      db
        .select({ steamId: playerBans.steamId })
        .from(playerBans)
        .where(
          and(
            eq(playerBans.hideProfile, true),
            isNull(playerBans.revokedAt),
            or(
              isNull(playerBans.expiresAt),
              sql`${playerBans.expiresAt} > NOW()`,
            ),
          ),
        ),
    ]);

  const obscuredSteamIds = new Set(obscuredRows.map((r) => r.steamId));
  const hiddenBanSteamIds = new Set(hiddenBanRows.map((r) => r.steamId));
  const rules: SlurRuleLike[] = ruleRows.map((r) => ({
    id: r.id,
    normalizedTerm: r.normalizedTerm,
    matchMode: r.matchMode === "word" ? ("word" as SlurMatchMode) : "substring",
  }));
  const allowlist = allowRows.map((a) => a.normalizedTerm);

  const BATCH_SIZE = 500;
  let lastId = 0;
  let scanned = 0;
  let unchanged = 0;
  let migratedToNeutral = 0;
  let restoredToNormal = 0;
  let errors = 0;

  while (true) {
    const matchRows = await db
      .select({
        id: matches.id,
        matchUuid: matches.matchUuid,
        gametype: matches.gametype,
        startedAt: matches.startedAt,
        demoFilename: matches.demoFilename,
        demoR2Key: matches.demoR2Key,
        serverSlug: servers.slug,
      })
      .from(matches)
      .leftJoin(servers, eq(matches.serverId, servers.id))
      .where(and(isNotNull(matches.demoR2Key), gt(matches.id, lastId)))
      .orderBy(asc(matches.id))
      .limit(BATCH_SIZE);

    if (matchRows.length === 0) {
      break;
    }

    lastId = matchRows[matchRows.length - 1]!.id;
    scanned += matchRows.length;

    const matchIds = matchRows.map((m) => m.id);
    const participantRows = await db
      .select({
        matchId: matchParticipants.matchId,
        steamId: matchParticipants.steamId,
        nameRaw: matchParticipants.nameRaw,
        nameClean: matchParticipants.nameClean,
      })
      .from(matchParticipants)
      .where(inArray(matchParticipants.matchId, matchIds));

    const participantsByMatch = new Map<number, typeof participantRows>();
    for (const p of participantRows) {
      const list = participantsByMatch.get(p.matchId) ?? [];
      list.push(p);
      participantsByMatch.set(p.matchId, list);
    }

    for (const row of matchRows) {
      if (!row.demoR2Key) continue;
      const ps = participantsByMatch.get(row.id) ?? [];

      let needsPrivacy = false;
      for (const p of ps) {
        if (
          p.steamId &&
          (obscuredSteamIds.has(p.steamId) || hiddenBanSteamIds.has(p.steamId))
        ) {
          needsPrivacy = true;
          break;
        }
        const clean = p.nameClean || stripWarforkColors(p.nameRaw);
        if (
          containsSlur(p.nameRaw, rules, allowlist) ||
          (clean !== p.nameRaw && containsSlur(clean, rules, allowlist))
        ) {
          needsPrivacy = true;
          break;
        }
      }
      if (
        !needsPrivacy &&
        row.demoFilename &&
        containsSlur(row.demoFilename, rules, allowlist)
      ) {
        needsPrivacy = true;
      }

      const serverSlug = row.serverSlug ?? undefined;
      const legacyTargetKey = needsPrivacy
        ? buildNeutralDemoR2Key(row.gametype, row.startedAt, row.matchUuid)
        : row.demoFilename
          ? buildDemoR2Key(row.gametype, row.startedAt, row.demoFilename)
          : row.demoR2Key;
      const scopedTargetKey = needsPrivacy
        ? buildNeutralDemoR2Key(
            row.gametype,
            row.startedAt,
            row.matchUuid,
            serverSlug,
          )
        : row.demoFilename
          ? buildDemoR2Key(
              row.gametype,
              row.startedAt,
              row.demoFilename,
              serverSlug,
            )
          : row.demoR2Key;
      const targetKey = scopedTargetKey;

      if (
        row.demoR2Key === scopedTargetKey ||
        row.demoR2Key === legacyTargetKey
      ) {
        unchanged += 1;
        continue;
      }

      if (dryRun) {
        logger.info("demo_key_sync_dry_run", {
          matchId: row.id,
          needsPrivacy,
          fromKey: row.demoR2Key,
          toKey: targetKey,
        });
        if (needsPrivacy) {
          migratedToNeutral += 1;
        } else {
          restoredToNormal += 1;
        }
        continue;
      }

      try {
        const body = await r2Uploader.downloadObject(row.demoR2Key);
        const uploadedKey = await r2Uploader.uploadDemo({
          gametype: row.gametype,
          startedAt: row.startedAt,
          demoFilename: row.demoFilename ?? `${row.matchUuid}.wfdz22`,
          ...(serverSlug ? { serverSlug } : {}),
          ...(needsPrivacy ? { matchUuid: row.matchUuid } : {}),
          body,
        });
        if (!uploadedKey) {
          throw new Error("R2 uploadDemo returned null.");
        }

        await db
          .update(matches)
          .set({ demoR2Key: uploadedKey })
          .where(eq(matches.id, row.id));

        // CB-G3-02: Avoid deleting the superseded demo key if an active clip or
        // cup VOD render job is currently referencing this match.
        const [activeClipJob, activeCupVod] = await Promise.all([
          db
            .select({ id: clipRenderJobs.id })
            .from(clipRenderJobs)
            .innerJoin(clips, eq(clipRenderJobs.clipId, clips.id))
            .where(
              and(
                eq(clips.matchId, row.id),
                inArray(clipRenderJobs.status, ["queued", "running"]),
              ),
            )
            .limit(1),
          db
            .select({ id: cupVods.id })
            .from(cupVods)
            .innerJoin(
              cupMatchGames,
              eq(cupMatchGames.cupMatchId, cupVods.cupMatchId),
            )
            .where(
              and(
                eq(cupMatchGames.matchId, row.id),
                inArray(cupVods.status, ["queued", "rendering"]),
              ),
            )
            .limit(1),
        ]);

        if (activeClipJob.length === 0 && activeCupVod.length === 0) {
          await r2Uploader
            .deleteObject(row.demoR2Key)
            .catch((delErr: unknown) => {
              logger.warn("demo_key_sync_old_delete_failed", {
                matchId: row.id,
                oldKey: row.demoR2Key,
                error: serializeError(delErr),
              });
            });
        } else {
          logger.info("demo_key_sync_old_delete_deferred_active_render", {
            matchId: row.id,
            oldKey: row.demoR2Key,
            newKey: uploadedKey,
          });
        }

        if (needsPrivacy) {
          migratedToNeutral += 1;
        } else {
          restoredToNormal += 1;
        }
        logger.info("demo_key_synced", {
          matchId: row.id,
          needsPrivacy,
          fromKey: row.demoR2Key,
          toKey: uploadedKey,
        });
      } catch (err: unknown) {
        errors += 1;
        logger.error("demo_key_sync_failed", {
          matchId: row.id,
          needsPrivacy,
          fromKey: row.demoR2Key,
          toKey: targetKey,
          error: serializeError(err),
        });
      }
    }

    if (matchRows.length < BATCH_SIZE) {
      break;
    }
  }

  return {
    scanned,
    unchanged,
    migratedToNeutral,
    restoredToNormal,
    errors,
  };
}

async function main(): Promise<void> {
  loadWorkspaceEnv();
  const dryRun = process.argv.includes("--dry-run");
  const env = parseWorkerEnv();
  const logger = createJsonLogger({ service: "warfork-ranked-sync-demos" });
  const { db, close } = createDb(env.databaseUrl);
  const r2Uploader = createR2Uploader(env, { logger });

  try {
    const result = await syncDemoKeysWithModeration(db, r2Uploader, {
      dryRun,
      logger,
    });
    console.log(
      `Demo key sync (${dryRun ? "dry-run" : "live"}): scanned=${result.scanned}, unchanged=${result.unchanged}, migratedToNeutral=${result.migratedToNeutral}, restoredToNormal=${result.restoredToNormal}, errors=${result.errors}`,
    );
    if (result.errors > 0) {
      process.exitCode = 1;
    }
  } finally {
    await close();
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error("Failed to sync demo keys:", err);
    process.exit(1);
  });
}
