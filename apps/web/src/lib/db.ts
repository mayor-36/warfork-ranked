import { sql } from "drizzle-orm";
import { createDb, type Database, type DbConnection } from "@warfork-ranked/db";
import { ensureWebEnvLoaded } from "./env.js";

const GLOBAL_DB_KEY = "__warfork_ranked_web_db_connection__" as const;

interface GlobalWithDb {
  [GLOBAL_DB_KEY]?: DbConnection;
}

const globalForDb = globalThis as unknown as GlobalWithDb;

export function getDbConnection(): DbConnection {
  if (!globalForDb[GLOBAL_DB_KEY]) {
    if (!process.env.DATABASE_URL) {
      ensureWebEnvLoaded();
    }
    globalForDb[GLOBAL_DB_KEY] = createDb(process.env.DATABASE_URL);
  }
  return globalForDb[GLOBAL_DB_KEY];
}

export function getDb(): Database {
  return getDbConnection().db;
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
