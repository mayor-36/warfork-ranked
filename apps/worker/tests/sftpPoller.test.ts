import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import type { MatchLog } from "@warfork-ranked/shared";
import { startIndependentSftpPoller } from "../src/index.js";
import type { IngestMatchResult } from "../src/ingest/processor.js";
import type { Logger } from "../src/logger.js";
import {
  MAX_DEMO_BYTES,
  MAX_MATCHLOG_BYTES,
  SFTP_KEEPALIVE_COUNT_MAX,
  SFTP_KEEPALIVE_INTERVAL_MS,
  SFTP_READY_TIMEOUT_MS,
  SftpTimeoutError,
  buildSsh2ConnectOptions,
  createHostKeyVerifier,
  hasSftpConfig,
  isDemoBufferComplete,
  pollServerSftp,
  resolveSftpConnectConfig,
  resolveSftpHost,
  type SftpClientLike,
  type SftpFileEntry,
  type SftpServerTarget,
} from "../src/sftp/poller.js";
import { createR2Uploader, type R2Uploader } from "../src/storage/r2.js";

const BASE_PATH = "/root/.local/share/warfork-2.1/basewf";

const SAMPLE_SERVER: SftpServerTarget = {
  id: 1,
  slug: "eu-duel-1",
  host: "198.51.100.10",
  sftpBasePath: BASE_PATH,
};

const TEST_SFTP_CONFIG = {
  host: "198.51.100.10",
  port: 22,
  username: "warfork",
  password: "test-password",
  strictHostKey: false,
  basePath: BASE_PATH,
};

function createTestLogger() {
  const entries: Array<{
    level: string;
    event: string;
    fields?: Record<string, unknown>;
  }> = [];

  const logger: Logger = {
    debug: (event, fields) => entries.push({ level: "debug", event, fields }),
    info: (event, fields) => entries.push({ level: "info", event, fields }),
    warn: (event, fields) => entries.push({ level: "warn", event, fields }),
    error: (event, fields) => entries.push({ level: "error", event, fields }),
  };

  return { logger, entries };
}

function createValidMatchLog(overrides: Partial<MatchLog> = {}): MatchLog {
  return {
    schemaVersion: 1,
    matchUuid: "1787850600_duel_wfdm12_a4f9c2",
    serverSlug: "eu-duel-1",
    gametype: "duel",
    gametypeVariant: "duel_ranked",
    map: "wfdm12",
    startedAt: "2026-08-27T17:10:00Z",
    endedAt: "2026-08-27T17:20:00Z",
    durationSeconds: 600,
    timeLimitSeconds: 600,
    overtimeSeconds: 0,
    forfeit: false,
    forfeitWinnerTeam: null,
    demoFilename:
      "2026-08-27_17-10_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9417.wfdz22",
    clips: [],
    teams: [
      {
        teamIndex: 0,
        score: 14,
        players: [
          {
            steamId: "76561198000000001",
            clientNum: 0,
            rawName: "^1ESCAPE^7 twinks",
            isBot: false,
            score: 14,
            frags: 14,
            deaths: 9,
            suicides: 0,
            damageGiven: 2840,
            damageTaken: 2110,
            healthTaken: 825,
            armorTaken: 1150,
            items: {
              megaHealth: 6,
              redArmor: 8,
              yellowArmor: 11,
              greenArmor: 5,
              armorShards: 19,
            },
            weapons: {},
          },
        ],
      },
      {
        teamIndex: 1,
        score: 9,
        players: [
          {
            steamId: "76561198000000002",
            clientNum: 1,
            rawName: "^4TETO^7 Maine",
            isBot: false,
            score: 9,
            frags: 9,
            deaths: 14,
            suicides: 1,
            damageGiven: 2110,
            damageTaken: 2840,
            healthTaken: 640,
            armorTaken: 890,
            items: {
              megaHealth: 3,
              redArmor: 4,
              yellowArmor: 9,
              greenArmor: 7,
              armorShards: 12,
            },
            weapons: {},
          },
        ],
      },
    ],
    ...overrides,
  };
}

interface MockSftpFsOptions {
  dirs: Record<string, SftpFileEntry[]>;
  files?: Record<string, Buffer | string>;
}

function createMockSftpClient(fs: MockSftpFsOptions) {
  const dirs = new Map<string, SftpFileEntry[]>(Object.entries(fs.dirs));
  const files = new Map<string, Buffer>(
    Object.entries(fs.files ?? {}).map(([k, v]) => [
      k,
      typeof v === "string" ? Buffer.from(v, "utf8") : v,
    ]),
  );

  const client = {
    connect: vi.fn(async () => undefined),
    exists: vi.fn(async (remotePath: string): Promise<false | string> => {
      if (dirs.has(remotePath)) return "d";
      if (files.has(remotePath)) return "-";
      return false;
    }),
    list: vi.fn(async (remoteDirPath: string): Promise<SftpFileEntry[]> => {
      const entries = dirs.get(remoteDirPath);
      if (!entries) {
        throw new Error(`ENOENT: ${remoteDirPath}`);
      }
      return entries;
    }),
    get: vi.fn(async (remoteFilePath: string): Promise<Buffer> => {
      const content = files.get(remoteFilePath);
      if (!content) {
        throw new Error(`ENOENT: ${remoteFilePath}`);
      }
      return content;
    }),
    mkdir: vi.fn(async (remoteDirPath: string) => {
      if (!dirs.has(remoteDirPath)) {
        dirs.set(remoteDirPath, []);
      }
      return remoteDirPath;
    }),
    rename: vi.fn(async (fromPath: string, toPath: string) => {
      const data = files.get(fromPath);
      if (data) {
        files.delete(fromPath);
        files.set(toPath, data);
      }
      return toPath;
    }),
    end: vi.fn(async () => true),
  } satisfies SftpClientLike;

  return { client, dirs, files };
}

describe("resolveSftpConnectConfig", () => {
  it("does not inherit global SFTP_HOST_KEY_FINGERPRINT for a different community host", async () => {
    const digestB64 = createHash("sha256")
      .update("primary-host-key")
      .digest("base64")
      .replace(/=+$/, "");
    const primaryFp = `SHA256:${digestB64}`;

    // Primary host matching SFTP_HOST inherits global fingerprint
    const primaryCfg = await resolveSftpConnectConfig(
      {
        host: "198.51.100.10",
        username: "warfork",
        password: "pw",
        hostKeyFingerprint: primaryFp,
        strictHostKey: true,
      },
      { host: "198.51.100.10", sftpHostKeyFingerprint: null },
    );
    expect(primaryCfg.hostVerifier).toBeTypeOf("function");

    // Different community host without per-server fingerprint MUST NOT inherit primaryFp
    await expect(
      resolveSftpConnectConfig(
        {
          host: "198.51.100.10",
          username: "warfork",
          password: "pw",
          hostKeyFingerprint: primaryFp,
          strictHostKey: true,
        },
        { host: "203.0.113.55", sftpHostKeyFingerprint: null },
      ),
    ).rejects.toThrow(/fingerprint is required/i);
  });

  it("falls back automatically to SFTP_PASSWORD when private key path is unreadable", async () => {
    const { logger, entries } = createTestLogger();
    const config = await resolveSftpConnectConfig(
      {
        host: "198.51.100.10",
        port: 2222,
        username: "root",
        privateKeyPath: "/nonexistent/path/to/id_ed25519",
        password: "fallback-password",
        strictHostKey: false,
      },
      undefined,
      logger,
    );

    expect(config).toEqual({
      host: "198.51.100.10",
      port: 2222,
      username: "root",
      password: "fallback-password",
    });
    expect(
      entries.some(
        (e) => e.event === "sftp_private_key_fallback_to_password",
      ),
    ).toBe(true);
  });
  it("prefers each server's own host over global SFTP_HOST across multiple servers", async () => {
    const authWithGlobalHost = {
      host: "198.51.100.1",
      port: 22,
      username: "warfork",
      password: "shared-password",
      strictHostKey: false,
    };

    const euConfig = await resolveSftpConnectConfig(authWithGlobalHost, {
      host: "203.0.113.10",
    });
    const naConfig = await resolveSftpConnectConfig(authWithGlobalHost, {
      host: "203.0.113.20",
    });

    expect(euConfig.host).toBe("203.0.113.10");
    expect(naConfig.host).toBe("203.0.113.20");
    expect(resolveSftpHost(authWithGlobalHost, "203.0.113.20")).toBe(
      "203.0.113.20",
    );
  });

  it("falls back to global SFTP_HOST when server.host is empty or a placeholder", async () => {
    const auth = {
      host: "198.51.100.1",
      port: 22,
      username: "warfork",
      password: "test-password",
    };

    expect(resolveSftpHost(auth, "")).toBe("198.51.100.1");
    expect(resolveSftpHost(auth, "your.gameserver.ip")).toBe("198.51.100.1");
    expect(resolveSftpHost({ username: "warfork" }, "your.gameserver.ip")).toBeUndefined();
    expect(
      hasSftpConfig(
        { username: "warfork", password: "pw" },
        { host: "your.gameserver.ip" },
      ),
    ).toBe(false);
    expect(
      hasSftpConfig(
        { password: "pw" },
        { host: "203.0.113.30", sftpUsername: "wfuser" },
      ),
    ).toBe(true);
  });

  it("prefers per-server sftpPort and sftpUsername over .env defaults and falls back when null", async () => {
    const auth = {
      host: "198.51.100.1",
      port: 22,
      username: "root",
      password: "test-password",
      strictHostKey: false,
    };

    const overridden = await resolveSftpConnectConfig(auth, {
      host: "203.0.113.50",
      sftpPort: 2222,
      sftpUsername: "warfork",
    });
    expect(overridden).toEqual({
      host: "203.0.113.50",
      port: 2222,
      username: "warfork",
      password: "test-password",
    });

    const fallback = await resolveSftpConnectConfig(auth, {
      host: "203.0.113.51",
      sftpPort: null,
      sftpUsername: null,
    });
    expect(fallback).toEqual({
      host: "203.0.113.51",
      port: 22,
      username: "root",
      password: "test-password",
    });
  });
});

describe("pollServerSftp", () => {
  it("dryRun: true lists demos/server/ and matchlogs/ with zero writes, zero R2 uploads, and zero DB writes", async () => {
    const { logger } = createTestLogger();
    const demoEntries: SftpFileEntry[] = [
      { name: "2026-08-27_17-01_duel_wfdm2_a_vs_b.wfdz22", type: "-", size: 1000, modifyTime: 1000 },
      { name: "2026-08-27_17-02_duel_wfdm5_a_vs_b.wfdz22", type: "-", size: 1000, modifyTime: 2000 },
      { name: "2026-08-27_17-03_duel_wfdm6_a_vs_b.wfdz22", type: "-", size: 1000, modifyTime: 3000 },
      { name: "2026-08-27_17-04_duel_wfdm10_a_vs_b.wfdz22", type: "-", size: 1000, modifyTime: 4000 },
      { name: "2026-08-27_17-05_duel_wfdm11_a_vs_b.wfdz22", type: "-", size: 1000, modifyTime: 5000 },
      { name: "2026-08-27_17-06_duel_wfdm12_a_vs_b.wfdz22", type: "-", size: 1000, modifyTime: 6000 },
      { name: "readme.txt", type: "-", size: 50, modifyTime: 7000 },
    ];

    const { client } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/demos/server`]: demoEntries,
        [`${BASE_PATH}/matchlogs`]: [
          { name: "1787850600_duel_wfdm12_a4f9c2.json", type: "-", size: 1200, modifyTime: 6000 },
          { name: "1787851500_duel_wfdm2_b7e31d.json", type: "-", size: 1200, modifyTime: 6500 },
        ],
      },
    });

    const uploadDemoSpy = vi.fn(async () => "demos/duel/2026/08/should-not-upload.wfdz22");
    const r2Uploader: R2Uploader = {
      enabled: true,
      uploadDemo: uploadDemoSpy,
    };
    const ingestMatchSpy = vi.fn();

    const summary = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: true,
      archiveProcessed: true,
      r2Uploader,
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: ingestMatchSpy,
      findExistingMatchUuidsFn: async () =>
        new Set(["1787850600_duel_wfdm12_a4f9c2"]),
      logger,
    });

    expect(summary.dryRun).toBe(true);
    expect(summary.demosFound).toBe(6);
    expect(summary.latestDemos).toEqual([
      "2026-08-27_17-06_duel_wfdm12_a_vs_b.wfdz22",
      "2026-08-27_17-05_duel_wfdm11_a_vs_b.wfdz22",
      "2026-08-27_17-04_duel_wfdm10_a_vs_b.wfdz22",
      "2026-08-27_17-03_duel_wfdm6_a_vs_b.wfdz22",
      "2026-08-27_17-02_duel_wfdm5_a_vs_b.wfdz22",
    ]);
    expect(summary.matchlogsDirExists).toBe(true);
    expect(summary.totalJsonFiles).toBe(2);
    expect(summary.pendingJsonFiles).toEqual([
      "1787851500_duel_wfdm2_b7e31d.json",
    ]);

    // Strictly read-only guarantees
    expect(client.get).not.toHaveBeenCalled();
    expect(client.mkdir).not.toHaveBeenCalled();
    expect(client.rename).not.toHaveBeenCalled();
    expect(uploadDemoSpy).not.toHaveBeenCalled();
    expect(ingestMatchSpy).not.toHaveBeenCalled();
    expect(client.end).toHaveBeenCalledTimes(1);
  });

  it("exits cleanly without throwing when matchlogs/ directory does not exist yet", async () => {
    const { logger, entries } = createTestLogger();
    const { client } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/demos/server`]: [
          {
            name: "2026-08-27_17-10_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9417.wfdz22",
            type: "-",
            size: 184320,
            modifyTime: 1_700_000_000_000,
          },
        ],
      },
    });

    const summary = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: true,
      r2Uploader: createR2Uploader({}, { logger }),
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      logger,
    });

    expect(summary.matchlogsDirExists).toBe(false);
    expect(summary.demosFound).toBe(1);
    expect(summary.ingested).toBe(0);
    expect(summary.errors).toBe(0);
    expect(entries.some((e) => e.event === "matchlogs_dir_missing")).toBe(true);
    expect(client.end).toHaveBeenCalledTimes(1);
  });

  it("logs and skips invalid JSON and invalid schema files without blocking subsequent valid files", async () => {
    const { logger, entries } = createTestLogger();
    const nowMs = 1_787_851_200_000;
    const validMatch = createValidMatchLog({ demoFilename: null });

    const { client } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/demos/server`]: [],
        [`${BASE_PATH}/matchlogs`]: [
          { name: "1787850100_broken_syntax.json", type: "-", size: 12, modifyTime: nowMs - 60_000 },
          { name: "1787850200_bad_schema.json", type: "-", size: 30, modifyTime: nowMs - 60_000 },
          { name: "1787850600_duel_wfdm12_a4f9c2.json", type: "-", size: 900, modifyTime: nowMs - 60_000 },
        ],
      },
      files: {
        [`${BASE_PATH}/matchlogs/1787850100_broken_syntax.json`]: "{not-json",
        [`${BASE_PATH}/matchlogs/1787850200_bad_schema.json`]: JSON.stringify({
          schemaVersion: 99,
          matchUuid: "bad",
        }),
        [`${BASE_PATH}/matchlogs/1787850600_duel_wfdm12_a4f9c2.json`]:
          JSON.stringify(validMatch),
      },
    });

    const ingestMatchSpy = vi.fn(
      async (): Promise<IngestMatchResult> => ({
        status: "ingested",
        matchUuid: validMatch.matchUuid,
        matchId: 42,
        isRanked: true,
        unrankedReason: null,
        winnerTeam: 0,
        demoFilename: null,
        ratingResult: null,
      }),
    );

    const summary = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: true,
      r2Uploader: createR2Uploader({}, { logger }),
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: ingestMatchSpy,
      findExistingMatchUuidsFn: async () => new Set(),
      logger,
      now: () => nowMs,
    });

    expect(summary.invalid).toBe(2);
    expect(summary.ingested).toBe(1);
    expect(summary.archived).toBe(1);
    expect(summary.errors).toBe(0);
    expect(ingestMatchSpy).toHaveBeenCalledTimes(1);
    expect(
      entries.filter((e) => e.event === "sftp_invalid_match_log"),
    ).toHaveLength(2);
    expect(client.rename).toHaveBeenCalledWith(
      `${BASE_PATH}/matchlogs/1787850600_duel_wfdm12_a4f9c2.json`,
      `${BASE_PATH}/matchlogs/processed/1787850600_duel_wfdm12_a4f9c2.json`,
    );
  });

  it("passes matchUuid to uploadDemo for neutral R2 keys only when participant/filename requires privacy", async () => {
    const validMatch = createValidMatchLog();
    const demoFilename = validMatch.demoFilename!;
    const demoPayload = Buffer.from("moderated-demo-bytes");
    const nowMs = Date.parse("2026-08-27T17:21:00Z");

    const { client } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/demos/server`]: [
          {
            name: demoFilename,
            type: "-",
            size: demoPayload.byteLength,
            modifyTime: nowMs - 20_000,
          },
        ],
        [`${BASE_PATH}/matchlogs`]: [
          {
            name: `${validMatch.matchUuid}.json`,
            type: "-",
            size: 1200,
            modifyTime: nowMs - 15_000,
          },
        ],
      },
      files: {
        [`${BASE_PATH}/matchlogs/${validMatch.matchUuid}.json`]:
          JSON.stringify(validMatch),
        [`${BASE_PATH}/demos/server/${demoFilename}`]: demoPayload,
      },
    });

    const uploadDemoSpy = vi.fn(
      async () => `demos/duel/2026/08/${validMatch.matchUuid}.wfdz22`,
    );
    const r2Uploader: R2Uploader = {
      enabled: true,
      uploadDemo: uploadDemoSpy,
    };

    const ingestMatchSpy = vi.fn(
      async (): Promise<IngestMatchResult> => ({
        status: "ingested",
        matchUuid: validMatch.matchUuid,
        matchId: 43,
        isRanked: true,
        unrankedReason: null,
        winnerTeam: 0,
        demoFilename,
        ratingResult: null,
      }),
    );

    const summary = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: false,
      r2Uploader,
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      findExistingMatchUuidsFn: async () => new Set(),
      ingestMatchFn: ingestMatchSpy as unknown as typeof import("../src/ingest/processor.js").ingestMatch,
      shouldUseNeutralDemoKeyFn: async () => true,
      now: () => nowMs,
    });

    expect(summary.ingested).toBe(1);
    expect(uploadDemoSpy).toHaveBeenCalledWith({
      gametype: "duel",
      startedAt: validMatch.startedAt,
      demoFilename,
      serverSlug: SAMPLE_SERVER.slug,
      matchUuid: validMatch.matchUuid,
      body: demoPayload,
    });
  });

  it("defers ingestion safely when matched demo was modified less than 15 seconds ago", async () => {
    const { logger, entries } = createTestLogger();
    const nowMs = 1_787_851_200_000;
    const demoFilename =
      "2026-08-27_17-10_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9417.wfdz22";
    const validMatch = createValidMatchLog({ demoFilename });

    const { client } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/demos/server`]: [
          {
            name: demoFilename,
            type: "-",
            size: 184320,
            modifyTime: nowMs - 5_000, // Only 5 seconds old (< 15s threshold)
          },
        ],
        [`${BASE_PATH}/matchlogs`]: [
          {
            name: "1787850600_duel_wfdm12_a4f9c2.json",
            type: "-",
            size: 1200,
            modifyTime: nowMs - 5_000,
          },
        ],
      },
      files: {
        [`${BASE_PATH}/matchlogs/1787850600_duel_wfdm12_a4f9c2.json`]:
          JSON.stringify(validMatch),
        [`${BASE_PATH}/demos/server/${demoFilename}`]: Buffer.from("partial"),
      },
    });

    const uploadDemoSpy = vi.fn(async () => "demos/duel/2026/08/should-not-run");
    const r2Uploader: R2Uploader = {
      enabled: true,
      uploadDemo: uploadDemoSpy,
    };
    const ingestMatchSpy = vi.fn();

    const summary = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: true,
      r2Uploader,
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: ingestMatchSpy,
      findExistingMatchUuidsFn: async () => new Set(),
      logger,
      now: () => nowMs,
    });

    expect(summary.deferred).toBe(1);
    expect(summary.ingested).toBe(0);
    expect(summary.archived).toBe(0);
    expect(uploadDemoSpy).not.toHaveBeenCalled();
    expect(ingestMatchSpy).not.toHaveBeenCalled();
    expect(client.rename).not.toHaveBeenCalled();
    expect(
      entries.some((e) => e.event === "sftp_demo_unstable_deferring"),
    ).toBe(true);
  });

  it("uploads stable demo to R2, ingests match, archives JSON to matchlogs/processed/, and never deletes .wfdz22 demos", async () => {
    const { logger } = createTestLogger();
    const nowMs = 1_787_851_200_000;
    const demoFilename =
      "2026-08-27_17-10_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9417.wfdz22";
    const demoPayload = Buffer.from("complete-wfdz22-demo-bytes");
    const validMatch = createValidMatchLog({ demoFilename: null });

    const { client, files } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/demos/server`]: [
          {
            name: demoFilename,
            type: "-",
            size: demoPayload.byteLength,
            modifyTime: nowMs - 30_000, // 30s old (>= 15s threshold)
          },
        ],
        [`${BASE_PATH}/matchlogs`]: [
          {
            name: "1787850600_duel_wfdm12_a4f9c2.json",
            type: "-",
            size: 1200,
            modifyTime: nowMs - 30_000,
          },
        ],
      },
      files: {
        [`${BASE_PATH}/matchlogs/1787850600_duel_wfdm12_a4f9c2.json`]:
          JSON.stringify(validMatch),
        [`${BASE_PATH}/demos/server/${demoFilename}`]: demoPayload,
      },
    });

    const expectedKey = `demos/duel/2026/08/${demoFilename}`;
    const uploadDemoSpy = vi.fn(async () => expectedKey);
    const r2Uploader: R2Uploader = {
      enabled: true,
      uploadDemo: uploadDemoSpy,
    };

    const ingestMatchSpy = vi.fn(
      async (_db, _payload, opts): Promise<IngestMatchResult> => ({
        status: "ingested",
        matchUuid: validMatch.matchUuid,
        matchId: 101,
        isRanked: true,
        unrankedReason: null,
        winnerTeam: 0,
        demoFilename: opts?.demoFilename ?? null,
        ratingResult: null,
      }),
    );

    const summary = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: true,
      r2Uploader,
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: ingestMatchSpy,
      findExistingMatchUuidsFn: async () => new Set(),
      logger,
      now: () => nowMs,
    });

    expect(summary.ingested).toBe(1);
    expect(summary.demosUploaded).toBe(1);
    expect(summary.archived).toBe(1);
    expect(summary.errors).toBe(0);

    expect(uploadDemoSpy).toHaveBeenCalledTimes(1);
    expect(uploadDemoSpy).toHaveBeenCalledWith({
      gametype: "duel",
      startedAt: validMatch.startedAt,
      demoFilename,
      serverSlug: SAMPLE_SERVER.slug,
      body: demoPayload,
    });

    expect(ingestMatchSpy).toHaveBeenCalledTimes(1);
    expect(ingestMatchSpy).toHaveBeenCalledWith(
      null,
      validMatch,
      expect.objectContaining({
        demoFilename,
        demoSizeBytes: demoPayload.byteLength,
        demoR2Key: expectedKey,
      }),
    );

    expect(client.mkdir).toHaveBeenCalledWith(
      `${BASE_PATH}/matchlogs/processed`,
      true,
    );
    expect(client.rename).toHaveBeenCalledWith(
      `${BASE_PATH}/matchlogs/1787850600_duel_wfdm12_a4f9c2.json`,
      `${BASE_PATH}/matchlogs/processed/1787850600_duel_wfdm12_a4f9c2.json`,
    );

    // JSON was moved to processed/, while .wfdz22 demo remains completely intact
    expect(
      files.has(`${BASE_PATH}/matchlogs/1787850600_duel_wfdm12_a4f9c2.json`),
    ).toBe(false);
    expect(
      files.has(
        `${BASE_PATH}/matchlogs/processed/1787850600_duel_wfdm12_a4f9c2.json`,
      ),
    ).toBe(true);
    expect(files.has(`${BASE_PATH}/demos/server/${demoFilename}`)).toBe(true);
    expect(client.end).toHaveBeenCalledTimes(1);
  });

  it("ingests with demoR2Key=null without downloading .wfdz22 bytes when R2 is disabled", async () => {
    const { logger, entries } = createTestLogger();
    const nowMs = 1_787_851_200_000;
    const demoFilename =
      "2026-08-27_17-10_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9417.wfdz22";
    const validMatch = createValidMatchLog({ demoFilename });

    const { client } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/demos/server`]: [
          {
            name: demoFilename,
            type: "-",
            size: 184320,
            modifyTime: nowMs - 30_000,
          },
        ],
        [`${BASE_PATH}/matchlogs`]: [
          {
            name: "1787850600_duel_wfdm12_a4f9c2.json",
            type: "-",
            size: 1200,
            modifyTime: nowMs - 30_000,
          },
        ],
      },
      files: {
        [`${BASE_PATH}/matchlogs/1787850600_duel_wfdm12_a4f9c2.json`]:
          JSON.stringify(validMatch),
      },
    });

    const ingestMatchSpy = vi.fn(
      async (_db, _payload, opts): Promise<IngestMatchResult> => ({
        status: "ingested",
        matchUuid: validMatch.matchUuid,
        matchId: 102,
        isRanked: true,
        unrankedReason: null,
        winnerTeam: 0,
        demoFilename: opts?.demoFilename ?? null,
        ratingResult: null,
      }),
    );

    const summary = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: false,
      r2Uploader: createR2Uploader({}, { logger }),
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: ingestMatchSpy,
      findExistingMatchUuidsFn: async () => new Set(),
      logger,
      now: () => nowMs,
    });

    expect(summary.ingested).toBe(1);
    expect(summary.demosUploaded).toBe(0);
    expect(summary.archived).toBe(0);
    expect(client.get).toHaveBeenCalledTimes(1); // Only JSON downloaded, not demo
    expect(client.rename).not.toHaveBeenCalled();
    expect(ingestMatchSpy).toHaveBeenCalledWith(
      null,
      validMatch,
      expect.objectContaining({
        demoFilename,
        demoSizeBytes: 184320,
        demoR2Key: null,
      }),
    );
    expect(
      entries.some((e) => e.event === "r2_disabled_skipping_upload"),
    ).toBe(true);
  });

  it("defers ingestion when no demo matches yet and JSON is within the 45s postmatch flush grace window", async () => {
    const { logger, entries } = createTestLogger();
    const nowMs = 1_787_851_200_000;
    const validMatch = createValidMatchLog({ demoFilename: null });

    const { client } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/demos/server`]: [],
        [`${BASE_PATH}/matchlogs`]: [
          {
            name: "1787850600_duel_wfdm12_a4f9c2.json",
            type: "-",
            size: 1200,
            modifyTime: nowMs - 5_000, // 5s old (< 45s grace window)
          },
        ],
      },
      files: {
        [`${BASE_PATH}/matchlogs/1787850600_duel_wfdm12_a4f9c2.json`]:
          JSON.stringify(validMatch),
      },
    });

    const ingestMatchSpy = vi.fn();

    const summary = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: true,
      r2Uploader: createR2Uploader({}, { logger }),
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: ingestMatchSpy,
      findExistingMatchUuidsFn: async () => new Set(),
      logger,
      now: () => nowMs,
    });

    expect(summary.deferred).toBe(1);
    expect(summary.ingested).toBe(0);
    expect(summary.archived).toBe(0);
    expect(ingestMatchSpy).not.toHaveBeenCalled();
    expect(client.rename).not.toHaveBeenCalled();
    expect(
      entries.some((e) => e.event === "sftp_demo_missing_deferring"),
    ).toBe(true);
  });

  it("ingests with demoFilename=null once the 45s missing-demo grace window has elapsed", async () => {
    const { logger } = createTestLogger();
    const nowMs = 1_787_851_200_000;
    const validMatch = createValidMatchLog({ demoFilename: null });

    const { client } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/demos/server`]: [],
        [`${BASE_PATH}/matchlogs`]: [
          {
            name: "1787850600_duel_wfdm12_a4f9c2.json",
            type: "-",
            size: 1200,
            modifyTime: nowMs - 60_000, // 60s old (>= 45s grace window)
          },
        ],
      },
      files: {
        [`${BASE_PATH}/matchlogs/1787850600_duel_wfdm12_a4f9c2.json`]:
          JSON.stringify(validMatch),
      },
    });

    const ingestMatchSpy = vi.fn(
      async (): Promise<IngestMatchResult> => ({
        status: "ingested",
        matchUuid: validMatch.matchUuid,
        matchId: 103,
        isRanked: true,
        unrankedReason: null,
        winnerTeam: 0,
        demoFilename: null,
        ratingResult: null,
      }),
    );

    const summary = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: true,
      r2Uploader: createR2Uploader({}, { logger }),
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: ingestMatchSpy,
      findExistingMatchUuidsFn: async () => new Set(),
      logger,
      now: () => nowMs,
    });

    expect(summary.deferred).toBe(0);
    expect(summary.ingested).toBe(1);
    expect(summary.archived).toBe(1);
    expect(ingestMatchSpy).toHaveBeenCalledWith(
      null,
      validMatch,
      expect.objectContaining({
        demoFilename: null,
        demoSizeBytes: null,
        demoR2Key: null,
      }),
    );
  });

  it("enforces SSH host-key pinning and disables password fallback when strict mode is enabled", async () => {
    const rawKey = Buffer.from("ssh-ed25519-test-host-key-material");
    const sha256Hex = createHash("sha256").update(rawKey).digest("hex");
    const sha256B64 = createHash("sha256")
      .update(rawKey)
      .digest("base64")
      .replace(/=+$/, "");
    const pinned = `SHA256:${sha256B64}`;

    const verifier = createHostKeyVerifier(pinned);
    expect(verifier(sha256Hex)).toBe(true);
    expect(verifier(pinned)).toBe(true);
    expect(verifier("0".repeat(64))).toBe(false);
    expect(verifier("not-a-digest")).toBe(false);

    await expect(
      resolveSftpConnectConfig(
        {
          host: "198.51.100.10",
          username: "warfork",
          privateKeyPath: "/nonexistent/key",
          password: "pw",
          strictHostKey: true,
          allowPasswordAuth: false,
        },
        undefined,
      ),
    ).rejects.toThrow(/host key fingerprint is required/i);

    await expect(
      resolveSftpConnectConfig(
        {
          host: "198.51.100.10",
          username: "warfork",
          privateKeyPath: "/nonexistent/key",
          password: "pw",
          hostKeyFingerprint: pinned,
          strictHostKey: true,
          allowPasswordAuth: false,
        },
        undefined,
      ),
    ).rejects.toThrow(/password auth disabled/i);
  });

  it("rejects and quarantines cross-server serverSlug mismatches, future timestamps, oversized files, and traversal names", async () => {
    const { logger, entries } = createTestLogger();
    const nowMs = 1_787_851_200_000;
    const spoofedServerMatch = createValidMatchLog({
      matchUuid: "1787850600_duel_wfdm12_spoof1",
      serverSlug: "na-east-1", // Mismatches SAMPLE_SERVER.slug ("eu-duel-1")
      demoFilename: null,
    });
    const futureMatch = createValidMatchLog({
      matchUuid: "1787850600_duel_wfdm12_futur1",
      startedAt: new Date(nowMs + 3_600_000).toISOString(),
      endedAt: new Date(nowMs + 4_200_000).toISOString(),
      demoFilename: null,
    });

    const { client, files } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/demos/server`]: [],
        [`${BASE_PATH}/matchlogs`]: [
          { name: "../escape.json", type: "-", size: 100, modifyTime: nowMs - 60_000 },
          { name: "oversized.json", type: "-", size: MAX_MATCHLOG_BYTES + 1, modifyTime: nowMs - 60_000 },
          { name: "1787850600_duel_wfdm12_spoof1.json", type: "-", size: 1000, modifyTime: nowMs - 60_000 },
          { name: "1787850600_duel_wfdm12_futur1.json", type: "-", size: 1000, modifyTime: nowMs - 60_000 },
        ],
      },
      files: {
        [`${BASE_PATH}/matchlogs/oversized.json`]: "{}",
        [`${BASE_PATH}/matchlogs/1787850600_duel_wfdm12_spoof1.json`]:
          JSON.stringify(spoofedServerMatch),
        [`${BASE_PATH}/matchlogs/1787850600_duel_wfdm12_futur1.json`]:
          JSON.stringify(futureMatch),
      },
    });

    const ingestMatchSpy = vi.fn();
    const summary = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: true,
      r2Uploader: createR2Uploader({}, { logger }),
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: ingestMatchSpy,
      findExistingMatchUuidsFn: async () => new Set(),
      logger,
      now: () => nowMs,
    });

    expect(summary.ingested).toBe(0);
    expect(summary.invalid).toBe(3);
    expect(ingestMatchSpy).not.toHaveBeenCalled();
    expect(entries.some((e) => e.event === "sftp_server_slug_mismatch")).toBe(true);
    expect(entries.some((e) => e.event === "sftp_match_future_timestamp")).toBe(true);
    expect(files.has(`${BASE_PATH}/matchlogs/rejected/oversized.json`)).toBe(true);
    expect(files.has(`${BASE_PATH}/matchlogs/rejected/1787850600_duel_wfdm12_spoof1.json`)).toBe(true);
    expect(files.has(`${BASE_PATH}/matchlogs/rejected/1787850600_duel_wfdm12_futur1.json`)).toBe(true);
  });

  it("skips R2 upload when demo exceeds MAX_DEMO_BYTES", async () => {
    const { logger, entries } = createTestLogger();
    const nowMs = 1_787_851_200_000;
    const demoFilename =
      "2026-08-27_17-10_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9417.wfdz22";
    const validMatch = createValidMatchLog({ demoFilename: null });

    const { client } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/demos/server`]: [
          {
            name: demoFilename,
            type: "-",
            size: MAX_DEMO_BYTES + 1,
            modifyTime: nowMs - 30_000,
          },
        ],
        [`${BASE_PATH}/matchlogs`]: [
          {
            name: "1787850600_duel_wfdm12_a4f9c2.json",
            type: "-",
            size: 1000,
            modifyTime: nowMs - 30_000,
          },
        ],
      },
      files: {
        [`${BASE_PATH}/matchlogs/1787850600_duel_wfdm12_a4f9c2.json`]:
          JSON.stringify(validMatch),
      },
    });

    const uploadDemoSpy = vi.fn();
    const ingestMatchSpy = vi.fn(
      async (): Promise<IngestMatchResult> => ({
        status: "ingested",
        matchUuid: validMatch.matchUuid,
        matchId: 104,
        isRanked: true,
        unrankedReason: null,
        winnerTeam: 0,
        demoFilename,
        ratingResult: null,
      }),
    );

    const summary = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: false,
      r2Uploader: { enabled: true, uploadDemo: uploadDemoSpy },
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: ingestMatchSpy,
      findExistingMatchUuidsFn: async () => new Set(),
      logger,
      now: () => nowMs,
    });

    expect(summary.ingested).toBe(1);
    expect(summary.demosUploaded).toBe(0);
    expect(uploadDemoSpy).not.toHaveBeenCalled();
    expect(entries.some((e) => e.event === "sftp_demo_oversized_skipping_upload")).toBe(true);
  });

  it("backfills a demo onto an already-ingested match missing demo_filename and archives after upload", async () => {
    const { logger, entries } = createTestLogger();
    const nowMs = 1_787_851_200_000;
    const demoFilename =
      "2026-08-27_17-10_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9417.wfdz22";
    const validMatch = createValidMatchLog({ demoFilename: null });

    const { client, files } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/demos/server`]: [
          {
            name: demoFilename,
            type: "-",
            size: 4096,
            modifyTime: nowMs - 1_000, // unstable initially
          },
        ],
        [`${BASE_PATH}/matchlogs`]: [
          {
            name: "1787850600_duel_wfdm12_a4f9c2.json",
            type: "-",
            size: 1000,
            modifyTime: nowMs - 5_000,
          },
        ],
      },
      files: {
        [`${BASE_PATH}/matchlogs/1787850600_duel_wfdm12_a4f9c2.json`]:
          JSON.stringify(validMatch),
        [`${BASE_PATH}/demos/server/${demoFilename}`]: Buffer.from("demo-bytes"),
      },
    });

    const ingestMatchSpy = vi.fn();
    const attachMatchDemoSpy = vi.fn(async () => {});
    const uploadDemoSpy = vi.fn(async () => "demos/duel/2026/08/auto9417.wfdz22");

    // Poll 1: demo still unstable -> deferred without archiving
    const poll1 = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: true,
      r2Uploader: { enabled: true, uploadDemo: uploadDemoSpy },
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: ingestMatchSpy,
      findExistingMatchesFn: async () =>
        new Map([
          [
            validMatch.matchUuid,
            { matchUuid: validMatch.matchUuid, matchId: 42, hasDemo: false },
          ],
        ]),
      attachMatchDemoFn: attachMatchDemoSpy,
      logger,
      now: () => nowMs,
      minDemoStableAgeMs: 10_000,
    });

    expect(poll1.deferred).toBe(1);
    expect(poll1.archived).toBe(0);
    expect(attachMatchDemoSpy).not.toHaveBeenCalled();

    // Poll 2: demo is now stable -> backfills onto matchId=42 and archives JSON
    const poll2 = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: true,
      r2Uploader: { enabled: true, uploadDemo: uploadDemoSpy },
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: ingestMatchSpy,
      findExistingMatchesFn: async () =>
        new Map([
          [
            validMatch.matchUuid,
            { matchUuid: validMatch.matchUuid, matchId: 42, hasDemo: false },
          ],
        ]),
      attachMatchDemoFn: attachMatchDemoSpy,
      logger,
      now: () => nowMs + 15_000,
      minDemoStableAgeMs: 10_000,
    });

    expect(poll2.ingested).toBe(0);
    expect(poll2.skippedDuplicates).toBe(1);
    expect(poll2.demosUploaded).toBe(1);
    expect(poll2.archived).toBe(1);
    expect(ingestMatchSpy).not.toHaveBeenCalled();
    expect(attachMatchDemoSpy).toHaveBeenCalledWith(
      42,
      {
        demoFilename,
        demoSizeBytes: 10,
        demoR2Key: "demos/duel/2026/08/auto9417.wfdz22",
      },
      SAMPLE_SERVER.id,
    );
    expect(entries.some((e) => e.event === "sftp_match_demo_backfilled")).toBe(true);
    expect(files.has(`${BASE_PATH}/matchlogs/processed/1787850600_duel_wfdm12_a4f9c2.json`)).toBe(true);
  });

  it("archives an already-ingested match missing demo after grace period expires", async () => {
    const { logger, entries } = createTestLogger();
    const nowMs = 1_787_851_200_000;
    const validMatch = createValidMatchLog({ demoFilename: null });

    const { client, files } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/demos/server`]: [],
        [`${BASE_PATH}/matchlogs`]: [
          {
            name: "1787850600_duel_wfdm12_a4f9c2.json",
            type: "-",
            size: 1000,
            modifyTime: nowMs - 120_000,
          },
        ],
      },
      files: {
        [`${BASE_PATH}/matchlogs/1787850600_duel_wfdm12_a4f9c2.json`]:
          JSON.stringify(validMatch),
      },
    });

    const ingestMatchSpy = vi.fn();
    const attachMatchDemoSpy = vi.fn();

    const summary = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: true,
      r2Uploader: createR2Uploader({}, { logger }),
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: ingestMatchSpy,
      findExistingMatchesFn: async () =>
        new Map([
          [
            validMatch.matchUuid,
            { matchUuid: validMatch.matchUuid, matchId: 43, hasDemo: false },
          ],
        ]),
      attachMatchDemoFn: attachMatchDemoSpy,
      logger,
      now: () => nowMs,
      missingDemoGraceMs: 45_000,
    });

    expect(summary.skippedDuplicates).toBe(1);
    expect(summary.archived).toBe(1);
    expect(ingestMatchSpy).not.toHaveBeenCalled();
    expect(attachMatchDemoSpy).not.toHaveBeenCalled();
    expect(entries.some((e) => e.event === "sftp_match_demo_backfill_expired")).toBe(true);
    expect(files.has(`${BASE_PATH}/matchlogs/processed/1787850600_duel_wfdm12_a4f9c2.json`)).toBe(true);
  });

  it("ingests bot matches as unranked without uploading bot demos and archives JSON to processed/ (M8)", async () => {
    const { logger, entries } = createTestLogger();
    const nowMs = 1_787_851_200_000;
    const demoFilename =
      "2026-08-27_17-10_duel_wfdm12_ESCAPE_twinks_vs_BOT_Fraggle_auto9417.wfdz22";
    const botMatch = createValidMatchLog({ demoFilename });
    botMatch.teams[1]!.players[0]!.isBot = true;
    botMatch.teams[1]!.players[0]!.steamId = null;

    const { client, files } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/demos/server`]: [
          {
            name: demoFilename,
            type: "-",
            size: 184320,
            modifyTime: nowMs - 30_000,
          },
        ],
        [`${BASE_PATH}/matchlogs`]: [
          {
            name: "1787850600_duel_wfdm12_a4f9c2.json",
            type: "-",
            size: 1200,
            modifyTime: nowMs - 2_000,
          },
        ],
      },
      files: {
        [`${BASE_PATH}/matchlogs/1787850600_duel_wfdm12_a4f9c2.json`]:
          JSON.stringify(botMatch),
        [`${BASE_PATH}/demos/server/${demoFilename}`]: Buffer.from("bot-demo"),
      },
    });

    const uploadDemoSpy = vi.fn(async () => "demos/duel/2026/08/should-not-upload.wfdz22");
    const ingestMatchSpy = vi.fn(async () => ({
      status: "ingested" as const,
      matchUuid: botMatch.matchUuid,
      matchId: 77,
      region: "eu-west",
      mapName: "wfdm12",
      isRanked: false,
      unrankedReason: "bot_present" as const,
      winnerTeam: 0,
      demoFilename: null,
      ratingResult: null,
      mapRatingResult: null,
    }));

    const summary = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: true,
      r2Uploader: { enabled: true, uploadDemo: uploadDemoSpy },
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: ingestMatchSpy,
      findExistingMatchUuidsFn: async () => new Set(),
      logger,
      now: () => nowMs,
    });

    expect(summary.skippedBots).toBe(0);
    expect(summary.ingested).toBe(1);
    expect(summary.demosUploaded).toBe(0);
    expect(summary.archived).toBe(1);
    expect(summary.deferred).toBe(0);
    expect(uploadDemoSpy).not.toHaveBeenCalled();
    expect(ingestMatchSpy).toHaveBeenCalledTimes(1);
    expect(entries.some((e) => e.event === "sftp_match_ingested")).toBe(true);
    expect(
      files.has(`${BASE_PATH}/matchlogs/processed/1787850600_duel_wfdm12_a4f9c2.json`),
    ).toBe(true);
  });

  it("quarantines persistently failing files after maxProcessingRetries even when archiveProcessed=false (M4, M5)", async () => {
    const { logger, entries } = createTestLogger();
    const nowMs = 1_787_851_200_000;
    const matchLog = createValidMatchLog({
      matchUuid: "1787850600_duel_wfdm12_retry1",
      demoFilename: null,
    });

    const { client, files } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/demos/server`]: [],
        [`${BASE_PATH}/matchlogs`]: [
          {
            name: "1787850600_duel_wfdm12_retry1.json",
            type: "-",
            size: 1200,
            modifyTime: nowMs - 120_000,
          },
        ],
      },
      files: {
        [`${BASE_PATH}/matchlogs/1787850600_duel_wfdm12_retry1.json`]:
          JSON.stringify(matchLog),
      },
    });

    const failureCounts = new Map<string, number>();
    const failingIngest = vi.fn(async () => {
      throw new Error("Simulated persistent DB failure");
    });

    // Poll 1: fails (attempt 1 of 2), not yet quarantined
    const first = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: false,
      r2Uploader: { enabled: false, uploadDemo: vi.fn(async () => null) },
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: failingIngest,
      findExistingMatchesFn: async () => new Map(),
      maxProcessingRetries: 2,
      failureCounts,
      logger,
      now: () => nowMs,
    });
    expect(first.errors).toBe(1);
    expect(files.has(`${BASE_PATH}/matchlogs/rejected/1787850600_duel_wfdm12_retry1.json`)).toBe(false);

    // Poll 2: fails (attempt 2 of 2) -> quarantined to rejected/ even though archiveProcessed=false
    const second = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: false,
      r2Uploader: { enabled: false, uploadDemo: vi.fn(async () => null) },
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: failingIngest,
      findExistingMatchesFn: async () => new Map(),
      maxProcessingRetries: 2,
      failureCounts,
      logger,
      now: () => nowMs,
    });
    expect(second.errors).toBe(1);
    expect(files.has(`${BASE_PATH}/matchlogs/rejected/1787850600_duel_wfdm12_retry1.json`)).toBe(true);
    expect(entries.some((e) => e.event === "sftp_match_quarantined_after_retries")).toBe(true);
  });

  it("filters known complete matches before MAX_FILES_PER_POLL cap so new matches are never starved when archiveProcessed=false (M5, M6)", async () => {
    const { logger } = createTestLogger();
    const nowMs = 1_787_851_200_000;
    const matchEntries = [];
    const fileMap: Record<string, string | Buffer> = {};
    const existingSet = new Set<string>();

    // Create 105 older already-ingested files
    for (let i = 0; i < 105; i++) {
      const uuid = `1787800${String(i).padStart(3, "0")}_duel_wfdm12_old${String(i).padStart(3, "0")}`;
      const name = `${uuid}.json`;
      existingSet.add(uuid);
      matchEntries.push({
        name,
        type: "-",
        size: 500,
        modifyTime: nowMs - 600_000 + i * 1000,
      });
      fileMap[`${BASE_PATH}/matchlogs/${name}`] = "{}";
    }

    // Add 1 brand-new pending match at the end
    const newUuid = "1787850600_duel_wfdm12_newest";
    const newMatch = createValidMatchLog({
      matchUuid: newUuid,
      demoFilename: null,
    });
    matchEntries.push({
      name: `${newUuid}.json`,
      type: "-",
      size: 1200,
      modifyTime: nowMs - 120_000,
    });
    fileMap[`${BASE_PATH}/matchlogs/${newUuid}.json`] = JSON.stringify(newMatch);

    const { client } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/demos/server`]: [],
        [`${BASE_PATH}/matchlogs`]: matchEntries,
      },
      files: fileMap,
    });

    let receivedServerId: number | undefined;
    const ingestSpy = vi.fn(async () => ({
      status: "ingested" as const,
      matchUuid: newUuid,
      matchId: 999,
      region: "eu-west",
      mapName: "wfdm12",
      isRanked: true,
      unrankedReason: null,
      winnerTeam: 0,
      demoFilename: null,
      ratingResult: null,
      mapRatingResult: null,
    }));

    const summary = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: false,
      r2Uploader: { enabled: false, uploadDemo: vi.fn(async () => null) },
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: ingestSpy,
      findExistingMatchUuidsFn: async (uuids, serverId) => {
        receivedServerId = serverId;
        return new Set(uuids.filter((u) => existingSet.has(u)));
      },
      logger,
      now: () => nowMs,
    });

    expect(receivedServerId).toBe(SAMPLE_SERVER.id);
    expect(summary.skippedDuplicates).toBe(105);
    expect(summary.ingested).toBe(1);
    expect(ingestSpy).toHaveBeenCalledTimes(1);
  });

  it("buildSsh2ConnectOptions applies keepalive and readyTimeout defaults while honoring explicit overrides", () => {
    const defaults = buildSsh2ConnectOptions({
      host: "198.51.100.10",
      port: 22,
      username: "warfork",
      password: "pw",
    });
    expect(defaults.readyTimeout).toBe(SFTP_READY_TIMEOUT_MS);
    expect(defaults.keepaliveInterval).toBe(SFTP_KEEPALIVE_INTERVAL_MS);
    expect(defaults.keepaliveCountMax).toBe(SFTP_KEEPALIVE_COUNT_MAX);

    const overridden = buildSsh2ConnectOptions({
      host: "198.51.100.10",
      port: 22,
      username: "warfork",
      password: "pw",
      readyTimeout: 5_000,
      keepaliveInterval: 2_500,
      keepaliveCountMax: 2,
    });
    expect(overridden.readyTimeout).toBe(5_000);
    expect(overridden.keepaliveInterval).toBe(2_500);
    expect(overridden.keepaliveCountMax).toBe(2);
  });

  it("enforces pollTimeoutMs deadline on a hung SFTP operation, calling destroy before end", async () => {
    const { logger, entries } = createTestLogger();
    const callOrder: string[] = [];

    const client: SftpClientLike = {
      connect: vi.fn(async () => undefined),
      exists: vi.fn(async () => "d" as const),
      list: vi.fn(() => new Promise<SftpFileEntry[]>(() => {})), // hangs forever
      get: vi.fn(async () => Buffer.alloc(0)),
      mkdir: vi.fn(async () => undefined),
      rename: vi.fn(async () => undefined),
      destroy: vi.fn(() => {
        callOrder.push("destroy");
      }),
      end: vi.fn(async () => {
        callOrder.push("end");
        return true;
      }),
    };

    await expect(
      pollServerSftp(null, SAMPLE_SERVER, {
        dryRun: false,
        archiveProcessed: true,
        r2Uploader: createR2Uploader({}, { logger }),
        sftpConfig: TEST_SFTP_CONFIG,
        createClient: () => client,
        pollTimeoutMs: 40,
        operationTimeoutMs: 5_000,
        logger,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SftpTimeoutError && err.code === "SFTP_TIMEOUT",
    );

    expect(callOrder).toEqual(["destroy", "end"]);
    expect(
      entries.some((e) => e.event === "sftp_server_poll_timeout"),
    ).toBe(true);
  });

  it("enforces operationTimeoutMs on a hung get() and aborts remaining files without continuing", async () => {
    const { logger, entries } = createTestLogger();
    const nowMs = 1_787_851_200_000;
    const callOrder: string[] = [];

    const { client } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/demos/server`]: [],
        [`${BASE_PATH}/matchlogs`]: [
          { name: "1787850100_first.json", type: "-", size: 100, modifyTime: nowMs - 60_000 },
          { name: "1787850200_second.json", type: "-", size: 100, modifyTime: nowMs - 60_000 },
        ],
      },
      files: {
        [`${BASE_PATH}/matchlogs/1787850200_second.json`]: JSON.stringify(
          createValidMatchLog({ matchUuid: "1787850200_second", demoFilename: null }),
        ),
      },
    });

    const getSpy = vi.fn((remotePath: string) => {
      if (remotePath.endsWith("1787850100_first.json")) {
        return new Promise<Buffer>(() => {}); // hangs forever
      }
      return client.get(remotePath);
    });
    const destroySpy = vi.fn(() => {
      callOrder.push("destroy");
    });
    const endSpy = vi.fn(async () => {
      callOrder.push("end");
      return true;
    });
    const ingestMatchSpy = vi.fn();

    const wrappedClient: SftpClientLike = {
      ...client,
      get: getSpy,
      destroy: destroySpy,
      end: endSpy,
    };

    await expect(
      pollServerSftp(null, SAMPLE_SERVER, {
        dryRun: false,
        archiveProcessed: true,
        r2Uploader: createR2Uploader({}, { logger }),
        sftpConfig: TEST_SFTP_CONFIG,
        createClient: () => wrappedClient,
        ingestMatchFn: ingestMatchSpy,
        findExistingMatchUuidsFn: async () => new Set(),
        pollTimeoutMs: 5_000,
        operationTimeoutMs: 40,
        logger,
        now: () => nowMs,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SftpTimeoutError && err.code === "SFTP_TIMEOUT",
    );

    expect(callOrder).toEqual(["destroy", "end"]);
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(ingestMatchSpy).not.toHaveBeenCalled();
    expect(
      entries.some((e) => e.event === "sftp_operation_timeout"),
    ).toBe(true);
  });

  it("aborts promptly when AbortSignal fires (SIGTERM), destroying and ending the SFTP client", async () => {
    const { logger } = createTestLogger();
    const abortController = new AbortController();
    const callOrder: string[] = [];

    const client: SftpClientLike = {
      connect: vi.fn(async () => undefined),
      exists: vi.fn(() => new Promise<false | string>(() => {})),
      list: vi.fn(async () => []),
      get: vi.fn(async () => Buffer.alloc(0)),
      mkdir: vi.fn(async () => undefined),
      rename: vi.fn(async () => undefined),
      destroy: vi.fn(() => {
        callOrder.push("destroy");
      }),
      end: vi.fn(async () => {
        callOrder.push("end");
        return true;
      }),
    };

    const pollPromise = pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: true,
      r2Uploader: createR2Uploader({}, { logger }),
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      pollTimeoutMs: 10_000,
      operationTimeoutMs: 10_000,
      signal: abortController.signal,
      logger,
    });

    setTimeout(() => abortController.abort(), 20);

    await expect(pollPromise).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SftpTimeoutError && err.code === "SFTP_ABORTED",
    );

    expect(callOrder).toEqual(["destroy", "end"]);
  });
});

describe("startIndependentSftpPoller", () => {
  it("polls servers independently so one hung server never blocks others, and stop() aborts promptly", async () => {
    const { logger, entries } = createTestLogger();
    const serverA: SftpServerTarget = {
      id: 1,
      slug: "eu-duel-1",
      host: "198.51.100.1",
      sftpBasePath: BASE_PATH,
    };
    const serverB: SftpServerTarget = {
      id: 2,
      slug: "na-east-duel-1",
      host: "198.51.100.2",
      sftpBasePath: BASE_PATH,
    };

    let serverAPolls = 0;
    let serverBPolls = 0;
    let serverAAborted = false;

    const poller = startIndependentSftpPoller({
      intervalMs: 40,
      fetchServers: async () => [serverA, serverB],
      pollServer: async (server, signal) => {
        if (server.id === serverA.id) {
          serverAPolls += 1;
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                serverAAborted = true;
                reject(new SftpTimeoutError("aborted", "SFTP_ABORTED"));
              },
              { once: true },
            );
          });
          return;
        }
        serverBPolls += 1;
      },
      logger,
      shutdownTimeoutMs: 500,
    });

    // Wait long enough for tick 1 and tick 2 to execute
    await new Promise((resolve) => setTimeout(resolve, 110));

    expect(serverAPolls).toBe(1);
    expect(serverBPolls).toBeGreaterThanOrEqual(2);
    expect(
      entries.some(
        (e) =>
          e.event === "sftp_server_poll_skipped" &&
          e.fields?.serverSlug === "eu-duel-1",
      ),
    ).toBe(true);

    const stopStart = Date.now();
    await poller.stop();
    const stopElapsedMs = Date.now() - stopStart;

    expect(serverAAborted).toBe(true);
    expect(stopElapsedMs).toBeLessThan(300);
  });

  it("defaults strictHostKey to true and rejects unpinned hosts when omitted", async () => {
    await expect(
      resolveSftpConnectConfig(
        {
          host: "198.51.100.10",
          username: "warfork",
          password: "secret",
        },
        { host: "198.51.100.10", sftpHostKeyFingerprint: null },
      ),
    ).rejects.toThrow(/fingerprint is required/i);
  });

  it("quarantines match logs older than maxMatchAgeMs", async () => {
    const { logger, entries } = createTestLogger();
    const nowMs = 1_787_851_200_000;
    const oldMatch = createValidMatchLog({
      startedAt: new Date(nowMs - 45 * 86_400_000 - 600_000).toISOString(),
      endedAt: new Date(nowMs - 45 * 86_400_000).toISOString(),
      demoFilename: null,
    });
    const { client, files } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/demos/server`]: [],
        [`${BASE_PATH}/matchlogs`]: [
          {
            name: "old_match.json",
            type: "-",
            size: 1000,
            modifyTime: nowMs - 60_000,
          },
        ],
      },
      files: {
        [`${BASE_PATH}/matchlogs/old_match.json`]: JSON.stringify(oldMatch),
      },
    });

    const summary = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: true,
      r2Uploader: { enabled: false, uploadDemo: vi.fn(async () => null) },
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: vi.fn(),
      findExistingMatchUuidsFn: async () => new Set(),
      logger,
      now: () => nowMs,
    });

    expect(summary.invalid).toBe(1);
    expect(files.has(`${BASE_PATH}/matchlogs/rejected/old_match.json`)).toBe(true);
    expect(entries.some((e) => e.event === "sftp_match_too_old")).toBe(true);
  });

  it("handles fast game-server clocks via hub-clock size stability, uses actual buffer size, decouples R2 outages, and prevents duplicate demo pairing", async () => {
    const { logger } = createTestLogger();
    const nowMs = 1_787_851_200_000;
    const demoFilename =
      "2026-08-27_17-10_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9417.wfdz22";
    const matchA = createValidMatchLog({
      matchUuid: "1787850600_duel_wfdm12_aaaaaa",
      demoFilename: null,
    });
    const matchB = createValidMatchLog({
      matchUuid: "1787850600_duel_wfdm12_bbbbbb",
      demoFilename: null,
    });
    const actualDemoBytes = Buffer.from("actual-demo-payload-bytes-12345");
    const demoObservationCache = new Map();

    // Game server clock is +1 hour ahead of hub clock (mtimeMs > nowMs)
    const fastClockMtime = nowMs + 3_600_000;

    const makeClient = () =>
      createMockSftpClient({
        dirs: {
          [`${BASE_PATH}/demos/server`]: [
            {
              name: demoFilename,
              type: "-",
              size: 9999, // intentionally differs from actualDemoBytes.byteLength
              modifyTime: fastClockMtime,
            },
          ],
          [`${BASE_PATH}/matchlogs`]: [
            { name: `${matchA.matchUuid}.json`, type: "-", size: 1000, modifyTime: nowMs - 60_000 },
            { name: `${matchB.matchUuid}.json`, type: "-", size: 1000, modifyTime: nowMs - 60_000 },
          ],
        },
        files: {
          [`${BASE_PATH}/demos/server/${demoFilename}`]: actualDemoBytes,
          [`${BASE_PATH}/matchlogs/${matchA.matchUuid}.json`]: JSON.stringify(matchA),
          [`${BASE_PATH}/matchlogs/${matchB.matchUuid}.json`]: JSON.stringify(matchB),
        },
      });

    // Poll 1: fast-clock demo is observed for the first time -> deferred
    const poll1 = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: true,
      r2Uploader: { enabled: true, uploadDemo: vi.fn(async () => "demos/duel/2026/08/eu-duel-1/x.wfdz22") },
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => makeClient().client,
      ingestMatchFn: vi.fn(),
      findExistingMatchUuidsFn: async () => new Set(),
      demoObservationCache,
      logger,
      now: () => nowMs,
    });
    expect(poll1.deferred).toBe(2);
    expect(poll1.ingested).toBe(0);

    // Poll 2 (20s later, same size+mtime): size-stable on hub clock!
    // Match A uploads with serverSlug & actual buffer size; Match B cannot reuse the same demo!
    const ingestedCalls: Array<{ uuid: string; demoFilename: string | null; demoSizeBytes: number | null }> = [];
    const uploadSpy = vi.fn(async (params: { serverSlug?: string }) => `demos/duel/2026/08/${params.serverSlug}/${demoFilename}`);
    const poll2 = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: true,
      r2Uploader: { enabled: true, uploadDemo: uploadSpy },
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => makeClient().client,
      ingestMatchFn: async (_db, raw, opts) => {
        const parsed = raw as MatchLog;
        ingestedCalls.push({
          uuid: parsed.matchUuid,
          demoFilename: opts?.demoFilename ?? null,
          demoSizeBytes: opts?.demoSizeBytes ?? null,
        });
        return {
          status: "ingested",
          matchUuid: parsed.matchUuid,
          matchId: ingestedCalls.length,
          isRanked: true,
          unrankedReason: null,
          winnerTeam: 0,
          demoFilename: opts?.demoFilename ?? null,
          ratingResult: null,
        };
      },
      findExistingMatchUuidsFn: async () => new Set(),
      demoObservationCache,
      logger,
      now: () => nowMs + 20_000,
    });

    expect(poll2.ingested).toBe(2);
    expect(poll2.demosUploaded).toBe(1);
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy).toHaveBeenCalledWith(expect.objectContaining({ serverSlug: "eu-duel-1" }));
    expect(ingestedCalls[0]).toEqual({
      uuid: matchA.matchUuid,
      demoFilename,
      demoSizeBytes: actualDemoBytes.byteLength,
    });
    // Second match does NOT get paired to the already-claimed demo
    expect(ingestedCalls[1]).toEqual({
      uuid: matchB.matchUuid,
      demoFilename: null,
      demoSizeBytes: null,
    });

    // Poll 3: R2 outage does NOT block rating ingestion and leaves JSON unarchived for backfill
    const { client: outageClient, files: outageFiles } = makeClient();
    const outageIngest = vi.fn(async (): Promise<IngestMatchResult> => ({
      status: "ingested",
      matchUuid: matchA.matchUuid,
      matchId: 500,
      isRanked: true,
      unrankedReason: null,
      winnerTeam: 0,
      demoFilename: null,
      ratingResult: null,
    }));
    const poll3 = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: true,
      r2Uploader: {
        enabled: true,
        uploadDemo: async () => {
          throw new Error("R2 503 Service Unavailable");
        },
      },
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => outageClient,
      ingestMatchFn: outageIngest,
      findExistingMatchUuidsFn: async () => new Set(),
      demoObservationCache,
      logger,
      now: () => nowMs + 25_000,
    });
    expect(poll3.ingested).toBe(2);
    expect(poll3.errors).toBe(2);
    expect(outageFiles.has(`${BASE_PATH}/matchlogs/${matchA.matchUuid}.json`)).toBe(true);
    expect(outageFiles.has(`${BASE_PATH}/matchlogs/processed/${matchA.matchUuid}.json`)).toBe(false);
  });

  it("archives already-ingested oversized-demo matches when archiveProcessed=true (P1B-09)", async () => {
    const { logger, entries } = createTestLogger();
    const nowMs = 1_787_851_200_000;
    const demoFilename =
      "2026-08-27_17-10_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9417.wfdz22";
    const validMatch = createValidMatchLog({ demoFilename: null });

    const { client, files } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/demos/server`]: [
          {
            name: demoFilename,
            type: "-",
            size: MAX_DEMO_BYTES + 1024,
            modifyTime: nowMs - 30_000,
          },
        ],
        [`${BASE_PATH}/matchlogs`]: [
          {
            name: `${validMatch.matchUuid}.json`,
            type: "-",
            size: 1000,
            modifyTime: nowMs - 30_000,
          },
        ],
      },
      files: {
        [`${BASE_PATH}/matchlogs/${validMatch.matchUuid}.json`]:
          JSON.stringify(validMatch),
      },
    });

    const uploadDemoSpy = vi.fn();
    const attachDemoSpy = vi.fn();

    const summary = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: true,
      r2Uploader: { enabled: true, uploadDemo: uploadDemoSpy },
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: vi.fn(),
      findExistingMatchesFn: async () =>
        new Map([
          [
            validMatch.matchUuid,
            { matchUuid: validMatch.matchUuid, matchId: 55, hasDemo: false },
          ],
        ]),
      attachMatchDemoFn: attachDemoSpy,
      logger,
      now: () => nowMs,
    });

    expect(summary.skippedDuplicates).toBe(1);
    expect(summary.archived).toBe(1);
    expect(uploadDemoSpy).not.toHaveBeenCalled();
    expect(attachDemoSpy).not.toHaveBeenCalled();
    expect(
      entries.some((e) => e.event === "sftp_demo_oversized_skipping_upload"),
    ).toBe(true);
    expect(
      files.has(`${BASE_PATH}/matchlogs/processed/${validMatch.matchUuid}.json`),
    ).toBe(true);
  });

  it("stops re-polling oversized-demo and expired demo-less matches when archiveProcessed=false, while still retrying transient R2 failures (P1B-09)", async () => {
    const { logger, entries } = createTestLogger();
    const nowMs = 1_787_851_200_000;
    const oversizedDemo =
      "2026-08-27_17-10_duel_wfdm12_ESCAPE_twinks_vs_TETO_Maine_auto9417.wfdz22";
    const matchOversized = createValidMatchLog({
      matchUuid: "1787850600_duel_wfdm12_over01",
      demoFilename: null,
    });
    const matchExpired = createValidMatchLog({
      matchUuid: "1787850600_duel_wfdm12_expr01",
      map: "wfdm2",
      demoFilename: null,
    });
    const r2Demo =
      "2026-08-27_17-20_duel_wfdm5_ESCAPE_twinks_vs_TETO_Maine_auto9418.wfdz22";
    const matchR2Retry = createValidMatchLog({
      matchUuid: "1787851200_duel_wfdm5_r2rt01",
      map: "wfdm5",
      startedAt: "2026-08-27T17:20:00Z",
      endedAt: "2026-08-27T17:30:00Z",
      demoFilename: null,
    });

    const { client } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/demos/server`]: [
          {
            name: oversizedDemo,
            type: "-",
            size: MAX_DEMO_BYTES + 1,
            modifyTime: nowMs - 60_000,
          },
          {
            name: r2Demo,
            type: "-",
            size: 128,
            modifyTime: nowMs - 60_000,
          },
        ],
        [`${BASE_PATH}/matchlogs`]: [
          {
            name: `${matchOversized.matchUuid}.json`,
            type: "-",
            size: 1000,
            modifyTime: nowMs - 120_000,
          },
          {
            name: `${matchExpired.matchUuid}.json`,
            type: "-",
            size: 1000,
            modifyTime: nowMs - 120_000,
          },
          {
            name: `${matchR2Retry.matchUuid}.json`,
            type: "-",
            size: 1000,
            modifyTime: nowMs - 120_000,
          },
        ],
      },
      files: {
        [`${BASE_PATH}/matchlogs/${matchOversized.matchUuid}.json`]:
          JSON.stringify(matchOversized),
        [`${BASE_PATH}/matchlogs/${matchExpired.matchUuid}.json`]:
          JSON.stringify(matchExpired),
        [`${BASE_PATH}/matchlogs/${matchR2Retry.matchUuid}.json`]:
          JSON.stringify(matchR2Retry),
        [`${BASE_PATH}/demos/server/${r2Demo}`]: Buffer.from("valid-demo-data"),
      },
    });

    const getSpy = vi.spyOn(client, "get");
    const terminalDemoBackfillUuids = new Set<string>();
    const existingMap = new Map([
      [
        matchOversized.matchUuid,
        { matchUuid: matchOversized.matchUuid, matchId: 61, hasDemo: false },
      ],
      [
        matchExpired.matchUuid,
        { matchUuid: matchExpired.matchUuid, matchId: 62, hasDemo: false },
      ],
      [
        matchR2Retry.matchUuid,
        { matchUuid: matchR2Retry.matchUuid, matchId: 63, hasDemo: false },
      ],
    ]);

    const attachDemoSpy = vi.fn(async () => {});
    let r2ShouldFail = true;
    const uploadDemoSpy = vi.fn(async () => {
      if (r2ShouldFail) {
        throw new Error("R2 transient 503");
      }
      return "demos/duel/2026/08/auto9418.wfdz22";
    });

    // Poll 1: oversized & expired become terminal; R2 outage defers matchR2Retry
    const poll1 = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: false,
      r2Uploader: { enabled: true, uploadDemo: uploadDemoSpy },
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: vi.fn(),
      findExistingMatchesFn: async () => new Map(existingMap),
      attachMatchDemoFn: attachDemoSpy,
      terminalDemoBackfillUuids,
      logger,
      now: () => nowMs,
      missingDemoGraceMs: 45_000,
    });

    expect(poll1.skippedDuplicates).toBe(2);
    expect(poll1.deferred).toBe(1);
    expect(poll1.errors).toBe(1);
    expect(terminalDemoBackfillUuids.has(matchOversized.matchUuid)).toBe(true);
    expect(terminalDemoBackfillUuids.has(matchExpired.matchUuid)).toBe(true);
    expect(terminalDemoBackfillUuids.has(matchR2Retry.matchUuid)).toBe(false);

    const oversizedLogsAfterPoll1 = entries.filter(
      (e) => e.event === "sftp_demo_oversized_skipping_upload",
    ).length;
    expect(oversizedLogsAfterPoll1).toBe(1);

    // Poll 2: R2 recovers. Oversized & expired MUST be skipped in prefilter (zero get() calls for them),
    // while matchR2Retry MUST still be downloaded and backfilled.
    getSpy.mockClear();
    r2ShouldFail = false;

    const poll2 = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: false,
      r2Uploader: { enabled: true, uploadDemo: uploadDemoSpy },
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: vi.fn(),
      findExistingMatchesFn: async () => new Map(existingMap),
      attachMatchDemoFn: attachDemoSpy,
      terminalDemoBackfillUuids,
      logger,
      now: () => nowMs + 45_000,
      missingDemoGraceMs: 45_000,
    });

    expect(poll2.skippedDuplicates).toBe(3);
    expect(poll2.demosUploaded).toBe(1);
    expect(attachDemoSpy).toHaveBeenCalledTimes(1);
    expect(attachDemoSpy).toHaveBeenCalledWith(
      63,
      expect.objectContaining({
        demoFilename: r2Demo,
        demoR2Key: "demos/duel/2026/08/auto9418.wfdz22",
      }),
      SAMPLE_SERVER.id,
    );

    // Verify oversized & expired JSON files were NOT re-downloaded in Poll 2
    const fetchedPaths = getSpy.mock.calls.map((c) => c[0]);
    expect(fetchedPaths).not.toContain(
      `${BASE_PATH}/matchlogs/${matchOversized.matchUuid}.json`,
    );
    expect(fetchedPaths).not.toContain(
      `${BASE_PATH}/matchlogs/${matchExpired.matchUuid}.json`,
    );
    expect(
      entries.filter((e) => e.event === "sftp_demo_oversized_skipping_upload")
        .length,
    ).toBe(1);
  });

  it("defers uploading truncated/unclosed gzip .wfdz22 demos during postmatch and uploads once gzclose completes", async () => {
    const completeGzip = gzipSync(Buffer.from("protocol-22-demo-stream-payload"));
    const truncatedGzip = completeGzip.subarray(0, completeGzip.byteLength - 6);

    expect(isDemoBufferComplete(Buffer.alloc(0))).toBe(false);
    expect(isDemoBufferComplete(truncatedGzip)).toBe(false);
    expect(isDemoBufferComplete(completeGzip)).toBe(true);

    const nowMs = Date.parse("2026-08-27T17:21:00Z");
    const matchLog = createValidMatchLog();
    const jsonName = `${matchLog.matchUuid}.json`;
    const demoName = matchLog.demoFilename!;

    const filesObj: Record<string, Buffer | string> = {
      [`${BASE_PATH}/matchlogs/${jsonName}`]: JSON.stringify(matchLog),
      [`${BASE_PATH}/demos/server/${demoName}`]: truncatedGzip,
    };

    const { client } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/matchlogs`]: [
          {
            name: jsonName,
            type: "-",
            size: Buffer.byteLength(JSON.stringify(matchLog)),
            modifyTime: nowMs - 25_000,
          },
        ],
        [`${BASE_PATH}/demos/server`]: [
          {
            name: demoName,
            type: "-",
            size: truncatedGzip.byteLength,
            modifyTime: nowMs - 20_000,
          },
        ],
      },
      files: filesObj,
    });

    const uploadDemoSpy = vi.fn(async () => `demos/duel/2026/08/${demoName}`);
    const ingestSpy = vi.fn(
      async (): Promise<IngestMatchResult> => ({
        status: "ingested",
        matchUuid: matchLog.matchUuid,
        matchId: 101,
        isRanked: true,
        unrankedReason: null,
        winnerTeam: 0,
        demoFilename: demoName,
        ratingResult: null,
      }),
    );
    const { logger, entries } = createTestLogger();

    // Poll 1: Demo mtime >= 15s old during postmatch, but gzip stream is not yet closed -> must defer!
    const poll1 = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: true,
      r2Uploader: { enabled: true, uploadDemo: uploadDemoSpy },
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => client,
      ingestMatchFn: ingestSpy,
      findExistingMatchesFn: async () => new Map(),
      logger,
      now: () => nowMs,
    });

    expect(poll1.deferred).toBe(1);
    expect(poll1.demosUploaded).toBe(0);
    expect(uploadDemoSpy).not.toHaveBeenCalled();
    expect(ingestSpy).not.toHaveBeenCalled();
    expect(
      entries.some((e) => e.event === "sftp_demo_incomplete_gzip_deferring"),
    ).toBe(true);

    // Poll 2: match.stopAutorecord() called gzclose() -> full gzip stream is now on disk
    const { client: updatedClient } = createMockSftpClient({
      dirs: {
        [`${BASE_PATH}/matchlogs`]: [
          {
            name: jsonName,
            type: "-",
            size: Buffer.byteLength(JSON.stringify(matchLog)),
            modifyTime: nowMs - 25_000,
          },
        ],
        [`${BASE_PATH}/demos/server`]: [
          {
            name: demoName,
            type: "-",
            size: completeGzip.byteLength,
            modifyTime: nowMs + 5_000,
          },
        ],
      },
      files: {
        [`${BASE_PATH}/matchlogs/${jsonName}`]: JSON.stringify(matchLog),
        [`${BASE_PATH}/demos/server/${demoName}`]: completeGzip,
      },
    });

    const poll2 = await pollServerSftp(null, SAMPLE_SERVER, {
      dryRun: false,
      archiveProcessed: true,
      r2Uploader: { enabled: true, uploadDemo: uploadDemoSpy },
      sftpConfig: TEST_SFTP_CONFIG,
      createClient: () => updatedClient,
      ingestMatchFn: ingestSpy,
      findExistingMatchesFn: async () => new Map(),
      logger,
      now: () => nowMs + 25_000,
    });

    expect(poll2.deferred).toBe(0);
    expect(poll2.demosUploaded).toBe(1);
    expect(poll2.ingested).toBe(1);
    expect(poll2.archived).toBe(1);
    expect(uploadDemoSpy).toHaveBeenCalledTimes(1);
  });
});
