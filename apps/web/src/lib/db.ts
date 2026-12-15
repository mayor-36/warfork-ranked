import { sql } from "drizzle-orm";
import { createDb, type Database, type DbConnection } from "@warfork-ranked/db";
import { ensureWebEnvLoaded, getWebEnv } from "./env.js";

const GLOBAL_PUBLIC_DB_KEY = "__warfork_ranked_web_db_connection__" as const;
const GLOBAL_ADMIN_DB_KEY = "__warfork_ranked_web_admin_db_connection__" as const;

interface GlobalWithDb {
  [GLOBAL_PUBLIC_DB_KEY]?: DbConnection;
  [GLOBAL_ADMIN_DB_KEY]?: DbConnection;
}

const globalForDb = globalThis as unknown as GlobalWithDb;

/**
 * Public read-only PostgreSQL pool (`warfork_web`).
 * Used exclusively by public SSR pages and `/api/v1/*`.
 */
export function getDbConnection(): DbConnection {
  if (!globalForDb[GLOBAL_PUBLIC_DB_KEY]) {
    if (!process.env.DATABASE_URL) {
      ensureWebEnvLoaded();
    }
    globalForDb[GLOBAL_PUBLIC_DB_KEY] = createDb(process.env.DATABASE_URL);
  }
  return globalForDb[GLOBAL_PUBLIC_DB_KEY];
}

export function getDb(): Database {
  return getDbConnection().db;
}

export const getPublicDb = getDb;

/**
 * Scoped write PostgreSQL pool (`warfork_admin`).
 * Used exclusively by authenticated `/admin/*` and `/auth/*` handlers.
 * Fails closed in production if `ADMIN_DATABASE_URL` is unset.
 */
export function getAdminDbConnection(): DbConnection {
  if (!globalForDb[GLOBAL_ADMIN_DB_KEY]) {
    const env = getWebEnv();
    const adminUrl = process.env.ADMIN_DATABASE_URL?.trim();
    if (!adminUrl) {
      if (env.isProduction) {
        throw new Error(
          "ADMIN_DATABASE_URL must be configured in production for /admin and /auth routes.",
        );
      }
      // Local dev fallback when single DATABASE_URL owner is used
      globalForDb[GLOBAL_ADMIN_DB_KEY] = createDb(process.env.DATABASE_URL);
    } else {
      globalForDb[GLOBAL_ADMIN_DB_KEY] = createDb(adminUrl);
    }
  }
  return globalForDb[GLOBAL_ADMIN_DB_KEY];
}

export function getAdminDb(): Database {
  return getAdminDbConnection().db;
}

export async function checkDatabaseHealth(): Promise<boolean> {
  try {
    const db = getDb();
    await db.execute(sql`SELECT 1`);
    return true;
  } catch {
    return false;
  }
}
