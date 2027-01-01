import { createHash } from "node:crypto";
import { readdir, readFile, stat, unlink } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { and, eq, gte, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import {
  getRequiredPermissionForJob,
  isSafeHudAssetFilename,
  matchLogSchema,
  normalizeMapSlug,
  playerAccountMergeSchema,
  resolveEffectiveRole,
  hasPermission,
  type AdminRole,
} from "@warfork-ranked/shared";
import {
  adminAuditLogs,
  adminJobs,
  adminUsers,
  clipHudAssets,
  maps,
  matches,
  servers,
  type AdminJob,
  type Database,
} from "@warfork-ranked/db";
import { recalculateRatings } from "../cli/recalculate.js";
import { recalculateXp } from "../ingest/xp.js";
import type { WorkerEnv } from "../env.js";
import { invalidateRatingsSnapshotCache } from "../http/snapshotCache.js";
import { shouldUseNeutralDemoKey } from "../ingest/moderation.js";
import { ingestMatch } from "../ingest/processor.js";
import { defaultLogger, serializeError, type Logger } from "../logger.js";
import {
  isDemoBufferCompleteAsync,
  MAX_DEMO_BYTES,
  type SftpAuthConfig,
} from "../sftp/poller.js";
import type { R2FullUploader } from "../storage/r2.js";
import {
  executeServerRcon,
  executeSshForcedRestart,
} from "./rconControl.js";
import { encryptRconPassword, parseRconEncKey } from "./rconCrypto.js";
import {
  deployServerAssets,
  testServerConnection,
  type DeployServerAssetsDeps,
  type TestServerConnectionOptions,
} from "./serverDeploy.js";
import { syncMapsWithR2 } from "./syncMapsR2.js";
import { mergePlayerAccounts } from "./mergePlayerAccounts.js";

const SAFE_STAGED_FILENAME_REGEX = /^[A-Za-z0-9._-]+$/;

function resolveStagedUploadPath(uploadDir: string, stagedName: string): string {
  const clean = basename(stagedName);
  if (
    !clean ||
    clean !== stagedName ||
    clean.startsWith(".") ||
    clean.includes("..") ||
    !SAFE_STAGED_FILENAME_REGEX.test(clean)
  ) {
    throw new Error(`Invalid staged upload filename "${stagedName}".`);
  }
  const baseDir = resolve(uploadDir);
  const fullPath = resolve(baseDir, clean);
  if (!fullPath.startsWith(baseDir)) {
    throw new Error(`Path traversal rejected for staged upload "${stagedName}".`);
  }
  return fullPath;
}

async function unlinkStagedFiles(paths: readonly string[]): Promise<void> {
  for (const filePath of paths) {
    await unlink(filePath).catch(() => {});
  }
}

export function collectStagedUploadPaths(
  uploadDir: string,
  paramsJson: Record<string, unknown> | null | undefined,
): string[] {
  if (!paramsJson || typeof paramsJson !== "object") {
    return [];
  }
  const seen = new Set<string>();
  for (const [key, value] of Object.entries(paramsJson)) {
    if (key.endsWith("StagedFile") && typeof value === "string" && value.trim()) {
      try {
        seen.add(resolveStagedUploadPath(uploadDir, value));
      } catch {
        // Skip invalid path names without blocking cleanup of valid staged files
      }
    }
  }
  return [...seen];
}

export const DEFAULT_STALE_ADMIN_JOB_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes
export const DEFAULT_ORPHAN_UPLOAD_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour

export interface ReapAdminJobsAndUploadsResult {
  staleJobsFailed: number;
  orphanFilesDeleted: number;
}

/**
 * Recovers `admin_jobs` left stuck in `running` (e.g. after a worker crash/restart)
 * and removes orphaned staged upload files older than `orphanFileMaxAgeMs` that are
 * not referenced by any `pending` or `running` job.
 */
export async function reapStaleAdminJobsAndUploads(
  db: Database,
  options: {
    uploadDir: string;
    staleJobTimeoutMs?: number;
    orphanFileMaxAgeMs?: number;
    logger?: Logger;
    now?: () => number;
  },
): Promise<ReapAdminJobsAndUploadsResult> {
  const logger = options.logger ?? defaultLogger;
  const nowMs = (options.now ?? (() => Date.now()))();
  const staleJobTimeoutMs =
    options.staleJobTimeoutMs ?? DEFAULT_STALE_ADMIN_JOB_TIMEOUT_MS;
  const orphanFileMaxAgeMs =
    options.orphanFileMaxAgeMs ?? DEFAULT_ORPHAN_UPLOAD_MAX_AGE_MS;

  const staleCutoff = new Date(nowMs - staleJobTimeoutMs);
  const nowDate = new Date(nowMs);

  const staleRows = await db
    .update(adminJobs)
    .set({
      status: "failed",
      errorText: "Job timed out or worker restarted mid-execution.",
      finishedAt: nowDate,
    })
    .where(
      and(
        eq(adminJobs.status, "running"),
        sql`COALESCE(${adminJobs.workerHeartbeatAt}, ${adminJobs.startedAt}, ${adminJobs.createdAt}) < ${staleCutoff}`,
      ),
    )
    .returning({
      id: adminJobs.id,
      paramsJson: adminJobs.paramsJson,
    });

  for (const stale of staleRows) {
    const paths = collectStagedUploadPaths(options.uploadDir, stale.paramsJson);
    await unlinkStagedFiles(paths);
    logger.warn("admin_stale_job_failed", {
      jobId: stale.id,
      cleanedFiles: paths.length,
    });
  }

  const activeJobs = await db
    .select({ paramsJson: adminJobs.paramsJson })
    .from(adminJobs)
    .where(inArray(adminJobs.status, ["pending", "running"]));

  const activeStagedNames = new Set<string>();
  for (const activeJob of activeJobs) {
    const params = activeJob.paramsJson;
    if (!params || typeof params !== "object") continue;
    for (const [key, value] of Object.entries(params)) {
      if (key.endsWith("StagedFile") && typeof value === "string" && value.trim()) {
        activeStagedNames.add(basename(value));
      }
    }
  }

  let orphanFilesDeleted = 0;
  const baseDir = resolve(options.uploadDir);
  let entries: string[];
  try {
    entries = await readdir(baseDir);
  } catch {
    return {
      staleJobsFailed: staleRows.length,
      orphanFilesDeleted: 0,
    };
  }

  const orphanCutoffMs = nowMs - orphanFileMaxAgeMs;
  for (const entryName of entries) {
    if (activeStagedNames.has(entryName)) {
      continue;
    }
    const fullPath = resolve(baseDir, entryName);
    if (!fullPath.startsWith(baseDir)) {
      continue;
    }
    try {
      const info = await stat(fullPath);
      if (info.isFile() && info.mtimeMs < orphanCutoffMs) {
        await unlink(fullPath);
        orphanFilesDeleted += 1;
        logger.warn("admin_orphan_upload_reaped", {
          filename: entryName,
          ageMs: Math.round(nowMs - info.mtimeMs),
        });
      }
    } catch {
      // Ignore files deleted concurrently
    }
  }

  return {
    staleJobsFailed: staleRows.length,
    orphanFilesDeleted,
  };
}

export async function claimNextAdminJob(
  db: Database,
): Promise<AdminJob | null> {
  const rows = await db.execute(sql`
    WITH next_job AS (
      SELECT id
      FROM admin_jobs
      WHERE status = 'pending'
      ORDER BY created_at ASC, id ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    UPDATE admin_jobs
    SET status = 'running',
        started_at = NOW(),
        worker_heartbeat_at = NOW()
    FROM next_job
    WHERE admin_jobs.id = next_job.id
    RETURNING
      admin_jobs.id,
      admin_jobs.type,
      admin_jobs.status,
      admin_jobs.requested_by_steam_id AS "requestedBySteamId",
      admin_jobs.target_server_id AS "targetServerId",
      admin_jobs.params_json AS "paramsJson",
      admin_jobs.result_json AS "resultJson",
      admin_jobs.error_text AS "errorText",
      admin_jobs.created_at AS "createdAt",
      admin_jobs.started_at AS "startedAt",
      admin_jobs.worker_heartbeat_at AS "workerHeartbeatAt",
      admin_jobs.finished_at AS "finishedAt"
  `);

  const row = rows.rows[0] as AdminJob | undefined;
  return row ?? null;
}

export async function verifyJobRequesterPermission(
  db: Database,
  job: Pick<AdminJob, "id" | "type" | "requestedBySteamId" | "paramsJson">,
  ownerSteamIds: ReadonlySet<string>,
): Promise<
  | { allowed: true; role: AdminRole }
  | { allowed: false; role: AdminRole | "denied"; reason: string }
> {
  const requiredPerm = getRequiredPermissionForJob(
    job.type,
    job.paramsJson ?? {},
  );
  if (!requiredPerm) {
    return {
      allowed: false,
      role: "denied",
      reason: `Unsupported or disallowed admin job type "${job.type}".`,
    };
  }

  const userRows = await db
    .select({
      role: adminUsers.role,
      isActive: adminUsers.isActive,
    })
    .from(adminUsers)
    .where(eq(adminUsers.steamId, job.requestedBySteamId))
    .limit(1);

  const role = resolveEffectiveRole(
    job.requestedBySteamId,
    userRows[0] ?? null,
    ownerSteamIds,
  );

  if (!role || !hasPermission(role, requiredPerm)) {
    return {
      allowed: false,
      role: role ?? "denied",
      reason: `Requester ${job.requestedBySteamId} lacks permission "${requiredPerm}" for job "${job.type}".`,
    };
  }

  return { allowed: true, role };
}

export interface ProcessAdminJobDeps {
  env: WorkerEnv;
  r2Uploader: R2FullUploader;
  sftpAuth: SftpAuthConfig;
  logger?: Logger;
  recalculateRatingsFn?: typeof recalculateRatings;
  recalculateXpFn?: typeof recalculateXp;
  mergePlayerAccountsFn?: typeof mergePlayerAccounts;
  ingestMatchFn?: typeof ingestMatch;
  testServerConnectionFn?: typeof testServerConnection;
  deployServerAssetsFn?: typeof deployServerAssets;
  executeServerRconFn?: typeof executeServerRcon;
  executeSshForcedRestartFn?: typeof executeSshForcedRestart;
  syncMapsWithR2Fn?: typeof syncMapsWithR2;
  testServerConnectionOptions?: TestServerConnectionOptions;
  deployServerAssetsOverrides?: Partial<DeployServerAssetsDeps>;
}

/**
 * Executes a previously claimed `admin_jobs` row after independently re-verifying
 * that `requested_by_steam_id` still holds the required RBAC permission.
 */
export async function executeClaimedAdminJob(
  db: Database,
  job: AdminJob,
  deps: ProcessAdminJobDeps,
): Promise<void> {
  const logger = deps.logger ?? defaultLogger;
  // Collect all staged files upfront so permission denial or early errors always unlink them
  const stagedFilesToClean = collectStagedUploadPaths(
    deps.env.adminUploadDir,
    job.paramsJson,
  );
  const heartbeatTimer = setInterval(() => {
    db.update(adminJobs)
      .set({ workerHeartbeatAt: new Date() })
      .where(and(eq(adminJobs.id, job.id), eq(adminJobs.status, "running")))
      .catch(() => {});
  }, 60_000);
  heartbeatTimer.unref?.();

  try {
    const authCheck = await verifyJobRequesterPermission(
      db,
      job,
      deps.env.adminOwnerSteamIds,
    );

    if (!authCheck.allowed) {
      await db
        .update(adminJobs)
        .set({
          status: "failed",
          errorText: authCheck.reason,
          finishedAt: new Date(),
        })
        .where(eq(adminJobs.id, job.id));

      await db.insert(adminAuditLogs).values({
        actorSteamId: job.requestedBySteamId,
        actorRole: authCheck.role,
        action: "job.denied",
        targetType: "job",
        targetId: String(job.id),
        payloadJson: {
          jobType: job.type,
          reason: authCheck.reason,
        },
      });

      logger.warn("admin_job_permission_denied", {
        jobId: job.id,
        jobType: job.type,
        requestedBySteamId: job.requestedBySteamId,
        reason: authCheck.reason,
      });
      return;
    }

    const params = (job.paramsJson ?? {}) as Record<string, unknown>;
    let result: Record<string, unknown> = {};

    switch (job.type) {
      case "asset.upload_map": {
        const slug = normalizeMapSlug(
          typeof params.slug === "string" ? params.slug : "",
        );
        if (!slug) {
          throw new Error("Missing target map slug for asset.upload_map.");
        }

        const existingMapRows = await db
          .select()
          .from(maps)
          .where(eq(maps.slug, slug))
          .limit(1);
        if (!existingMapRows[0]) {
          throw new Error(`Map "${slug}" does not exist.`);
        }

        const updates: Partial<typeof maps.$inferInsert> = {
          updatedAt: new Date(),
        };

        if (typeof params.thumbnailStagedFile === "string") {
          const ext = params.thumbnailExt;
          const contentType = params.thumbnailContentType;
          if (
            (ext !== "webp" && ext !== "jpg" && ext !== "png") ||
            typeof contentType !== "string"
          ) {
            throw new Error("Invalid thumbnail metadata in asset.upload_map.");
          }
          const thumbPath = resolveStagedUploadPath(
            deps.env.adminUploadDir,
            params.thumbnailStagedFile,
          );
          stagedFilesToClean.push(thumbPath);
          const body = await readFile(thumbPath);
          const r2Key = await deps.r2Uploader.uploadMapThumbnail({
            slug,
            ext,
            contentType,
            body,
          });
          if (!r2Key) {
            throw new Error(
              "R2 storage is not configured; cannot upload map thumbnail.",
            );
          }
          updates.thumbnailR2Key = r2Key;
          result.thumbnailR2Key = r2Key;
        }

        if (typeof params.pk3StagedFile === "string") {
          const pk3Filename =
            typeof params.pk3Filename === "string" ? params.pk3Filename.trim() : "";
          if (!/^[A-Za-z0-9._-]+\.pk3$/i.test(pk3Filename)) {
            throw new Error("Invalid pk3Filename in asset.upload_map.");
          }
          const pk3Path = resolveStagedUploadPath(
            deps.env.adminUploadDir,
            params.pk3StagedFile,
          );
          stagedFilesToClean.push(pk3Path);
          const body = await readFile(pk3Path);
          const sha256 = createHash("sha256").update(body).digest("hex");
          const r2Key = await deps.r2Uploader.uploadMapPk3({
            filename: pk3Filename,
            body,
          });
          if (!r2Key) {
            throw new Error(
              "R2 storage is not configured; cannot upload .pk3 archive.",
            );
          }
          updates.pk3Filename = pk3Filename;
          updates.pk3R2Key = r2Key;
          updates.pk3SizeBytes = body.byteLength;
          updates.pk3Sha256 = sha256;
          result.pk3R2Key = r2Key;
          result.pk3SizeBytes = body.byteLength;
          result.pk3Sha256 = sha256;
        }

        await db.update(maps).set(updates).where(eq(maps.slug, slug));
        invalidateRatingsSnapshotCache();
        result.slug = slug;

        if (
          params.pushToServers === true &&
          typeof params.pk3StagedFile === "string" &&
          hasPermission(authCheck.role, "servers:deploy")
        ) {
          const targetServers = await db
            .select({ id: servers.id, slug: servers.slug })
            .from(servers)
            .where(
              and(
                eq(servers.isActive, true),
                isNull(servers.archivedAt),
                eq(servers.sftpEnabled, true),
                isNotNull(servers.sftpHostKeyFingerprint),
              ),
            );

          if (targetServers.length > 0) {
            const insertedDeployJobs = await db
              .insert(adminJobs)
              .values(
                targetServers.map((srv) => ({
                  type: "server.deploy",
                  status: "pending",
                  requestedBySteamId: job.requestedBySteamId,
                  targetServerId: srv.id,
                  paramsJson: {
                    mapSlugs: [slug],
                    runFsRestart: true,
                  },
                })),
              )
              .returning({ id: adminJobs.id });

            result.queuedDeployJobIds = insertedDeployJobs.map((j) => j.id);
            result.queuedDeployServers = targetServers.map((s) => s.slug);
          } else {
            result.queuedDeployJobIds = [];
            result.queuedDeployServers = [];
          }
        }
        break;
      }

      case "asset.upload_hud": {
        const hudFilename =
          typeof params.hudFilename === "string" ? params.hudFilename.trim() : "";
        if (!isSafeHudAssetFilename(hudFilename)) {
          throw new Error("Invalid hudFilename in asset.upload_hud.");
        }
        if (typeof params.hudStagedFile !== "string") {
          throw new Error("Missing hudStagedFile for asset.upload_hud.");
        }
        const hudPath = resolveStagedUploadPath(
          deps.env.adminUploadDir,
          params.hudStagedFile,
        );
        stagedFilesToClean.push(hudPath);
        const body = await readFile(hudPath);
        const sha256 = createHash("sha256").update(body).digest("hex");
        const contentType = hudFilename.toLowerCase().endsWith(".pk3")
          ? "application/zip"
          : "text/plain; charset=utf-8";
        const existingHud = await db
          .select({ id: clipHudAssets.id })
          .from(clipHudAssets)
          .where(eq(clipHudAssets.filename, hudFilename))
          .limit(1);
        const isNewHud = existingHud.length === 0;
        const r2Key = await deps.r2Uploader.uploadAsset(
          `assets/huds/${hudFilename}`,
          body,
          contentType,
        );
        const now = new Date();
        try {
          await db
            .insert(clipHudAssets)
            .values({
              filename: hudFilename,
              r2Key,
              sizeBytes: body.byteLength,
              sha256,
              isActive: true,
              uploadedBySteamId: job.requestedBySteamId,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: clipHudAssets.filename,
              set: {
                r2Key,
                sizeBytes: body.byteLength,
                sha256,
                isActive: true,
                uploadedBySteamId: job.requestedBySteamId,
                updatedAt: now,
              },
            });
        } catch (dbErr: unknown) {
          if (isNewHud) {
            await deps.r2Uploader.deleteObject(r2Key).catch(() => {});
          }
          throw dbErr;
        }
        result = {
          filename: hudFilename,
          r2Key,
          sizeBytes: body.byteLength,
          sha256,
        };
        break;
      }

      case "asset.sync_maps_r2": {
        const syncFn = deps.syncMapsWithR2Fn ?? syncMapsWithR2;
        const syncRes = await syncFn(db, {
          r2Uploader: deps.r2Uploader,
          localThumbnailsDir: deps.env.localMapThumbnailsDir,
          logger,
        });
        invalidateRatingsSnapshotCache();
        result = syncRes as unknown as Record<string, unknown>;
        break;
      }

      case "rating.recalculate": {
        const gametype =
          typeof params.gametype === "string" && params.gametype.trim()
            ? params.gametype.trim().toLowerCase()
            : "duel";
        const seasonId =
          typeof params.seasonId === "string" && params.seasonId.trim()
            ? params.seasonId.trim()
            : "all-time";
        const recalcFn = deps.recalculateRatingsFn ?? recalculateRatings;
        const summary = await recalcFn(db, { gametype, seasonId });
        invalidateRatingsSnapshotCache();
        result = {
          gametype: summary.gametype,
          seasonId: summary.seasonId,
          matchesReplayed: summary.matchesReplayed,
          overallPlayersRated: summary.overallPlayersRated,
          mapRatingsCount: summary.mapRatingsCount,
          ratingHistoryRows: summary.ratingHistoryRows,
        };
        break;
      }

      case "xp.recalculate": {
        const gametype =
          typeof params.gametype === "string" && params.gametype.trim()
            ? params.gametype.trim().toLowerCase()
            : "duel";
        const seasonId =
          typeof params.seasonId === "string" && params.seasonId.trim()
            ? params.seasonId.trim()
            : "all-time";
        const recalcXpFn = deps.recalculateXpFn ?? recalculateXp;
        const summary = await recalcXpFn(db, { gametype, seasonId });
        invalidateRatingsSnapshotCache();
        result = {
          matchesReplayed: summary.matchesReplayed,
          cupsReplayed: summary.cupsReplayed,
          xpEventsCreated: summary.xpEventsCreated,
          playersWithXp: summary.playersWithXp,
        };
        break;
      }

      case "player.merge": {
        const parsedMerge = playerAccountMergeSchema.parse({
          primarySteamId: params.primarySteamId,
          altSteamId: params.altSteamId,
          reason: typeof params.reason === "string" ? params.reason : null,
          banAlt: params.banAlt === true,
        });
        const mergeFn = deps.mergePlayerAccountsFn ?? mergePlayerAccounts;
        const mergeSummary = await mergeFn(db, {
          primarySteamId: parsedMerge.primarySteamId,
          altSteamId: parsedMerge.altSteamId,
          reason: parsedMerge.reason,
          requestedBySteamId: job.requestedBySteamId,
          logger,
        });
        invalidateRatingsSnapshotCache();
        result = mergeSummary as unknown as Record<string, unknown>;
        break;
      }

      case "match.ingest_manual": {
        let rawPayload: unknown = params.matchLog;
        if (typeof params.jsonStagedFile === "string") {
          const jsonPath = resolveStagedUploadPath(
            deps.env.adminUploadDir,
            params.jsonStagedFile,
          );
          stagedFilesToClean.push(jsonPath);
          const jsonText = await readFile(jsonPath, "utf8");
          rawPayload = JSON.parse(jsonText);
        }

        const validated = matchLogSchema.parse(rawPayload);

        let demoFilename: string | null = validated.demoFilename;
        let demoSizeBytes: number | null = null;
        let demoR2Key: string | null = null;

        // Resolve server first so duplicate check is strictly scoped to (server_id, match_uuid)
        const targetServerRows = await db
          .select({ id: servers.id })
          .from(servers)
          .where(eq(servers.slug, validated.serverSlug))
          .limit(1);
        const targetServer = targetServerRows[0] ?? null;

        // Check whether this (server_id, match_uuid) already exists before uploading any demo to R2
        const existingMatchRows = targetServer
          ? await db
              .select({
                id: matches.id,
                demoFilename: matches.demoFilename,
                demoR2Key: matches.demoR2Key,
              })
              .from(matches)
              .where(
                and(
                  eq(matches.serverId, targetServer.id),
                  eq(matches.matchUuid, validated.matchUuid),
                ),
              )
              .limit(1)
          : [];
        const existingMatch = existingMatchRows[0] ?? null;

        if (existingMatch) {
          if (existingMatch.demoR2Key) {
            result = {
              status: "skipped_duplicate",
              matchId: existingMatch.id,
              matchUuid: validated.matchUuid,
              demoR2Key: existingMatch.demoR2Key,
              replayed: false,
            };
            break;
          }

          let attachedKey: string | null = null;
          if (typeof params.demoStagedFile === "string") {
            const requestedDemoName =
              typeof params.demoOriginalFilename === "string"
                ? params.demoOriginalFilename.trim()
                : `${validated.matchUuid}.wfdz22`;
            if (!/^[A-Za-z0-9._-]+\.wfdz22$/i.test(requestedDemoName)) {
              throw new Error("Invalid .wfdz22 demo filename.");
            }
            const demoPath = resolveStagedUploadPath(
              deps.env.adminUploadDir,
              params.demoStagedFile,
            );
            const demoBuf = await readFile(demoPath);
            if (demoBuf.byteLength > MAX_DEMO_BYTES) {
              throw new Error(
                `Demo file exceeds maximum allowed size (${MAX_DEMO_BYTES} bytes).`,
              );
            }
            if (!(await isDemoBufferCompleteAsync(demoBuf))) {
              throw new Error(
                "Uploaded .wfdz22 demo is empty or has a corrupted/truncated gzip stream.",
              );
            }
            const useNeutralKey = await shouldUseNeutralDemoKey(db, {
              participants: validated.teams.flatMap((t) =>
                t.players.map((p) => ({
                  steamId: p.steamId,
                  rawName: p.rawName,
                })),
              ),
              demoFilename: requestedDemoName,
            });
            const uploadedKey = await deps.r2Uploader.uploadDemo({
              gametype: validated.gametype,
              startedAt: validated.startedAt,
              demoFilename: requestedDemoName,
              serverSlug: validated.serverSlug,
              ...(useNeutralKey ? { matchUuid: validated.matchUuid } : {}),
              body: demoBuf,
            });
            if (uploadedKey) {
              const updatedRows = await db
                .update(matches)
                .set({
                  demoFilename: requestedDemoName,
                  demoSizeBytes: demoBuf.byteLength,
                  demoR2Key: uploadedKey,
                })
                .where(
                  and(eq(matches.id, existingMatch.id), isNull(matches.demoR2Key)),
                )
                .returning({ id: matches.id });
              if (updatedRows.length > 0) {
                attachedKey = uploadedKey;
              } else {
                await deps.r2Uploader.deleteObject(uploadedKey).catch(() => {});
              }
            }
          }

          result = {
            status: "skipped_duplicate",
            matchId: existingMatch.id,
            matchUuid: validated.matchUuid,
            demoR2Key: attachedKey,
            replayed: false,
          };
          break;
        }

        if (typeof params.demoStagedFile === "string") {
          const requestedDemoName =
            typeof params.demoOriginalFilename === "string"
              ? params.demoOriginalFilename.trim()
              : `${validated.matchUuid}.wfdz22`;
          if (!/^[A-Za-z0-9._-]+\.wfdz22$/i.test(requestedDemoName)) {
            throw new Error("Invalid .wfdz22 demo filename.");
          }
          const demoPath = resolveStagedUploadPath(
            deps.env.adminUploadDir,
            params.demoStagedFile,
          );
          const demoBuf = await readFile(demoPath);
          if (demoBuf.byteLength > MAX_DEMO_BYTES) {
            throw new Error(
              `Demo file exceeds maximum allowed size (${MAX_DEMO_BYTES} bytes).`,
            );
          }
          if (!(await isDemoBufferCompleteAsync(demoBuf))) {
            throw new Error(
              "Uploaded .wfdz22 demo is empty or has a corrupted/truncated gzip stream.",
            );
          }
          const useNeutralKey = await shouldUseNeutralDemoKey(db, {
            participants: validated.teams.flatMap((t) =>
              t.players.map((p) => ({
                steamId: p.steamId,
                rawName: p.rawName,
              })),
            ),
            demoFilename: requestedDemoName,
          });
          demoFilename = requestedDemoName;
          demoSizeBytes = demoBuf.byteLength;
          demoR2Key = await deps.r2Uploader.uploadDemo({
            gametype: validated.gametype,
            startedAt: validated.startedAt,
            demoFilename: requestedDemoName,
            serverSlug: validated.serverSlug,
            ...(useNeutralKey ? { matchUuid: validated.matchUuid } : {}),
            body: demoBuf,
          });
        }

        const ingestFn = deps.ingestMatchFn ?? ingestMatch;
        let ingestRes;
        try {
          ingestRes = await ingestFn(db, validated, {
            demoFilename,
            demoSizeBytes,
            demoR2Key,
          });
        } catch (ingestErr: unknown) {
          if (demoR2Key) {
            await deps.r2Uploader.deleteObject(demoR2Key).catch(() => {});
          }
          throw ingestErr;
        }

        if (
          (ingestRes.status === "skipped_bot" ||
            ingestRes.status === "skipped_non_standard_timelimit") &&
          demoR2Key
        ) {
          await deps.r2Uploader.deleteObject(demoR2Key).catch(() => {});
          demoR2Key = null;
        }

        if (ingestRes.status === "skipped_duplicate" && demoR2Key) {
          const updatedRows = await db
            .update(matches)
            .set({
              demoFilename,
              demoSizeBytes,
              demoR2Key,
            })
            .where(
              and(eq(matches.id, ingestRes.matchId), isNull(matches.demoR2Key)),
            )
            .returning({ id: matches.id });
          if (updatedRows.length === 0) {
            await deps.r2Uploader.deleteObject(demoR2Key).catch(() => {});
            demoR2Key = null;
          }
        }

        let replayed =
          ingestRes.status === "ingested" &&
          Boolean(ingestRes.outOfOrderReplayed);
        if (ingestRes.status === "ingested" && ingestRes.isRanked && !replayed) {
          // If this match ended at or before another ranked match and wasn't already replayed inline, replay deterministically
          const newerRows = await db
            .select({ id: matches.id })
            .from(matches)
            .where(
              and(
                eq(matches.gametype, validated.gametype),
                eq(matches.isRanked, true),
                eq(matches.isHidden, false),
                ne(matches.id, ingestRes.matchId),
                gte(matches.endedAt, new Date(validated.endedAt)),
              ),
            )
            .limit(1);

          if (newerRows.length > 0) {
            const recalcFn = deps.recalculateRatingsFn ?? recalculateRatings;
            await recalcFn(db, { gametype: validated.gametype });
            replayed = true;
          }
        }

        if (ingestRes.status === "ingested") {
          invalidateRatingsSnapshotCache(ingestRes.region);
        }

        result = {
          status: ingestRes.status,
          matchId: ingestRes.matchId,
          matchUuid: ingestRes.matchUuid,
          demoR2Key,
          replayed,
        };
        break;
      }

      case "server.test": {
        if (!job.targetServerId) {
          throw new Error("targetServerId is required for server.test.");
        }
        const serverRows = await db
          .select()
          .from(servers)
          .where(eq(servers.id, job.targetServerId))
          .limit(1);
        const server = serverRows[0];
        if (!server) {
          throw new Error(`Server id=${job.targetServerId} not found.`);
        }
        if (server.archivedAt) {
          throw new Error(`Server "${server.slug}" is archived.`);
        }
        const testFn = deps.testServerConnectionFn ?? testServerConnection;
        const testRes = await testFn(
          server,
          deps.sftpAuth,
          deps.testServerConnectionOptions,
        );
        result = testRes as unknown as Record<string, unknown>;
        break;
      }

      case "server.deploy": {
        if (!job.targetServerId) {
          throw new Error("targetServerId is required for server.deploy.");
        }
        const serverRows = await db
          .select()
          .from(servers)
          .where(eq(servers.id, job.targetServerId))
          .limit(1);
        const server = serverRows[0];
        if (!server) {
          throw new Error(`Server id=${job.targetServerId} not found.`);
        }
        if (server.archivedAt) {
          throw new Error(`Server "${server.slug}" is archived.`);
        }

        const deployFn = deps.deployServerAssetsFn ?? deployServerAssets;
        const deployRes = await deployFn(
          db,
          server,
          {
            gametypeVariant:
              typeof params.gametypeVariant === "string"
                ? params.gametypeVariant
                : null,
            configFiles: Array.isArray(params.configFiles)
              ? params.configFiles.filter(
                  (v): v is string => typeof v === "string",
                )
              : [],
            mapSlugs: Array.isArray(params.mapSlugs)
              ? params.mapSlugs.filter((v): v is string => typeof v === "string")
              : [],
            runFsRestart: params.runFsRestart === true,
          },
          {
            sftpAuth: deps.sftpAuth,
            r2Uploader: deps.r2Uploader,
            gametypeDistDir: deps.env.gametypeDistDir,
            serverConfigsDir: deps.env.serverConfigsDir,
            rconEncKey: deps.env.adminRconEncKey,
            allowPublicRcon: deps.env.allowPublicRcon,
            logger,
            ...deps.deployServerAssetsOverrides,
          },
        );
        result = deployRes as unknown as Record<string, unknown>;
        break;
      }

      case "server.rcon": {
        if (!job.targetServerId) {
          throw new Error("targetServerId is required for server.rcon.");
        }
        const serverRows = await db
          .select()
          .from(servers)
          .where(eq(servers.id, job.targetServerId))
          .limit(1);
        const server = serverRows[0];
        if (!server) {
          throw new Error(`Server id=${job.targetServerId} not found.`);
        }
        if (server.archivedAt) {
          throw new Error(`Server "${server.slug}" is archived.`);
        }

        if (params.command === "ssh_restart") {
          const sshFn =
            deps.executeSshForcedRestartFn ?? executeSshForcedRestart;
          const sshRes = await sshFn(server, {
            restartSshKeyPath: deps.env.adminRestartSshKeyPath,
            restartSshUsername: deps.env.adminRestartSshUsername,
            restartSshCommand: deps.env.adminRestartSshCommand,
            sftpUsernameFallback: deps.env.sftpUsername,
          });
          if (!sshRes.ok) {
            throw new Error(sshRes.error ?? "SSH forced restart failed.");
          }
          result = { ok: true, mode: "ssh_restart", output: sshRes.output };
          break;
        }

        const activeMapRows = await db
          .select({ slug: maps.slug })
          .from(maps)
          .where(eq(maps.isActive, true));
        const registeredMapSlugs = new Set(
          activeMapRows.map((m) => normalizeMapSlug(m.slug)).filter(Boolean),
        );

        const rconFn = deps.executeServerRconFn ?? executeServerRcon;
        const rconRes = await rconFn(server, params as never, {
          rconEncKey: deps.env.adminRconEncKey,
          allowPublicRcon: deps.env.allowPublicRcon,
          registeredMapSlugs,
        });
        if (!rconRes.ok) {
          throw new Error(rconRes.error);
        }
        result = {
          ok: true,
          targetHost: rconRes.targetHost,
          udpPort: rconRes.udpPort,
          wireCommand: rconRes.wireCommand,
          response: rconRes.response,
          latencyMs: rconRes.latencyMs,
        };
        break;
      }

      case "server.rcon_secret": {
        if (!job.targetServerId) {
          throw new Error("targetServerId is required for server.rcon_secret.");
        }
        const serverRows = await db
          .select()
          .from(servers)
          .where(eq(servers.id, job.targetServerId))
          .limit(1);
        const server = serverRows[0];
        if (!server) {
          throw new Error(`Server id=${job.targetServerId} not found.`);
        }
        if (server.archivedAt) {
          throw new Error(`Server "${server.slug}" is archived.`);
        }

        if (params.clear === true) {
          await db
            .update(servers)
            .set({ rconPasswordEnc: null, updatedAt: new Date() })
            .where(eq(servers.id, server.id));
          result = { serverSlug: server.slug, configured: false };
          break;
        }

        if (typeof params.secretStagedFile !== "string") {
          throw new Error("Missing secretStagedFile for server.rcon_secret.");
        }
        const secretPath = resolveStagedUploadPath(
          deps.env.adminUploadDir,
          params.secretStagedFile,
        );
        stagedFilesToClean.push(secretPath);
        const plaintext = (await readFile(secretPath, "utf8")).trim();
        if (!plaintext) {
          throw new Error("Staged RCON secret is empty.");
        }
        const key = parseRconEncKey(deps.env.adminRconEncKey);
        const encrypted = encryptRconPassword(plaintext, key);
        await db
          .update(servers)
          .set({ rconPasswordEnc: encrypted, updatedAt: new Date() })
          .where(eq(servers.id, server.id));
        result = { serverSlug: server.slug, configured: true };
        break;
      }

      default:
        throw new Error(`Unsupported job type "${job.type}".`);
    }

    await db
      .update(adminJobs)
      .set({
        status: "succeeded",
        resultJson: result,
        errorText: null,
        finishedAt: new Date(),
      })
      .where(and(eq(adminJobs.id, job.id), eq(adminJobs.status, "running")));

    logger.info("admin_job_succeeded", {
      jobId: job.id,
      jobType: job.type,
      requestedBySteamId: job.requestedBySteamId,
    });
  } catch (err: unknown) {
    const serialized = serializeError(err);
    await db
      .update(adminJobs)
      .set({
        status: "failed",
        errorText: serialized.message,
        finishedAt: new Date(),
      })
      .where(and(eq(adminJobs.id, job.id), eq(adminJobs.status, "running")));

    logger.error("admin_job_failed", {
      jobId: job.id,
      jobType: job.type,
      requestedBySteamId: job.requestedBySteamId,
      error: serialized,
    });
  } finally {
    clearInterval(heartbeatTimer);
    await unlinkStagedFiles(stagedFilesToClean);
  }
}

export async function processPendingAdminJobs(
  db: Database,
  deps: ProcessAdminJobDeps,
  maxPerTick = 5,
): Promise<number> {
  let processed = 0;
  for (let i = 0; i < maxPerTick; i++) {
    const job = await claimNextAdminJob(db);
    if (!job) {
      break;
    }
    await executeClaimedAdminJob(db, job, deps);
    processed += 1;
  }
  return processed;
}
