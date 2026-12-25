import { and, eq, isNull } from "drizzle-orm";
import { createDb, servers } from "@warfork-ranked/db";
import {
  isMainModule,
  loadWorkspaceEnv,
  parseWorkerEnv,
} from "../env.js";
import {
  pollServerSftp,
  sftpAuthFromEnv,
  type PollServerSftpSummary,
  type SftpServerTarget,
} from "../sftp/poller.js";
import { createR2Uploader } from "../storage/r2.js";

export interface SftpDryRunCliArgs {
  host?: string;
  port?: number;
  basePath?: string;
  slug?: string;
}

export function parseSftpDryRunArgs(
  argv: readonly string[],
): SftpDryRunCliArgs {
  let host: string | undefined;
  let port: number | undefined;
  let basePath: string | undefined;
  let slug: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg || arg === "--") {
      continue;
    }

    if (arg.startsWith("--host=")) {
      const value = arg.slice("--host=".length).trim();
      if (value) host = value;
    } else if (arg === "--host" && argv[i + 1]) {
      const value = argv[i + 1]?.trim();
      if (value) host = value;
      i += 1;
    } else if (arg.startsWith("--port=")) {
      const parsed = Number.parseInt(arg.slice("--port=".length), 10);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65_535) {
        port = parsed;
      }
    } else if (arg === "--port" && argv[i + 1]) {
      const parsed = Number.parseInt(argv[i + 1] ?? "", 10);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65_535) {
        port = parsed;
      }
      i += 1;
    } else if (arg.startsWith("--base-path=")) {
      const value = arg.slice("--base-path=".length).trim();
      if (value) basePath = value;
    } else if (arg === "--base-path" && argv[i + 1]) {
      const value = argv[i + 1]?.trim();
      if (value) basePath = value;
      i += 1;
    } else if (arg.startsWith("--slug=")) {
      const value = arg.slice("--slug=".length).trim();
      if (value) slug = value;
    } else if (arg === "--slug" && argv[i + 1]) {
      const value = argv[i + 1]?.trim();
      if (value) slug = value;
      i += 1;
    }
  }

  return { host, port, basePath, slug };
}

function printSummary(summary: PollServerSftpSummary): void {
  console.log(`\n=== SFTP Dry-Run Summary: ${summary.serverSlug} ===`);
  console.log(`Host:           ${summary.host}`);
  console.log(`Base Path:      ${summary.basePath}`);
  console.log(`Demos (.wfdz22): ${summary.demosFound} found`);

  if (summary.latestDemos.length > 0) {
    console.log("Latest demos (up to 5):");
    for (const demo of summary.latestDemos) {
      console.log(`  - ${demo}`);
    }
  }

  if (!summary.matchlogsDirExists) {
    console.log(
      `Matchlogs dir:  MISSING (${summary.basePath}/matchlogs/ — expected before duel_ranked.as is deployed)`,
    );
  } else {
    console.log(
      `Matchlogs dir:  EXISTS (${summary.totalJsonFiles} total .json, ${summary.pendingJsonFiles.length} pending)`,
    );
    if (summary.pendingJsonFiles.length > 0) {
      console.log("Pending match logs (up to 10):");
      for (const file of summary.pendingJsonFiles.slice(0, 10)) {
        console.log(`  - ${file}`);
      }
    }
  }

  console.log(
    "Dry-run guarantee: zero remote modifications, zero R2 uploads, zero DB writes.",
  );
}

async function main(): Promise<void> {
  loadWorkspaceEnv();
  const env = parseWorkerEnv();
  const args = parseSftpDryRunArgs(process.argv.slice(2));
  const baseAuth = sftpAuthFromEnv(env);
  const sftpConfig = {
    ...baseAuth,
    ...(args.host ? { host: args.host } : {}),
    ...(args.port ? { port: args.port } : {}),
    ...(args.basePath ? { basePath: args.basePath } : {}),
  };

  // Always pass a disabled no-op uploader in dry-run CLI
  const r2Uploader = createR2Uploader({});

  if (args.host) {
    const adHocServer: SftpServerTarget = {
      id: 0,
      slug: args.slug ?? "ad-hoc-sftp",
      host: args.host,
      sftpPort: args.port ?? null,
      sftpBasePath: args.basePath ?? env.sftpBasePath,
    };

    const summary = await pollServerSftp(null, adHocServer, {
      dryRun: true,
      archiveProcessed: false,
      r2Uploader,
      sftpConfig,
      pollTimeoutMs: env.sftpPollTimeoutMs,
      operationTimeoutMs: env.sftpOperationTimeoutMs,
    });
    printSummary(summary);
    return;
  }

  const { db, close } = createDb(env.databaseUrl);
  try {
    const activeSftpServers = await db
      .select({
        id: servers.id,
        slug: servers.slug,
        host: servers.host,
        sftpPort: servers.sftpPort,
        sftpUsername: servers.sftpUsername,
        sftpBasePath: servers.sftpBasePath,
        sftpHostKeyFingerprint: servers.sftpHostKeyFingerprint,
      })
      .from(servers)
      .where(
        and(
          eq(servers.isActive, true),
          eq(servers.sftpEnabled, true),
          isNull(servers.archivedAt),
        ),
      );

    const targets = args.slug
      ? activeSftpServers.filter((s) => s.slug === args.slug)
      : activeSftpServers;

    if (targets.length === 0) {
      console.log(
        args.slug
          ? `No active SFTP-enabled server found matching slug "${args.slug}".`
          : "No active SFTP-enabled servers found in database.",
      );
      return;
    }

    for (const target of targets) {
      const targetWithOverrides: SftpServerTarget = args.port
        ? { ...target, sftpPort: args.port }
        : target;
      const summary = await pollServerSftp(db, targetWithOverrides, {
        dryRun: true,
        archiveProcessed: false,
        r2Uploader,
        sftpConfig,
        pollTimeoutMs: env.sftpPollTimeoutMs,
        operationTimeoutMs: env.sftpOperationTimeoutMs,
      });
      printSummary(summary);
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
      console.error("SFTP dry-run failed:", err);
      process.exit(1);
    });
}
