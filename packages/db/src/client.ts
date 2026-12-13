import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool, type PoolConfig } from "pg";
import * as schema from "./schema.js";

export type DatabaseSchema = typeof schema;
export type Database = NodePgDatabase<DatabaseSchema>;

export interface DbConnection {
  db: Database;
  pool: Pool;
  close: () => Promise<void>;
}

export function createPool(
  databaseUrl?: string,
  options?: Omit<PoolConfig, "connectionString">,
): Pool {
  const connectionString = databaseUrl ?? process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      "DATABASE_URL is not set. Pass a connection string to createDb() or set the DATABASE_URL environment variable.",
    );
  }
  return new Pool({
    connectionString,
    max: 15,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 5_000,
    ...options,
  });
}

export function createDb(
  databaseUrl?: string,
  options?: Omit<PoolConfig, "connectionString">,
): DbConnection {
  const pool = createPool(databaseUrl, options);
  const db = drizzle(pool, { schema });

  return {
    db,
    pool,
    close: () => closePool(pool),
  };
}

export async function closePool(pool: Pool): Promise<void> {
  await pool.end();
}
