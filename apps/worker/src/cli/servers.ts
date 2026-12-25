import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { and, asc, eq, isNull, notInArray } from "drizzle-orm";
import {
  serverEntrySchema,
  serversConfigSchema,
  type ServerEntry,
  type ServerEntryInput,
  type ServersConfigInput,
} from "@warfork-ranked/shared";
import {
  createDb,
  servers,
  type Database,
  type Server,
} from "@warfork-ranked/db";
import { isMainModule, loadWorkspaceEnv, parseWorkerEnv } from "../env.js";
import { generateApiToken, hashApiToken } from "../http/auth.js";

export { serverEntrySchema, serversConfigSchema };
export type { ServerEntry, ServerEntryInput, ServersConfigInput };

type DbTransaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type ServersDbClient = Database | DbTransaction;

export type ServersCliCommand =
  | {
      command: "list";
      includeInactive: boolean;
    }
  | {
      command: "upsert";
      entry: ServerEntryInput;
    }
  | {
      command: "set-active";
      slug: string;
      active: boolean;
    }
  | {
      command: "sync";
      file: string;
      deactivateMissing: boolean;
    }
  | {
      command: "rotate-token";
      slug: string;
    }
  | {
      command: "revoke-token";
      slug: string;
    };

export interface SyncServersResult {
  upserted: string[];
  deactivated: string[];
}

function parseBooleanFlag(raw: string, flagName: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  throw new Error(
    `Invalid boolean value "${raw}" for ${flagName} (expected true/false).`,
  );
}

function parseIntFlag(raw: string, flagName: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid integer value "${raw}" for ${flagName}.`);
  }
  return Number.parseInt(raw.trim(), 10);
}

/**
 * Parses CLI arguments for the server management tool (`list`, `upsert`, `enable`, `disable`/`retire`, `sync`, `rotate-token`, `revoke-token`).
 */
export function parseServersCliArgs(
  argv: readonly string[],
): ServersCliCommand {
  const tokens = argv.filter((arg) => arg !== "--");
  const first = tokens[0];
  const subcommand =
    !first || first.startsWith("-") ? "list" : first.toLowerCase();
  const rest = !first || first.startsWith("-") ? tokens : tokens.slice(1);

  const readOptionValue = (
    index: number,
    flag: string,
  ): { value: string; nextIndex: number } => {
    const arg = rest[index]!;
    if (arg.startsWith(`${flag}=`)) {
      return { value: arg.slice(flag.length + 1), nextIndex: index };
    }
    const next = rest[index + 1];
    if (next === undefined) {
      throw new Error(`Missing value for ${flag}.`);
    }
    return { value: next, nextIndex: index + 1 };
  };

  if (subcommand === "list") {
    let includeInactive = false;
    for (const arg of rest) {
      if (arg === "--all" || arg === "-a") {
        includeInactive = true;
      } else {
        throw new Error(`Unknown option "${arg}" for "list".`);
      }
    }
    return { command: "list", includeInactive };
  }

  if (subcommand === "enable" || subcommand === "disable" || subcommand === "retire") {
    let slug: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg === "--slug" || arg.startsWith("--slug=")) {
        const res = readOptionValue(i, "--slug");
        slug = res.value.trim();
        i = res.nextIndex;
      } else if (!arg.startsWith("-") && slug === undefined) {
        slug = arg.trim();
      } else {
        throw new Error(`Unexpected argument "${arg}" for "${subcommand}".`);
      }
    }
    if (!slug) {
      throw new Error(`Missing server slug for "${subcommand}" (pass <slug> or --slug=<slug>).`);
    }
    return {
      command: "set-active",
      slug: slug.toLowerCase(),
      active: subcommand === "enable",
    };
  }

  if (subcommand === "sync") {
    let file: string | undefined;
    let deactivateMissing = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg === "--file" || arg.startsWith("--file=")) {
        const res = readOptionValue(i, "--file");
        file = res.value.trim();
        i = res.nextIndex;
      } else if (arg === "--deactivate-missing") {
        deactivateMissing = true;
      } else {
        throw new Error(`Unknown option "${arg}" for "sync".`);
      }
    }
    if (!file) {
      throw new Error(`Missing required "--file=<path>" option for "sync".`);
    }
    return { command: "sync", file, deactivateMissing };
  }

  if (subcommand === "upsert") {
    const draft: Record<string, unknown> = {};
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg === "--slug" || arg.startsWith("--slug=")) {
        const res = readOptionValue(i, "--slug");
        draft.slug = res.value;
        i = res.nextIndex;
      } else if (arg === "--name" || arg.startsWith("--name=")) {
        const res = readOptionValue(i, "--name");
        draft.name = res.value;
        i = res.nextIndex;
      } else if (arg === "--host" || arg.startsWith("--host=")) {
        const res = readOptionValue(i, "--host");
        draft.host = res.value;
        i = res.nextIndex;
      } else if (arg === "--region" || arg.startsWith("--region=")) {
        const res = readOptionValue(i, "--region");
        draft.region = res.value;
        i = res.nextIndex;
      } else if (arg === "--udp-port" || arg.startsWith("--udp-port=")) {
        const res = readOptionValue(i, "--udp-port");
        draft.udpPort = parseIntFlag(res.value, "--udp-port");
        i = res.nextIndex;
      } else if (arg === "--sftp-enabled" || arg.startsWith("--sftp-enabled=")) {
        const res = readOptionValue(i, "--sftp-enabled");
        draft.sftpEnabled = parseBooleanFlag(res.value, "--sftp-enabled");
        i = res.nextIndex;
      } else if (
        arg === "--sftp-base-path" ||
        arg.startsWith("--sftp-base-path=")
      ) {
        const res = readOptionValue(i, "--sftp-base-path");
        draft.sftpBasePath = res.value.trim() === "" ? null : res.value;
        i = res.nextIndex;
      } else if (arg === "--sftp-port" || arg.startsWith("--sftp-port=")) {
        const res = readOptionValue(i, "--sftp-port");
        draft.sftpPort =
          res.value.trim() === "" ? null : parseIntFlag(res.value, "--sftp-port");
        i = res.nextIndex;
      } else if (
        arg === "--sftp-username" ||
        arg.startsWith("--sftp-username=")
      ) {
        const res = readOptionValue(i, "--sftp-username");
        draft.sftpUsername = res.value.trim() === "" ? null : res.value;
        i = res.nextIndex;
      } else if (
        arg === "--sftp-host-key-fingerprint" ||
        arg.startsWith("--sftp-host-key-fingerprint=")
      ) {
        const res = readOptionValue(i, "--sftp-host-key-fingerprint");
        draft.sftpHostKeyFingerprint =
          res.value.trim() === "" ? null : res.value;
        i = res.nextIndex;
      } else if (arg === "--active" || arg.startsWith("--active=")) {
        const res = readOptionValue(i, "--active");
        draft.isActive = parseBooleanFlag(res.value, "--active");
        i = res.nextIndex;
      } else {
        throw new Error(`Unknown option "${arg}" for "upsert".`);
      }
    }

    const parsed = serverEntrySchema.parse(draft);
    const preservedEntry: ServerEntryInput = {
      slug: parsed.slug,
      name: parsed.name,
      host: parsed.host,
      region: parsed.region,
      ...(draft.rconHost !== undefined ? { rconHost: parsed.rconHost } : {}),
      ...(draft.udpPort !== undefined ? { udpPort: parsed.udpPort } : {}),
      ...(draft.sftpEnabled !== undefined
        ? { sftpEnabled: parsed.sftpEnabled }
        : {}),
      ...(draft.sftpBasePath !== undefined
        ? { sftpBasePath: parsed.sftpBasePath }
        : {}),
      ...(draft.sftpPort !== undefined ? { sftpPort: parsed.sftpPort } : {}),
      ...(draft.sftpUsername !== undefined
        ? { sftpUsername: parsed.sftpUsername }
        : {}),
      ...(draft.sftpHostKeyFingerprint !== undefined
        ? { sftpHostKeyFingerprint: parsed.sftpHostKeyFingerprint }
        : {}),
      ...(draft.isActive !== undefined ? { isActive: parsed.isActive } : {}),
    };
    return { command: "upsert", entry: preservedEntry };
  }

  if (subcommand === "rotate-token" || subcommand === "revoke-token") {
    let slug: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg === "--slug" || arg.startsWith("--slug=")) {
        const res = readOptionValue(i, "--slug");
        slug = res.value.trim();
        i = res.nextIndex;
      } else if (!arg.startsWith("-") && slug === undefined) {
        slug = arg.trim();
      } else {
        throw new Error(`Unexpected argument "${arg}" for "${subcommand}".`);
      }
    }
    if (!slug) {
      throw new Error(
        `Missing server slug for "${subcommand}" (pass <slug> or --slug=<slug>).`,
      );
    }
    return {
      command: subcommand,
      slug: slug.toLowerCase(),
    };
  }

  throw new Error(
    `Unknown subcommand "${subcommand}". Expected one of: list, upsert, enable, disable, retire, sync, rotate-token, revoke-token.`,
  );
}

/**
 * Lists configured game servers ordered by ID.
 */
export async function listServers(
  db: ServersDbClient,
  options: { includeInactive?: boolean } = {},
): Promise<Server[]> {
  if (options.includeInactive) {
    return db.select().from(servers).orderBy(asc(servers.id));
  }
  return db
    .select()
    .from(servers)
    .where(and(eq(servers.isActive, true), isNull(servers.archivedAt)))
    .orderBy(asc(servers.id));
}

/**
 * Validates and idempotently inserts or updates a game server row keyed by `slug`.
 * On conflict, only fields explicitly provided on `entry` overwrite existing values
 * so omitted optional fields (such as `sftpHostKeyFingerprint`, `sftpPort`,
 * `sftpUsername`, `sftpBasePath`, `isActive`, `sftpEnabled`) are preserved.
 */
export async function upsertServer(
  db: ServersDbClient,
  entry: ServerEntryInput,
): Promise<Server> {
  const validated = serverEntrySchema.parse(entry);
  const now = new Date();
  const updateSet: Partial<typeof servers.$inferInsert> = {
    name: validated.name,
    host: validated.host,
    region: validated.region,
    updatedAt: now,
  };
  if (entry.rconHost !== undefined) {
    updateSet.rconHost = validated.rconHost ?? null;
  }
  if (entry.udpPort !== undefined) {
    updateSet.udpPort = validated.udpPort;
  }
  if (entry.sftpEnabled !== undefined) {
    updateSet.sftpEnabled = validated.sftpEnabled;
  }
  if (entry.sftpBasePath !== undefined) {
    updateSet.sftpBasePath = validated.sftpBasePath;
  }
  if (entry.sftpPort !== undefined) {
    updateSet.sftpPort = validated.sftpPort;
  }
  if (entry.sftpUsername !== undefined) {
    updateSet.sftpUsername = validated.sftpUsername;
  }
  if (entry.sftpHostKeyFingerprint !== undefined) {
    updateSet.sftpHostKeyFingerprint = validated.sftpHostKeyFingerprint;
  }
  if (entry.isActive !== undefined) {
    updateSet.isActive = validated.isActive;
  }

  const [row] = await db
    .insert(servers)
    .values({
      slug: validated.slug,
      name: validated.name,
      host: validated.host,
      rconHost: validated.rconHost ?? null,
      udpPort: validated.udpPort,
      region: validated.region,
      sftpEnabled: validated.sftpEnabled,
      sftpBasePath: validated.sftpBasePath,
      sftpPort: validated.sftpPort,
      sftpUsername: validated.sftpUsername,
      sftpHostKeyFingerprint: validated.sftpHostKeyFingerprint,
      isActive: validated.isActive,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: servers.slug,
      set: updateSet,
    })
    .returning();

  if (!row) {
    throw new Error(`Failed to upsert server "${validated.slug}".`);
  }
  return row;
}

/**
 * Enables or disables (retires) a server by slug without deleting historical match records.
 * Disabling also disables SFTP polling for that server; re-enabling restores `sftpEnabled = true`.
 */
export async function setServerActive(
  db: ServersDbClient,
  rawSlug: string,
  active: boolean,
): Promise<Server> {
  const slug = rawSlug.trim().toLowerCase();
  if (!slug) {
    throw new Error("Server slug must not be empty.");
  }

  const updateFields = active
    ? { isActive: true, sftpEnabled: true, updatedAt: new Date() }
    : { isActive: false, sftpEnabled: false, updatedAt: new Date() };

  const [updated] = await db
    .update(servers)
    .set(updateFields)
    .where(eq(servers.slug, slug))
    .returning();

  if (!updated) {
    throw new Error(`No server found with slug "${slug}".`);
  }
  return updated;
}

/**
 * Generates and stores a fresh SHA-256 hashed Bearer token for the given server slug.
 * Returns the plaintext token once for placement in the game-node sidecar config.
 */
export async function rotateServerApiToken(
  db: ServersDbClient,
  rawSlug: string,
): Promise<{
  slug: string;
  token: string;
  tokenHash: string;
  isActive: boolean;
  warning?: string;
}> {
  const slug = rawSlug.trim().toLowerCase();
  if (!slug) {
    throw new Error("Server slug must not be empty.");
  }

  const [existing] = await db
    .select({
      slug: servers.slug,
      isActive: servers.isActive,
      archivedAt: servers.archivedAt,
    })
    .from(servers)
    .where(eq(servers.slug, slug))
    .limit(1);

  if (!existing) {
    throw new Error(`No server found with slug "${slug}".`);
  }

  if (existing.archivedAt !== null) {
    throw new Error(
      `Cannot rotate API token for archived server "${existing.slug}". Restore the server before rotating its token.`,
    );
  }

  const token = generateApiToken();
  const tokenHash = hashApiToken(token);

  const [updated] = await db
    .update(servers)
    .set({ apiTokenHash: tokenHash, updatedAt: new Date() })
    .where(and(eq(servers.slug, slug), isNull(servers.archivedAt)))
    .returning({ slug: servers.slug, isActive: servers.isActive });

  if (!updated) {
    throw new Error(
      `Cannot rotate API token for archived server "${existing.slug}". Restore the server before rotating its token.`,
    );
  }

  return {
    slug: updated.slug,
    token,
    tokenHash,
    isActive: updated.isActive,
    ...(updated.isActive
      ? {}
      : {
          warning: `Server "${updated.slug}" is currently inactive (isActive=false); its token will be rejected with 403 until enabled.`,
        }),
  };
}

/**
 * Revokes the Bearer token for the given server slug by clearing `api_token_hash`.
 */
export async function revokeServerApiToken(
  db: ServersDbClient,
  rawSlug: string,
): Promise<Server> {
  const slug = rawSlug.trim().toLowerCase();
  if (!slug) {
    throw new Error("Server slug must not be empty.");
  }

  const [updated] = await db
    .update(servers)
    .set({ apiTokenHash: null, updatedAt: new Date() })
    .where(eq(servers.slug, slug))
    .returning();

  if (!updated) {
    throw new Error(`No server found with slug "${slug}".`);
  }

  return updated;
}

/**
 * Atomically syncs a fleet config object into PostgreSQL. When `deactivateMissing` is true,
 * servers absent from `config.servers` are marked inactive (`isActive=false`, `sftpEnabled=false`)
 * instead of deleted so foreign keys from `matches` stay intact.
 */
export async function syncServers(
  db: Database,
  config: ServersConfigInput,
  options: { deactivateMissing?: boolean } = {},
): Promise<SyncServersResult> {
  const validated = serversConfigSchema.parse(config);
  const targetSlugs = validated.servers.map((srv) => srv.slug);

  return db.transaction(async (tx) => {
    const upserted: string[] = [];
    for (const entry of validated.servers) {
      const row = await upsertServer(tx, entry);
      upserted.push(row.slug);
    }

    const deactivated: string[] = [];
    if (options.deactivateMissing) {
      const rows = await tx
        .update(servers)
        .set({ isActive: false, sftpEnabled: false })
        .where(notInArray(servers.slug, targetSlugs))
        .returning({ slug: servers.slug });
      for (const row of rows) {
        deactivated.push(row.slug);
      }
    }

    return { upserted, deactivated };
  });
}

function formatServerTable(rows: readonly Server[]): string {
  if (rows.length === 0) {
    return "No servers found.";
  }

  const headers = [
    "SLUG",
    "REGION",
    "HOST:PORT",
    "ACTIVE",
    "SFTP",
    "HOST_KEY",
    "API_TOKEN",
    "USER",
    "BASE_PATH",
    "NAME",
  ];
  const tableRows = rows.map((row) => [
    row.slug,
    row.region,
    `${row.host}:${row.udpPort}`,
    row.isActive ? "yes" : "no",
    row.sftpEnabled ? `yes(${row.sftpPort ?? "env"})` : "no",
    row.sftpHostKeyFingerprint ? "pinned" : "unpinned",
    row.apiTokenHash ? "set" : "-",
    row.sftpUsername ?? "(env)",
    row.sftpBasePath ?? "(env)",
    row.name,
  ]);

  const widths = headers.map((header, colIdx) =>
    Math.max(header.length, ...tableRows.map((r) => r[colIdx]!.length)),
  );

  const formatLine = (cols: readonly string[]) =>
    cols.map((col, idx) => col.padEnd(widths[idx]!)).join("  ");

  return [
    formatLine(headers),
    widths.map((w) => "-".repeat(w)).join("  "),
    ...tableRows.map(formatLine),
  ].join("\n");
}

async function main(): Promise<void> {
  loadWorkspaceEnv();
  const env = parseWorkerEnv();
  const parsed = parseServersCliArgs(process.argv.slice(2));
  const { db, close } = createDb(env.databaseUrl);

  try {
    switch (parsed.command) {
      case "list": {
        const rows = await listServers(db, {
          includeInactive: parsed.includeInactive,
        });
        console.log(formatServerTable(rows));
        break;
      }
      case "upsert": {
        const row = await upsertServer(db, parsed.entry);
        console.log(
          `Upserted server "${row.slug}" (${row.region}, ${row.host}:${row.udpPort}, active=${row.isActive}, sftpEnabled=${row.sftpEnabled}).`,
        );
        break;
      }
      case "set-active": {
        const row = await setServerActive(db, parsed.slug, parsed.active);
        console.log(
          `Updated server "${row.slug}": isActive=${row.isActive}, sftpEnabled=${row.sftpEnabled}.`,
        );
        break;
      }
      case "sync": {
        const absPath = resolve(process.cwd(), parsed.file);
        const rawText = await readFile(absPath, "utf8");
        const json = JSON.parse(rawText) as ServersConfigInput;
        const result = await syncServers(db, json, {
          deactivateMissing: parsed.deactivateMissing,
        });
        console.log(
          `Synced ${result.upserted.length} server(s): ${result.upserted.join(", ")}.`,
        );
        if (result.deactivated.length > 0) {
          console.log(
            `Deactivated ${result.deactivated.length} missing server(s): ${result.deactivated.join(", ")}.`,
          );
        }
        break;
      }
      case "rotate-token": {
        const rotated = await rotateServerApiToken(db, parsed.slug);
        console.log(
          `Rotated API token for server "${rotated.slug}".`,
        );
        if (rotated.warning) {
          console.warn(`Warning: ${rotated.warning}`);
        }
        console.log(
          `Save this plaintext token once in the game node's sidecar config (chmod 600):`,
        );
        console.log(rotated.token);
        break;
      }
      case "revoke-token": {
        const revoked = await revokeServerApiToken(db, parsed.slug);
        console.log(`Revoked API token for server "${revoked.slug}".`);
        break;
      }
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
      console.error("Server management CLI failed:", message);
      process.exit(1);
    });
}
