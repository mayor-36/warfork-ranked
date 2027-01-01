import { existsSync, readFileSync } from "node:fs";
import type { Server as HttpServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getTableColumns, getTableName } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { playerClientSettings, type Database } from "@warfork-ranked/db";
import { computeFingerprintHash } from "@warfork-ranked/shared";
import {
  generateApiToken,
  hashApiToken,
  type AuthenticatedServer,
} from "../src/http/auth.js";
import {
  createInternalApiServer,
  MAX_INTERNAL_BODY_BYTES,
  startInternalApiServer,
  stopInternalApiServer,
} from "../src/http/server.js";
import { recordClientSettingsSnapshots } from "../src/ingest/clientSettings.js";

const REPO_ROOT = resolve(
  fileURLToPath(new URL("../../..", import.meta.url)),
);

describe("player_client_settings DB schema, migration & role isolation", () => {
  it("exports playerClientSettings with required columns, migration SQL, and _journal entry", () => {
    expect(getTableName(playerClientSettings)).toBe("player_client_settings");
    const cols = getTableColumns(playerClientSettings);
    expect(Object.keys(cols)).toEqual(
      expect.arrayContaining([
        "id",
        "serverId",
        "steamId",
        "playerNameRaw",
        "playerNameClean",
        "discordIdCvar",
        "cvarsJson",
        "fingerprintHash",
        "collectedAt",
        "createdAt",
      ]),
    );

    const migPath = resolve(
      REPO_ROOT,
      "packages/db/drizzle/0032_player_client_settings.sql",
    );
    expect(existsSync(migPath)).toBe(true);
    const migSql = readFileSync(migPath, "utf8");
    expect(migSql).toContain('CREATE TABLE IF NOT EXISTS "player_client_settings"');
    expect(migSql).toContain("player_client_settings_steam_collected_idx");
    expect(migSql).toContain("player_client_settings_discord_id_cvar_idx");
    expect(migSql).toContain("player_client_settings_fingerprint_hash_idx");
    expect(migSql).toContain("player_client_settings_collected_at_idx");

    const journal = JSON.parse(
      readFileSync(
        resolve(REPO_ROOT, "packages/db/drizzle/meta/_journal.json"),
        "utf8",
      ),
    ) as { entries: Array<{ idx: number; tag: string }> };
    expect(journal.entries.some((e) => e.idx === 32 && e.tag === "0032_player_client_settings")).toBe(
      true,
    );
  });

  it("enforces three-tier role isolation for player_client_settings", () => {
    const workerSrc = readFileSync(
      resolve(REPO_ROOT, "packages/db/src/ensureWorkerRole.ts"),
      "utf8",
    );
    expect(workerSrc).toContain("'player_client_settings'");
    expect(workerSrc).toContain("'player_client_settings_id_seq'");

    const adminSrc = readFileSync(
      resolve(REPO_ROOT, "packages/db/src/ensureAdminRole.ts"),
      "utf8",
    );
    expect(adminSrc).toContain("GRANT SELECT ON TABLE public.player_client_settings");

    for (const file of [
      "ensureReadOnlyRole.ts",
      "ensurePlayerRole.ts",
      "ensureBotRole.ts",
      "ensureClipRendererRole.ts",
    ]) {
      const src = readFileSync(
        resolve(REPO_ROOT, "packages/db/src", file),
        "utf8",
      );
      expect(src).toContain("player_client_settings");
      expect(src).not.toMatch(/GRANT\s+[^;]*player_client_settings/i);
    }
  });
});

describe("recordClientSettingsSnapshots", () => {
  it("normalizes cvars, extracts discord_id, computes fingerprint hash, and inserts rows", async () => {
    const insertedRows: Array<Record<string, unknown>> = [];
    const mockDb = {
      insert: () => ({
        values: async (rows: Array<Record<string, unknown>>) => {
          insertedRows.push(...rows);
        },
      }),
    } as unknown as Database;

    const countEmpty = await recordClientSettingsSnapshots(mockDb, 1, []);
    expect(countEmpty).toBe(0);
    expect(insertedRows).toHaveLength(0);

    const count = await recordClientSettingsSnapshots(mockDb, 7, [
      {
        steamId: "76561198000000001",
        playerNameRaw: "^1Player",
        playerNameClean: "Player",
        cvars: {
          sensitivity: "2.4000",
          fov: "110",
          r_fullbright: "not found",
          discord_id: "123456789012345678",
        },
        collectedAt: "2027-01-01T19:50:00Z",
      },
    ]);

    expect(count).toBe(1);
    expect(insertedRows).toHaveLength(1);
    const row = insertedRows[0]!;
    expect(row.serverId).toBe(7);
    expect(row.steamId).toBe("76561198000000001");
    expect(row.discordIdCvar).toBe("123456789012345678");
    expect(row.cvarsJson).toEqual({
      discord_id: "123456789012345678",
      fov: "110",
      sensitivity: "2.4",
    });
    expect(row.fingerprintHash).toBe(
      computeFingerprintHash({
        sensitivity: "2.4",
        fov: "110",
        discord_id: "123456789012345678",
      }),
    );
    expect(row.collectedAt).toBeInstanceOf(Date);
  });
});

describe("POST /api/internal/client-settings", () => {
  const token = generateApiToken();
  const authServer: AuthenticatedServer = {
    id: 4,
    slug: "eu-duel-1",
    name: "EU Duel 1",
    region: "eu-west",
    isActive: true,
    apiTokenHash: hashApiToken(token),
  };

  const recordSpy = vi.fn(async (_serverId: number, snaps: readonly unknown[]) => snaps.length);

  let server: HttpServer;
  let baseUrl: string;

  beforeAll(async () => {
    server = createInternalApiServer({
      findServerByTokenHashFn: async (hash) =>
        hash === authServer.apiTokenHash ? authServer : null,
      recordClientSettingsFn: recordSpy,
    });
    const port = await startInternalApiServer(server, "127.0.0.1", 0);
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await stopInternalApiServer(server);
  });

  it("enforces auth, method, schema validation, 256KB limit, and records valid batches", async () => {
    const badMethod = await fetch(`${baseUrl}/api/internal/client-settings`, {
      method: "GET",
    });
    expect(badMethod.status).toBe(405);

    const unauth = await fetch(`${baseUrl}/api/internal/client-settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ snapshots: [] }),
    });
    expect(unauth.status).toBe(401);

    const badPayload = await fetch(`${baseUrl}/api/internal/client-settings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ snapshots: [] }),
    });
    expect(badPayload.status).toBe(400);

    const oversized = await fetch(`${baseUrl}/api/internal/client-settings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: "x".repeat(MAX_INTERNAL_BODY_BYTES + 100),
    });
    expect(oversized.status).toBe(413);

    const okRes = await fetch(`${baseUrl}/api/internal/client-settings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        snapshots: [
          {
            steamId: "76561198000000001",
            playerNameRaw: "^1Player",
            playerNameClean: "Player",
            cvars: { sensitivity: "2.4", fov: "110" },
            collectedAt: "2027-01-01T19:50:00Z",
          },
        ],
      }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ status: "recorded", count: 1 });
    expect(recordSpy).toHaveBeenCalledWith(4, expect.any(Array));
  });
});
