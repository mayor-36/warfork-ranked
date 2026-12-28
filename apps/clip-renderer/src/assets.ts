import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import {
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { and, eq, isNotNull } from "drizzle-orm";
import { clipHudAssets, maps, type Database } from "@warfork-ranked/db";
import { defaultLogger, type Logger } from "./logger.js";
import type { ClipR2Client } from "./r2.js";

export interface PersistentAssetDescriptor {
  kind: "map_pk3" | "hud_pk3" | "hud_file";
  filename: string;
  r2Key: string;
  expectedSha256: string | null;
}

export interface SyncPersistentAssetsResult {
  synced: string[];
  skipped: string[];
}

export function computeSha256Hex(data: Buffer | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex").toLowerCase();
}

const sha256Cache = new Map<
  string,
  { size: number; mtimeMs: number; sha256: string }
>();

async function computeFileSha256Streaming(filePath: string): Promise<string> {
  const st = await stat(filePath);
  const cached = sha256Cache.get(filePath);
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
    return cached.sha256;
  }
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", resolve);
    stream.on("error", reject);
  });
  const sha256 = hash.digest("hex").toLowerCase();
  sha256Cache.set(filePath, { size: st.size, mtimeMs: st.mtimeMs, sha256 });
  return sha256;
}

async function fileMatchesSha256(
  filePath: string,
  expectedSha256: string | null,
): Promise<boolean> {
  if (!existsSync(filePath)) {
    return false;
  }
  if (!expectedSha256) {
    return true;
  }
  const actual = await computeFileSha256Streaming(filePath);
  return actual === expectedSha256.trim().toLowerCase();
}

function resolveTargetRelativePath(asset: PersistentAssetDescriptor): string {
  const raw = asset.filename;
  if (
    !raw ||
    raw !== raw.trim() ||
    raw.includes("/") ||
    raw.includes("\\") ||
    raw.includes("..") ||
    raw.includes("\0") ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,123}\.(pk3|hud)$/i.test(raw)
  ) {
    throw new Error(`Unsafe persistent asset filename "${asset.filename}".`);
  }
  const lower = raw.toLowerCase();
  if (lower.startsWith("data0_") || lower.startsWith("modules_")) {
    throw new Error(`Stock engine asset override rejected: "${asset.filename}".`);
  }
  const normalizedKey = asset.r2Key.replace(/^\/+/, "");
  if (asset.kind === "hud_file") {
    if (!lower.endsWith(".hud") || !normalizedKey.startsWith("assets/huds/")) {
      throw new Error(
        `HUD file asset "${asset.filename}" (${asset.r2Key}) violates extension/prefix allowlist.`,
      );
    }
    return join("huds", raw);
  }
  if (!lower.endsWith(".pk3")) {
    throw new Error(
      `Archive asset "${asset.filename}" must have .pk3 extension.`,
    );
  }
  if (
    asset.kind === "map_pk3" &&
    !normalizedKey.startsWith("basewf/")
  ) {
    throw new Error(
      `Map pk3 "${asset.filename}" (${asset.r2Key}) must reside under basewf/.`,
    );
  }
  if (
    asset.kind === "hud_pk3" &&
    !normalizedKey.startsWith("assets/huds/") &&
    !normalizedKey.startsWith("basewf/")
  ) {
    throw new Error(
      `HUD pk3 "${asset.filename}" (${asset.r2Key}) must reside under assets/huds/ or basewf/.`,
    );
  }
  return raw;
}

/**
 * Ensures a list of custom map `.pk3` and HUD `.pk3`/`.hud` assets exist
 * permanently on disk in either `clientBasewfDir` (read-only baked client) or
 * `assetsBasewfDir` (persistent writable overlay), verifying SHA-256 and
 * downloading each missing/changed asset at most once.
 */
export async function syncAssetDescriptors(
  assets: readonly PersistentAssetDescriptor[],
  r2Client: Pick<ClipR2Client, "enabled" | "downloadObject">,
  options: {
    clientBasewfDir: string;
    assetsBasewfDir: string;
    logger?: Logger;
  },
): Promise<SyncPersistentAssetsResult> {
  const logger = options.logger ?? defaultLogger;
  await mkdir(options.assetsBasewfDir, { recursive: true });
  await mkdir(join(options.assetsBasewfDir, "huds"), { recursive: true });

  const synced: string[] = [];
  const skipped: string[] = [];

  for (const asset of assets) {
    const relPath = resolveTargetRelativePath(asset);
    const bakedPath = join(options.clientBasewfDir, relPath);
    const overlayPath = join(options.assetsBasewfDir, relPath);

    if (
      (await fileMatchesSha256(bakedPath, asset.expectedSha256)) ||
      (await fileMatchesSha256(overlayPath, asset.expectedSha256))
    ) {
      skipped.push(relPath);
      continue;
    }

    if (!r2Client.enabled) {
      logger.warn("clip_asset_sync_r2_disabled", {
        filename: asset.filename,
        r2Key: asset.r2Key,
      });
      continue;
    }

    let bytes = await r2Client.downloadObject(asset.r2Key);
    let actualSha256 = computeSha256Hex(bytes);
    if (
      asset.expectedSha256 &&
      actualSha256 !== asset.expectedSha256.trim().toLowerCase()
    ) {
      // Retry once in case a concurrent HUD re-upload finished between DB read and R2 fetch
      bytes = await r2Client.downloadObject(asset.r2Key);
      actualSha256 = computeSha256Hex(bytes);
      if (actualSha256 !== asset.expectedSha256.trim().toLowerCase()) {
        throw new Error(
          `SHA-256 mismatch for asset "${asset.filename}" (${asset.r2Key}): expected ${asset.expectedSha256}, got ${actualSha256}.`,
        );
      }
    }

    const tmpPath = `${overlayPath}.tmp_${process.pid}_${Date.now()}_${randomBytes(6).toString("hex")}`;
    try {
      await writeFile(tmpPath, bytes);
      await rename(tmpPath, overlayPath);
      sha256Cache.delete(overlayPath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }

    logger.info("clip_persistent_asset_synced", {
      kind: asset.kind,
      filename: asset.filename,
      r2Key: asset.r2Key,
      sizeBytes: bytes.byteLength,
      sha256: actualSha256,
    });
    synced.push(relPath);
  }

  return { synced, skipped };
}

/**
 * Syncs all active custom map `.pk3`s and active custom HUD `.pk3`/`.hud`
 * assets from PostgreSQL + R2 into persistent on-disk storage.
 */
export async function syncPersistentAssetsFromDb(
  db: Database,
  r2Client: Pick<ClipR2Client, "enabled" | "downloadObject">,
  options: {
    clientBasewfDir: string;
    assetsBasewfDir: string;
    logger?: Logger;
  },
): Promise<SyncPersistentAssetsResult> {
  const [mapRows, hudRows, inactiveHudRows] = await Promise.all([
    db
      .select({
        pk3Filename: maps.pk3Filename,
        pk3R2Key: maps.pk3R2Key,
        pk3Sha256: maps.pk3Sha256,
      })
      .from(maps)
      .where(
        and(
          eq(maps.isActive, true),
          isNotNull(maps.pk3Filename),
          isNotNull(maps.pk3R2Key),
        ),
      ),
    db
      .select({
        filename: clipHudAssets.filename,
        r2Key: clipHudAssets.r2Key,
        sha256: clipHudAssets.sha256,
      })
      .from(clipHudAssets)
      .where(eq(clipHudAssets.isActive, true)),
    db
      .select({
        filename: clipHudAssets.filename,
      })
      .from(clipHudAssets)
      .where(eq(clipHudAssets.isActive, false)),
  ]);

  const logger = options.logger ?? defaultLogger;
  for (const row of inactiveHudRows) {
    try {
      const isHudFile = row.filename.toLowerCase().endsWith(".hud");
      const relPath = resolveTargetRelativePath({
        kind: isHudFile ? "hud_file" : "hud_pk3",
        filename: row.filename,
        r2Key: "",
        expectedSha256: null,
      });
      const overlayPath = join(options.assetsBasewfDir, relPath);
      if (existsSync(overlayPath)) {
        await rm(overlayPath, { force: true });
        sha256Cache.delete(overlayPath);
        logger.info("clip_inactive_hud_pruned", {
          filename: row.filename,
          relPath,
        });
      }
    } catch {
      // Ignore invalid inactive filename
    }
  }

  const descriptors: PersistentAssetDescriptor[] = [];
  for (const row of mapRows) {
    if (row.pk3Filename && row.pk3R2Key) {
      descriptors.push({
        kind: "map_pk3",
        filename: row.pk3Filename,
        r2Key: row.pk3R2Key,
        expectedSha256: row.pk3Sha256,
      });
    }
  }
  for (const row of hudRows) {
    const isHudFile = row.filename.toLowerCase().endsWith(".hud");
    descriptors.push({
      kind: isHudFile ? "hud_file" : "hud_pk3",
      filename: row.filename,
      r2Key: row.r2Key,
      expectedSha256: row.sha256,
    });
  }

  return syncAssetDescriptors(descriptors, r2Client, options);
}

/**
 * Syncs all `basewf/*.pk3` and `assets/huds/*` directly from R2 (used by the
 * one-time `setup-clip-renderer-client.sh` bootstrap even without DB rows).
 */
export async function syncPersistentAssetsFromR2(
  r2Client: Pick<ClipR2Client, "enabled" | "listObjects" | "downloadObject">,
  options: {
    clientBasewfDir: string;
    assetsBasewfDir: string;
    logger?: Logger;
  },
): Promise<SyncPersistentAssetsResult> {
  if (!r2Client.enabled) {
    return { synced: [], skipped: [] };
  }
  const [mapObjs, hudObjs] = await Promise.all([
    r2Client.listObjects("basewf/"),
    r2Client.listObjects("assets/huds/"),
  ]);

  const descriptors: PersistentAssetDescriptor[] = [];
  for (const obj of mapObjs) {
    const filename = basename(obj.key);
    if (filename.toLowerCase().endsWith(".pk3")) {
      descriptors.push({
        kind: "map_pk3",
        filename,
        r2Key: obj.key,
        expectedSha256: null,
      });
    }
  }
  for (const obj of hudObjs) {
    const filename = basename(obj.key);
    const lower = filename.toLowerCase();
    if (lower.endsWith(".pk3") || lower.endsWith(".hud")) {
      descriptors.push({
        kind: lower.endsWith(".hud") ? "hud_file" : "hud_pk3",
        filename,
        r2Key: obj.key,
        expectedSha256: null,
      });
    }
  }

  return syncAssetDescriptors(descriptors, r2Client, options);
}

/**
 * Prepares an isolated per-job `HOME` directory for `warfork.x86_64`,
 * symlinking persistent custom `.pk3` maps/HUDs and `.hud` files from
 * `assetsBasewfDir` into `<home>/.local/share/warfork-2.1/basewf` so stock
 * `/opt/warfork-client` stays strictly read-only and custom assets are never
 * re-copied per render.
 */
export async function prepareJobHomeBasewf(
  jobScratchDir: string,
  assetsBasewfDir: string,
): Promise<{ homeDir: string; homeBasewfDir: string; demosDir: string }> {
  const homeDir = join(jobScratchDir, "home");
  const homeBasewfDir = join(homeDir, ".local", "share", "warfork-2.1", "basewf");
  const demosDir = join(homeBasewfDir, "demos");
  const hudsDir = join(homeBasewfDir, "huds");
  const aviDir = join(homeBasewfDir, "avi");

  await mkdir(demosDir, { recursive: true });
  await mkdir(hudsDir, { recursive: true });
  await mkdir(aviDir, { recursive: true });

  if (existsSync(assetsBasewfDir)) {
    const rootEntries = await readdir(assetsBasewfDir, { withFileTypes: true });
    for (const entry of rootEntries) {
      if (
        (entry.isFile() || entry.isSymbolicLink()) &&
        entry.name.toLowerCase().endsWith(".pk3")
      ) {
        const dest = join(homeBasewfDir, entry.name);
        if (!existsSync(dest)) {
          await symlink(join(assetsBasewfDir, entry.name), dest);
        }
      }
    }

    const persistentHudsDir = join(assetsBasewfDir, "huds");
    if (existsSync(persistentHudsDir)) {
      const hudEntries = await readdir(persistentHudsDir, {
        withFileTypes: true,
      });
      for (const entry of hudEntries) {
        if (
          (entry.isFile() || entry.isSymbolicLink()) &&
          entry.name.toLowerCase().endsWith(".hud")
        ) {
          const dest = join(hudsDir, entry.name);
          if (!existsSync(dest)) {
            await symlink(join(persistentHudsDir, entry.name), dest);
          }
        }
      }
    }
  }

  return { homeDir, homeBasewfDir, demosDir };
}
