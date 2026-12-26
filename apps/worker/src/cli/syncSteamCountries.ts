import { createDb } from "@warfork-ranked/db";
import { isMainModule, loadWorkspaceEnv, parseWorkerEnv } from "../env.js";
import { createJsonLogger } from "../logger.js";
import {
  syncSteamCountriesCycle,
} from "../steam/countrySync.js";
import {
  STEAM_PLAYER_SUMMARIES_MAX_BATCH,
  redactSteamApiKey,
} from "../steam/playerSummaries.js";

export interface SyncSteamCountriesCliArgs {
  dryRun: boolean;
  force: boolean;
  limit?: number;
}

export function parseSyncSteamCountriesArgs(
  argv: readonly string[],
): SyncSteamCountriesCliArgs {
  let dryRun = false;
  let force = false;
  let limit: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg || arg === "--") {
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg.startsWith("--limit=")) {
      const raw = arg.slice("--limit=".length).trim();
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid --limit value "${raw}": expected positive integer.`);
      }
      limit = parsed;
    } else if (arg === "--limit") {
      const raw = argv[i + 1]?.trim() ?? "";
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid --limit value "${raw}": expected positive integer.`);
      }
      limit = parsed;
      i += 1;
    }
  }

  return { dryRun, force, limit };
}

async function main(): Promise<void> {
  loadWorkspaceEnv();
  const env = parseWorkerEnv();
  const args = parseSyncSteamCountriesArgs(process.argv.slice(2));
  const logger = createJsonLogger({ service: "warfork-ranked-worker-cli" });

  if (!env.steamWebApiKey) {
    console.error(
      "STEAM_WEB_API_KEY is not configured (or is still a placeholder). Set a valid Steam Web API key in .env to run steam:sync-countries.",
    );
    process.exit(1);
  }

  const { db, close } = createDb(env.databaseUrl);
  try {
    const maxBatches =
      args.limit !== undefined
        ? Math.ceil(args.limit / STEAM_PLAYER_SUMMARIES_MAX_BATCH)
        : Number.MAX_SAFE_INTEGER;

    const summary = await syncSteamCountriesCycle(db, {
      apiKey: env.steamWebApiKey,
      ttlHours: env.steamCountrySyncTtlHours,
      maxBatches,
      totalLimit: args.limit,
      force: args.force,
      dryRun: args.dryRun,
      logger,
    });

    console.log(
      JSON.stringify(
        {
          dryRun: args.dryRun,
          force: args.force,
          limit: args.limit ?? null,
          ...summary,
        },
        null,
        2,
      ),
    );

    if (summary.errorKind) {
      process.exit(1);
    }
  } finally {
    await close();
  }
}

if (isMainModule(import.meta.url)) {
  main()
    .then(() => {
      process.exit(0);
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error("Steam country sync failed:", redactSteamApiKey(message));
      process.exit(1);
    });
}
