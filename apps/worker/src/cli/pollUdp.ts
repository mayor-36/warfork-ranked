import { createDb } from "@warfork-ranked/db";
import { isMainModule, loadWorkspaceEnv, parseWorkerEnv } from "../env.js";
import {
  DEFAULT_UDP_PORT,
  DEFAULT_UDP_TIMEOUT_MS,
  pollActiveServersUdp,
  queryServerStatus,
  type UdpServerQueryResult,
} from "../udp/query.js";

export interface PollUdpCliArgs {
  host?: string;
  port: number;
  timeoutMs: number;
  dryRun: boolean;
}

export function parsePollUdpArgs(argv: readonly string[]): PollUdpCliArgs {
  let host: string | undefined;
  let port = DEFAULT_UDP_PORT;
  let timeoutMs = DEFAULT_UDP_TIMEOUT_MS;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg || arg === "--") {
      continue;
    }

    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg.startsWith("--host=")) {
      const value = arg.slice("--host=".length).trim();
      if (value) {
        host = value;
      }
    } else if (arg === "--host" && argv[i + 1]) {
      const value = argv[i + 1]?.trim();
      if (value) {
        host = value;
      }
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
    } else if (arg.startsWith("--timeout=")) {
      const parsed = Number.parseInt(arg.slice("--timeout=".length), 10);
      if (Number.isInteger(parsed) && parsed > 0) {
        timeoutMs = parsed;
      }
    } else if (arg === "--timeout" && argv[i + 1]) {
      const parsed = Number.parseInt(argv[i + 1] ?? "", 10);
      if (Number.isInteger(parsed) && parsed > 0) {
        timeoutMs = parsed;
      }
      i += 1;
    }
  }

  return { host, port, timeoutMs, dryRun };
}

function printSnapshot(
  label: string,
  host: string,
  port: number,
  result: UdpServerQueryResult,
): void {
  console.log(`\n=== ${label} (${host}:${port}) ===`);
  if (!result.isOnline) {
    console.log(`Status:   OFFLINE`);
    console.log(`Error:    ${result.error}`);
    return;
  }

  const { status, latencyMs } = result;
  console.log(`Status:   ONLINE (${latencyMs}ms)`);
  console.log(`Hostname: ${status.hostnameClean ?? "(unknown)"}`);
  console.log(`Raw Name: ${status.hostnameRaw ?? "(unknown)"}`);
  console.log(`Gametype: ${status.gametype ?? "(unknown)"}`);
  console.log(`Map:      ${status.mapName ?? "(unknown)"}`);
  console.log(`Players:  ${status.players.length}/${status.maxPlayers}`);

  if (status.players.length > 0) {
    console.log("Roster:");
    for (const player of status.players) {
      const teamLabel = player.team !== null ? ` team=${player.team}` : "";
      console.log(
        `  - ${player.cleanName} (score=${player.score}, ping=${player.ping}${teamLabel}, raw="${player.rawName}")`,
      );
    }
  }
}

async function main(): Promise<void> {
  loadWorkspaceEnv();
  const args = parsePollUdpArgs(process.argv.slice(2));

  if (args.host) {
    const result = await queryServerStatus(
      args.host,
      args.port,
      args.timeoutMs,
    );
    printSnapshot("Direct UDP Query", args.host, args.port, result);
    if (!result.isOnline) {
      process.exitCode = 1;
    }
    return;
  }

  const env = parseWorkerEnv();
  const { db, close } = createDb(env.databaseUrl);

  try {
    const outcomes = await pollActiveServersUdp(db, {
      timeoutMs: args.timeoutMs,
      dryRun: args.dryRun,
    });

    if (outcomes.length === 0) {
      console.log("No active servers found in database.");
      return;
    }

    for (const outcome of outcomes) {
      printSnapshot(
        outcome.slug,
        outcome.host,
        outcome.udpPort,
        outcome.result,
      );
    }

    const onlineCount = outcomes.filter((o) => o.result.isOnline).length;
    console.log(
      `\nPolled ${outcomes.length} server(s): ${onlineCount} online, ${outcomes.length - onlineCount} offline.${args.dryRun ? " (dry-run: DB not updated)" : " (live_server_snapshots updated)"}`,
    );
  } finally {
    await close();
  }
}

if (isMainModule(import.meta.url)) {
  main()
    .then(() => {
      process.exit(process.exitCode ?? 0);
    })
    .catch((err: unknown) => {
      console.error("UDP poll failed:", err);
      process.exit(1);
    });
}
