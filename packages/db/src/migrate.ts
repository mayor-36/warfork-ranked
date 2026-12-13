import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDb } from "./client.js";
import { isMainModule, loadWorkspaceEnv } from "./env.js";

export async function runMigrations(databaseUrl?: string): Promise<void> {
  loadWorkspaceEnv();
  const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));
  const { db, close } = createDb(databaseUrl, { statement_timeout: 60_000 });

  try {
    await migrate(db, { migrationsFolder });
  } finally {
    await close();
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
