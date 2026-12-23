import { eq, isNotNull } from "drizzle-orm";
import { createDb, matches, type Database } from "@warfork-ranked/db";
import { isMainModule, loadWorkspaceEnv, parseWorkerEnv } from "../env.js";
import { createJsonLogger, defaultLogger, serializeError, type Logger } from "../logger.js";
import {
  buildNeutralDemoR2Key,
  createR2Uploader,
  type R2FullUploader,
} from "../storage/r2.js";

export interface MigrateDemoKeysOptions {
  dryRun?: boolean;
  logger?: Logger;
}

export interface MigrateDemoKeysResult {
  scanned: number;
  alreadyNeutral: number;
  migrated: number;
  errors: number;
}

/**
 * Idempotently migrates legacy player-named R2 demo keys to neutral
 * `demos/<gametype>/<YYYY>/<MM>/<matchUuid>.wfdz22` keys, updating
 * `matches.demo_r2_key` before deleting the legacy R2 object.
 */
export async function migrateLegacyDemoKeysToNeutral(
  db: Database,
  r2Uploader: R2FullUploader,
  options: MigrateDemoKeysOptions = {},
): Promise<MigrateDemoKeysResult> {
  const logger = options.logger ?? defaultLogger;
  const dryRun = options.dryRun ?? false;

  if (!r2Uploader.enabled) {
    throw new Error("Cloudflare R2 is not configured; cannot migrate demo keys.");
  }

  const rows = await db
    .select({
      id: matches.id,
      matchUuid: matches.matchUuid,
      gametype: matches.gametype,
      startedAt: matches.startedAt,
      demoFilename: matches.demoFilename,
      demoR2Key: matches.demoR2Key,
    })
    .from(matches)
    .where(isNotNull(matches.demoR2Key));

  let alreadyNeutral = 0;
  let migrated = 0;
  let errors = 0;

  for (const row of rows) {
    if (!row.demoR2Key) continue;
    const targetKey = buildNeutralDemoR2Key(
      row.gametype,
      row.startedAt,
      row.matchUuid,
    );

    if (row.demoR2Key === targetKey) {
      alreadyNeutral += 1;
      continue;
    }

    if (dryRun) {
      logger.info("demo_key_migration_dry_run", {
        matchId: row.id,
        fromKey: row.demoR2Key,
        toKey: targetKey,
      });
      migrated += 1;
      continue;
    }

    try {
      const body = await r2Uploader.downloadObject(row.demoR2Key);
      const uploadedKey = await r2Uploader.uploadDemo({
        gametype: row.gametype,
        startedAt: row.startedAt,
        demoFilename: row.demoFilename ?? `${row.matchUuid}.wfdz22`,
        matchUuid: row.matchUuid,
        body,
      });
      if (!uploadedKey) {
        throw new Error("R2 uploadDemo returned null.");
      }

      await db
        .update(matches)
        .set({ demoR2Key: uploadedKey })
        .where(eq(matches.id, row.id));

      await r2Uploader.deleteObject(row.demoR2Key).catch((delErr: unknown) => {
        logger.warn("demo_key_migration_old_delete_failed", {
          matchId: row.id,
          oldKey: row.demoR2Key,
          error: serializeError(delErr),
        });
      });

      migrated += 1;
      logger.info("demo_key_migrated", {
        matchId: row.id,
        fromKey: row.demoR2Key,
        toKey: uploadedKey,
      });
    } catch (err: unknown) {
      errors += 1;
      logger.error("demo_key_migration_failed", {
        matchId: row.id,
        fromKey: row.demoR2Key,
        toKey: targetKey,
        error: serializeError(err),
      });
    }
  }

  return {
    scanned: rows.length,
    alreadyNeutral,
    migrated,
    errors,
  };
}

async function main(): Promise<void> {
  loadWorkspaceEnv();
  const dryRun = process.argv.includes("--dry-run");
  const env = parseWorkerEnv();
  const logger = createJsonLogger({ service: "warfork-ranked-migrate-demos" });
  const { db, close } = createDb(env.databaseUrl);
  const r2Uploader = createR2Uploader(env, { logger });

  try {
    const result = await migrateLegacyDemoKeysToNeutral(db, r2Uploader, {
      dryRun,
      logger,
    });
    console.log(
      `Demo key migration (${dryRun ? "dry-run" : "live"}): scanned=${result.scanned}, alreadyNeutral=${result.alreadyNeutral}, migrated=${result.migrated}, errors=${result.errors}`,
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
    console.error("Failed to migrate legacy demo keys:", err);
    process.exit(1);
  });
}
