import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AdminJob, Database, Server } from "@warfork-ranked/db";
import {
  executeClaimedAdminJob,
  reapStaleAdminJobsAndUploads,
} from "../src/admin/jobRunner.js";
import { authenticateServerToken, hashApiToken } from "../src/http/auth.js";
import {
  buildAllowlistedRconCommand,
  buildSshRestartCommand,
  executeServerRcon,
  isPrivateRconHost,
} from "../src/admin/rconControl.js";
import { findMatchingPk3Object, syncMapsWithR2 } from "../src/admin/syncMapsR2.js";
import {
  decryptRconPassword,
  encryptRconPassword,
  parseRconEncKey,
} from "../src/admin/rconCrypto.js";
import {
  deployServerAssets,
  testServerConnection,
  type SftpDeployClientLike,
} from "../src/admin/serverDeploy.js";
import { parseWorkerEnv } from "../src/env.js";
import { createR2Uploader } from "../src/storage/r2.js";

describe("RCON AES-256-GCM encryption", () => {
  it("encrypts and decrypts RCON credentials and rejects tampering or wrong keys", () => {
    const keyHex = randomBytes(32).toString("hex");
    const key = parseRconEncKey(keyHex);
    const enc = encryptRconPassword("wf-rcon-secret-123", key);
    expect(enc.split(":")).toHaveLength(3);
    expect(enc).not.toContain("wf-rcon-secret-123");

    expect(decryptRconPassword(enc, key)).toBe("wf-rcon-secret-123");

    // Tamper tag/ciphertext
    const [iv, tag, ct] = enc.split(":");
    const tampered = `${iv}:${tag}:${ct!.slice(0, -2)}00`;
    expect(() => decryptRconPassword(tampered, key)).toThrow();

    // Wrong key length
    expect(() => parseRconEncKey("too-short")).toThrow();
  });
});

describe("RCON command allowlist & WireGuard transport guard", () => {
  it("builds allowlisted commands and rejects injection across all arguments", () => {
    expect(buildAllowlistedRconCommand({ command: "status" })).toEqual({
      wireCommand: "status",
      permission: "servers:rcon_basic",
    });
    expect(
      buildAllowlistedRconCommand(
        { command: "map", mapSlug: "wfdm12" },
        { registeredMapSlugs: new Set(["wfdm12"]) },
      ),
    ).toEqual({
      wireCommand: "map wfdm12",
      permission: "servers:rcon_basic",
    });
    expect(
      buildAllowlistedRconCommand({ command: "match_restart" }).wireCommand,
    ).toBe("match restart");
    expect(
      buildAllowlistedRconCommand({ command: "kick", clientId: 3 }).wireCommand,
    ).toBe("kick 3");
    expect(
      buildAllowlistedRconCommand({ command: "say", message: "Match starting!" })
        .wireCommand,
    ).toBe('set wf_ranked_say "Match starting!"');
    expect(
      buildAllowlistedRconCommand({
        command: "competition_mappool",
        poolSlug: "  Winter-Cup_1  ",
      }),
    ).toEqual({
      wireCommand: "set wf_ranked_mappool_req winter-cup_1",
      permission: "servers:rcon_basic",
    });
    expect(buildAllowlistedRconCommand({ command: "quit" })).toEqual({
      wireCommand: "quit",
      permission: "servers:rcon_restart",
    });

    // Injection / invalid competition pool slugs
    expect(() =>
      buildAllowlistedRconCommand({
        command: "competition_mappool",
        poolSlug: "cup;quit",
      }),
    ).toThrow();
    expect(() =>
      buildAllowlistedRconCommand({
        command: "competition_mappool",
        poolSlug: "cup name",
      }),
    ).toThrow();
    expect(() =>
      buildAllowlistedRconCommand({
        command: "competition_mappool",
        poolSlug: 'cup"evil',
      }),
    ).toThrow();
    expect(() =>
      buildAllowlistedRconCommand({
        command: "competition_mappool",
        poolSlug: "cup$HOME",
      }),
    ).toThrow();
    expect(() =>
      buildAllowlistedRconCommand({
        command: "competition_mappool",
        poolSlug: "-bad-start",
      }),
    ).toThrow();
    expect(() =>
      buildAllowlistedRconCommand({
        command: "competition_mappool",
        poolSlug: "a".repeat(49),
      }),
    ).toThrow();
    expect(() =>
      buildAllowlistedRconCommand({
        command: "competition_mappool",
        poolSlug: "",
      }),
    ).toThrow();

    // Injection / invalid arguments
    expect(() =>
      buildAllowlistedRconCommand({ command: "say", message: "hi\nquit" }),
    ).toThrow();
    expect(() =>
      buildAllowlistedRconCommand({ command: "say", message: "hi; rcon_password" }),
    ).toThrow();
    expect(() =>
      buildAllowlistedRconCommand({ command: "say", message: "$HOME" }),
    ).toThrow();
    expect(() =>
      buildAllowlistedRconCommand({ command: "say", message: 'say "evil"' }),
    ).toThrow();
    expect(() =>
      buildAllowlistedRconCommand({ command: "say", message: "hello\\" }),
    ).toThrow();
    expect(() =>
      buildAllowlistedRconCommand({ command: "say", message: "hello `id`" }),
    ).toThrow();
    expect(() =>
      buildAllowlistedRconCommand({ command: "map", mapSlug: "wfdm12;quit" }),
    ).toThrow();
    expect(() =>
      buildAllowlistedRconCommand(
        { command: "map", mapSlug: "unregistered" },
        { registeredMapSlugs: new Set(["wfdm12"]) },
      ),
    ).toThrow();
  });

  it("refuses plaintext UDP RCON to public IPs when allowPublicRcon is false and uses rconHost when private", async () => {
    expect(isPrivateRconHost("10.8.0.2")).toBe(true);
    expect(isPrivateRconHost("192.168.1.10")).toBe(true);
    expect(isPrivateRconHost("100.64.0.5")).toBe(true);
    expect(isPrivateRconHost("172.237.100.92")).toBe(false);

    const keyHex = randomBytes(32).toString("hex");
    const key = parseRconEncKey(keyHex);
    const enc = encryptRconPassword("super-rcon-pass", key);

    const publicOnlyServer = {
      slug: "eu-duel-1",
      host: "172.237.100.92",
      rconHost: null,
      udpPort: 44400,
      rconPasswordEnc: enc,
    };

    const sendSpy = vi.fn(async () => ({
      ok: true as const,
      response: "echo super-rcon-pass status ok",
      latencyMs: 12,
    }));

    const blocked = await executeServerRcon(
      publicOnlyServer,
      { command: "status" },
      { rconEncKey: keyHex, allowPublicRcon: false, sendRconFn: sendSpy },
    );
    expect(blocked.ok).toBe(false);
    expect(sendSpy).not.toHaveBeenCalled();

    const wgServer = {
      ...publicOnlyServer,
      rconHost: "10.99.0.2",
    };
    const allowed = await executeServerRcon(
      wgServer,
      { command: "status" },
      { rconEncKey: keyHex, allowPublicRcon: false, sendRconFn: sendSpy },
    );
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.targetHost).toBe("10.99.0.2");
      expect(allowed.response).not.toContain("super-rcon-pass");
      expect(allowed.response).toContain("[REDACTED]");
    }
  });
});

describe("Worker admin_jobs RBAC re-verification", () => {
  function createMockJobDb(dbUser: { role: string; isActive: boolean } | null) {
    const updateWhereSpy = vi.fn(async () => []);
    const updateSetSpy = vi.fn(() => ({ where: updateWhereSpy }));
    const updateSpy = vi.fn(() => ({ set: updateSetSpy }));
    const insertValuesSpy = vi.fn(async () => []);
    const insertSpy = vi.fn(() => ({ values: insertValuesSpy }));

    const selectLimitSpy = vi.fn(async () => (dbUser ? [dbUser] : []));
    const selectWhereSpy = vi.fn(() => ({ limit: selectLimitSpy }));
    const selectFromSpy = vi.fn(() => ({ where: selectWhereSpy }));
    const selectSpy = vi.fn(() => ({ from: selectFromSpy }));

    const db = {
      select: selectSpy,
      update: updateSpy,
      insert: insertSpy,
    } as unknown as Database;

    return { db, updateSetSpy, insertValuesSpy };
  }

  it("rejects unauthorized admin_jobs rows independently inside worker and logs job.denied", async () => {
    const env = parseWorkerEnv({
      ADMIN_OWNER_STEAM_IDS: "76561198139745024",
    });
    const r2Uploader = createR2Uploader({});

    const moderatorCases: Array<{
      type: string;
      paramsJson: Record<string, unknown>;
    }> = [
      { type: "asset.upload_map", paramsJson: { slug: "wfdm12" } },
      { type: "asset.sync_maps_r2", paramsJson: {} },
      { type: "match.ingest_manual", paramsJson: {} },
      { type: "server.rcon", paramsJson: { command: "status" } },
    ];

    for (const tc of moderatorCases) {
      const { db, updateSetSpy, insertValuesSpy } = createMockJobDb({
        role: "moderator",
        isActive: true,
      });
      const job: AdminJob = {
        id: 10,
        type: tc.type,
        status: "running",
        requestedBySteamId: "76561198000000055",
        targetServerId: 1,
        paramsJson: tc.paramsJson,
        resultJson: null,
        errorText: null,
        createdAt: new Date(),
        startedAt: new Date(),
        workerHeartbeatAt: null,
        finishedAt: null,
      };

      await executeClaimedAdminJob(db, job, {
        env,
        r2Uploader,
        sftpAuth: {},
      });

      expect(updateSetSpy).toHaveBeenCalledWith(
        expect.objectContaining({ status: "failed" }),
      );
      expect(insertValuesSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "job.denied",
          actorSteamId: "76561198000000055",
        }),
      );
    }

    const operatorCases: Array<{
      type: string;
      paramsJson: Record<string, unknown>;
    }> = [
      { type: "server.deploy", paramsJson: {} },
      { type: "server.rcon", paramsJson: { command: "quit" } },
      { type: "server.rcon_secret", paramsJson: { clear: true } },
    ];

    for (const tc of operatorCases) {
      const { db, updateSetSpy, insertValuesSpy } = createMockJobDb({
        role: "operator",
        isActive: true,
      });
      const job: AdminJob = {
        id: 11,
        type: tc.type,
        status: "running",
        requestedBySteamId: "76561198000000066",
        targetServerId: 1,
        paramsJson: tc.paramsJson,
        resultJson: null,
        errorText: null,
        createdAt: new Date(),
        startedAt: new Date(),
        workerHeartbeatAt: null,
        finishedAt: null,
      };

      await executeClaimedAdminJob(db, job, {
        env,
        r2Uploader,
        sftpAuth: {},
      });

      expect(updateSetSpy).toHaveBeenCalledWith(
        expect.objectContaining({ status: "failed" }),
      );
      expect(insertValuesSpy).toHaveBeenCalledWith(
        expect.objectContaining({ action: "job.denied" }),
      );
    }
  });
});

describe("Server connection test & internal-sftp deploy", () => {
  const sampleFingerprint = `SHA256:${Buffer.alloc(32, 0xaa).toString("base64").replace(/=+$/, "")}`;

  it("surfaces presented SHA-256 fingerprint when unpinned and verifies strict match when pinned", async () => {
    const fakeClient: SftpDeployClientLike = {
      connect: vi.fn(async (cfg) => {
        const digestHex = Buffer.alloc(32, 0xaa).toString("hex");
        const ok = cfg.hostVerifier ? cfg.hostVerifier(digestHex) : false;
        if (!ok) {
          throw new Error("Host key verification failed");
        }
      }),
      mkdir: vi.fn(async () => undefined),
      put: vi.fn(async () => undefined),
      stat: vi.fn(async () => ({ size: 0 })),
      rename: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
      end: vi.fn(async () => undefined),
    };

    const unpinnedRes = await testServerConnection(
      {
        slug: "eu-duel-1",
        host: "172.237.100.92",
        udpPort: 44400,
        sftpPort: 22,
        sftpUsername: "warfork",
        sftpHostKeyFingerprint: null,
      },
      { password: "dev", allowPasswordAuth: true },
      {
        queryUdpFn: async () => ({ isOnline: false, error: "timeout" }),
        createDeployClient: () => fakeClient,
      },
    );

    expect(unpinnedRes.sftp.ok).toBe(true);
    expect(unpinnedRes.sftp.pinned).toBe(false);
    expect(unpinnedRes.sftp.presentedFingerprint).toBe(sampleFingerprint);

    const pinnedRes = await testServerConnection(
      {
        slug: "eu-duel-1",
        host: "172.237.100.92",
        udpPort: 44400,
        sftpPort: 22,
        sftpUsername: "warfork",
        sftpHostKeyFingerprint: sampleFingerprint,
      },
      { password: "dev", allowPasswordAuth: true },
      {
        queryUdpFn: async () => ({ isOnline: false, error: "timeout" }),
        createDeployClient: () => fakeClient,
      },
    );
    expect(pinnedRes.sftp.ok).toBe(true);
    expect(pinnedRes.sftp.pinned).toBe(true);
    expect(pinnedRes.sftp.matched).toBe(true);
  });

  it("refuses deployment when host key is unpinned and verifies uploaded file sizes when pinned", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "wf-deploy-test-"));
    try {
      const gametypeProgs = join(
        tmpRoot,
        "gametype",
        "duel_ranked",
        "progs",
        "gametypes",
      );
      mkdirSync(gametypeProgs, { recursive: true });
      writeFileSync(join(gametypeProgs, "duel_ranked.gt"), "duel ranked gt");

      const baseServer: Server = {
        id: 1,
        slug: "eu-duel-1",
        name: "EU Duel 1",
        host: "172.237.100.92",
        rconHost: null,
        rconPasswordEnc: null,
        installedMaps: [],
        installedMapsSyncedAt: null,
        udpPort: 44400,
        region: "eu-west",
        sftpEnabled: true,
        sftpPort: 22,
        sftpUsername: "warfork",
        sftpBasePath: "/home/warfork/basewf",
        sftpHostKeyFingerprint: null,
        apiTokenHash: null,
        isActive: true,
        archivedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const dummyDb = {} as Database;
      const r2 = createR2Uploader({});

      await expect(
        deployServerAssets(
          dummyDb,
          baseServer,
          { gametypeVariant: "duel_ranked" },
          {
            sftpAuth: { password: "dev", allowPasswordAuth: true },
            r2Uploader: r2,
            gametypeDistDir: join(tmpRoot, "gametype"),
            serverConfigsDir: join(tmpRoot, "configs"),
          },
        ),
      ).rejects.toThrow(/pinned/i);

      const uploadedBuffers = new Map<string, number>();
      const mockClient: SftpDeployClientLike = {
        connect: vi.fn(async () => undefined),
        mkdir: vi.fn(async () => undefined),
        put: vi.fn(async (buf, path) => {
          uploadedBuffers.set(path, buf.byteLength);
        }),
        rename: vi.fn(async (fromPath, toPath) => {
          const size = uploadedBuffers.get(fromPath);
          if (size !== undefined) {
            uploadedBuffers.set(toPath, size);
            uploadedBuffers.delete(fromPath);
          }
        }),
        stat: vi.fn(async (path) => ({
          size: uploadedBuffers.get(path) ?? 0,
        })),
        delete: vi.fn(async () => undefined),
        end: vi.fn(async () => undefined),
      };

      const res = await deployServerAssets(
        dummyDb,
        { ...baseServer, sftpHostKeyFingerprint: sampleFingerprint },
        { gametypeVariant: "duel_ranked", runFsRestart: true },
        {
          sftpAuth: { password: "dev", allowPasswordAuth: true },
          r2Uploader: r2,
          gametypeDistDir: join(tmpRoot, "gametype"),
          serverConfigsDir: join(tmpRoot, "configs"),
          createDeployClient: () => mockClient,
        },
      );

      expect(res.uploaded).toHaveLength(1);
      expect(res.uploaded[0]?.remotePath).toBe(
        "/home/warfork/basewf/progs/gametypes/duel_ranked.gt",
      );
      expect(res.uploaded[0]?.sizeBytes).toBe("duel ranked gt".length);
      expect(res.fsRestartQueued).toBe(true);
      expect(res.fsRestartResult).toBeNull();
      expect(
        uploadedBuffers.has("/home/warfork/basewf/ranked/fs_restart.req"),
      ).toBe(true);

      // When top-level *.pk3 files exist in duel_ranked variantDir, they are uploaded too
      writeFileSync(
        join(tmpRoot, "gametype", "duel_ranked", "wf_ranked_veto_v1.pk3"),
        "PK3DATA",
      );
      const resWithPk3 = await deployServerAssets(
        dummyDb,
        { ...baseServer, sftpHostKeyFingerprint: sampleFingerprint },
        { gametypeVariant: "duel_ranked", runFsRestart: false },
        {
          sftpAuth: { password: "dev", allowPasswordAuth: true },
          r2Uploader: r2,
          gametypeDistDir: join(tmpRoot, "gametype"),
          serverConfigsDir: join(tmpRoot, "configs"),
          createDeployClient: () => mockClient,
        },
      );
      expect(resWithPk3.uploaded.map((u) => u.remotePath)).toEqual([
        "/home/warfork/basewf/progs/gametypes/duel_ranked.gt",
        "/home/warfork/basewf/wf_ranked_veto_v1.pk3",
      ]);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("SSH restart slug validation & R2 map sync", () => {
  it("validates server slugs and interpolates {slug} safely for forced-command SSH restart", () => {
    expect(buildSshRestartCommand("eu-lon-duel-1", "{slug}")).toBe("eu-lon-duel-1");
    expect(
      buildSshRestartCommand("na-east-duel-3", "warfork-ranked-restart {slug}"),
    ).toBe("warfork-ranked-restart na-east-duel-3");
    expect(() => buildSshRestartCommand("eu-duel-1; rm -rf /", "{slug}")).toThrow();
    expect(() => buildSshRestartCommand("../bad", "{slug}")).toThrow();
  });

  it("matches basewf/*.pk3 keys and syncs R2 pk3s + local webp thumbnails", async () => {
    const pk3Objects = [
      { key: "basewf/map_36dm22_023.pk3", size: 12 },
      { key: "basewf/map_acidwdm2.pk3", size: 15 },
    ];
    expect(findMatchingPk3Object("36dm22", pk3Objects)?.key).toBe(
      "basewf/map_36dm22_023.pk3",
    );
    expect(findMatchingPk3Object("acidwdm2", pk3Objects)?.key).toBe(
      "basewf/map_acidwdm2.pk3",
    );
    expect(findMatchingPk3Object("wfdm2", pk3Objects)).toBeNull();

    const tmpThumbs = mkdtempSync(join(tmpdir(), "wf-thumbs-test-"));
    try {
      writeFileSync(join(tmpThumbs, "36dm22.webp"), Buffer.from("RIFF1234WEBP"));
      const mapRows = [
        {
          slug: "36dm22",
          displayName: "36dm22",
          isStock: false,
          pk3Filename: null,
          pk3R2Key: null,
          pk3SizeBytes: null,
          pk3Sha256: null,
          thumbnailR2Key: null,
        },
        {
          slug: "wfdm2",
          displayName: "dream on",
          isStock: true,
          pk3Filename: null,
          pk3R2Key: null,
          pk3SizeBytes: null,
          pk3Sha256: null,
          thumbnailR2Key: null,
        },
      ];

      const updates: Array<Record<string, unknown>> = [];
      const mockDb = {
        select: () => ({ from: async () => mapRows }),
        update: () => ({
          set: (vals: Record<string, unknown>) => ({
            where: async () => {
              updates.push(vals);
            },
          }),
        }),
      } as unknown as Database;

      const mockR2 = {
        enabled: true,
        uploadDemo: vi.fn(async () => null),
        uploadMapPk3: vi.fn(async () => null),
        uploadAsset: vi.fn(async (key: string) => key),
        uploadMapThumbnail: vi.fn(async ({ slug, ext }) => `maps/thumbnails/${slug}.${ext}`),
        downloadObject: vi.fn(async () => Buffer.from("PK\x03\x04pk3bytes")),
        listObjects: vi.fn(async (prefix: string) =>
          prefix === "basewf/"
            ? pk3Objects
            : [{ key: "maps/thumbnails/wfdm2.webp", size: 100 }],
        ),
        deleteObject: vi.fn(async () => {}),
      };

      const res = await syncMapsWithR2(mockDb, {
        r2Uploader: mockR2,
        localThumbnailsDir: tmpThumbs,
      });

      expect(res.linkedPk3s).toEqual(["36dm22 (map_36dm22_023.pk3)"]);
      expect(res.uploadedThumbnails).toEqual(["36dm22"]);
      expect(res.linkedThumbnails).toEqual(["wfdm2"]);
      expect(updates).toHaveLength(2);
      expect(updates[0]).toMatchObject({
        pk3Filename: "map_36dm22_023.pk3",
        pk3R2Key: "basewf/map_36dm22_023.pk3",
        thumbnailR2Key: "maps/thumbnails/36dm22.webp",
      });
      expect(updates[1]).toMatchObject({
        thumbnailR2Key: "maps/thumbnails/wfdm2.webp",
      });
    } finally {
      rmSync(tmpThumbs, { recursive: true, force: true });
    }
  });
});

describe("Staged upload cleanup, orphan reaper & archived server auth", () => {
  it("unlinks staged plaintext RCON secret files even when RBAC denies the job", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "wf-staged-deny-"));
    try {
      const secretFile = "rcon_eu-duel-1-test.secret";
      const secretPath = join(tmpDir, secretFile);
      writeFileSync(secretPath, "super-secret-rcon", { mode: 0o600 });
      expect(existsSync(secretPath)).toBe(true);

      const env = parseWorkerEnv({
        ADMIN_OWNER_STEAM_IDS: "76561198139745024",
        ADMIN_UPLOAD_DIR: tmpDir,
      });

      const mockDb = {
        select: () => ({
          from: () => ({
            where: () => ({
              limit: async () => [{ role: "moderator", isActive: true }],
            }),
          }),
        }),
        update: () => ({ set: () => ({ where: async () => [] }) }),
        insert: () => ({ values: async () => [] }),
      } as unknown as Database;

      const job: AdminJob = {
        id: 99,
        type: "server.rcon_secret",
        status: "running",
        requestedBySteamId: "76561198000000055",
        targetServerId: 1,
        paramsJson: { secretStagedFile: secretFile },
        resultJson: null,
        errorText: null,
        createdAt: new Date(),
        startedAt: new Date(),
        workerHeartbeatAt: null,
        finishedAt: null,
      };

      await executeClaimedAdminJob(mockDb, job, {
        env,
        r2Uploader: createR2Uploader({}),
        sftpAuth: {},
      });

      expect(existsSync(secretPath)).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reaps orphaned staged files while preserving files referenced by pending jobs", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "wf-reaper-"));
    try {
      const orphanFile = "orphan-old.secret";
      const pendingFile = "pending-job.secret";
      const orphanPath = join(tmpDir, orphanFile);
      const pendingPath = join(tmpDir, pendingFile);
      writeFileSync(orphanPath, "stale");
      writeFileSync(pendingPath, "active");

      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      utimesSync(orphanPath, twoHoursAgo, twoHoursAgo);
      utimesSync(pendingPath, twoHoursAgo, twoHoursAgo);

      const mockDb = {
        update: () => ({
          set: () => ({
            where: () => ({
              returning: async () => [],
            }),
          }),
        }),
        select: () => ({
          from: () => ({
            where: async () => [
              { paramsJson: { secretStagedFile: pendingFile } },
            ],
          }),
        }),
      } as unknown as Database;

      const res = await reapStaleAdminJobsAndUploads(mockDb, {
        uploadDir: tmpDir,
      });

      expect(res.orphanFilesDeleted).toBe(1);
      expect(existsSync(orphanPath)).toBe(false);
      expect(existsSync(pendingPath)).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects archived servers in authenticateServerToken with 403", async () => {
    const token = "wfr_archived_server_token_12345678901234567890";
    const hash = hashApiToken(token);
    const res = await authenticateServerToken(token, async () => ({
      id: 4,
      slug: "old-eu-1",
      name: "Old EU 1",
      region: "eu-west",
      isActive: true,
      archivedAt: new Date("2026-01-01T00:00:00Z"),
      apiTokenHash: hash,
    }));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(403);
    }
  });
});
