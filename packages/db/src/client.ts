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

export interface CreatePoolOptions extends Omit<PoolConfig, "connectionString"> {
  onError?: (err: Error) => void;
}

function resolveDefaultPoolMax(): number {
  const raw = process.env.PG_POOL_MAX?.trim();
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed >= 2 && parsed <= 30) {
      return parsed;
    }
  }
  return 10;
}

export function createPool(
  databaseUrl?: string,
  options?: CreatePoolOptions,
): Pool {
  const connectionString = databaseUrl ?? process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      "DATABASE_URL is not set. Pass a connection string to createDb() or set the DATABASE_URL environment variable.",
    );
  }
  const { onError, ...poolOptions } = options ?? {};
  const effectiveStatementTimeout =
    typeof poolOptions.statement_timeout === "number" &&
    Number.isFinite(poolOptions.statement_timeout) &&
    poolOptions.statement_timeout > 0
      ? poolOptions.statement_timeout
      : 5_000;
  const pool = new Pool({
    connectionString,
    max: resolveDefaultPoolMax(),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    statement_timeout: effectiveStatementTimeout,
    idle_in_transaction_session_timeout: 15_000,
    query_timeout: effectiveStatementTimeout + 5_000,
    ...poolOptions,
  });
  pool.on("error", (err: Error) => {
    if (onError) {
      onError(err);
    } else {
      console.error("[db] Unexpected idle PostgreSQL client error:", err.message);
    }
  });
  return pool;
}

export function createDb(
  databaseUrl?: string,
  options?: CreatePoolOptions,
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
