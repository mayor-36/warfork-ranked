import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { PoolClient } from "pg";
import { createPool } from "./client.js";
import { isMainModule, loadWorkspaceEnv } from "./env.js";
import * as schema from "./schema.js";

const MIGRATION_ADVISORY_LOCK_KEY = 74290001;

export async function runMigrations(databaseUrl?: string): Promise<void> {
  loadWorkspaceEnv();
  const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));
  const pool = createPool(databaseUrl, {
    max: 1,
    statement_timeout: 60_000,
    idle_in_transaction_session_timeout: 60_000,
    query_timeout: 65_000,
  });

  let client: PoolClient | undefined;
  let lockAcquired = false;
  try {
    client = await pool.connect();
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_ADVISORY_LOCK_KEY]);
    lockAcquired = true;
    await client.query("SET lock_timeout = '10000'");
    const db = drizzle(client, { schema });
    await migrate(db, { migrationsFolder });
  } finally {
    if (client) {
      if (lockAcquired) {
        await client
          .query("SELECT pg_advisory_unlock($1)", [MIGRATION_ADVISORY_LOCK_KEY])
          .catch(() => {});
      }
      client.release();
    }
    await pool.end();
  }
}

if (isMainModule(import.meta.url)) {
  runMigrations()
    .then(() => {
      console.log("Database migrations applied successfully.");
      process.exit(0);
    })
    .catch((err: unknown) => {
      console.error("Failed to apply database migrations:", err);
      process.exit(1);
    });
}
