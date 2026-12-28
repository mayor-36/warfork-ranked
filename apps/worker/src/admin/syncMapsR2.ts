import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { maps, type Database } from "@warfork-ranked/db";
import { defaultLogger, type Logger } from "../logger.js";
import type { R2FullUploader, R2ObjectSummary } from "../storage/r2.js";

const THUMB_CANDIDATES: ReadonlyArray<{
  ext: "webp" | "jpg" | "png";
  fileExt: string;
  contentType: string;
}> = [
  { ext: "webp", fileExt: ".webp", contentType: "image/webp" },
  { ext: "jpg", fileExt: ".jpg", contentType: "image/jpeg" },
  { ext: "jpg", fileExt: ".jpeg", contentType: "image/jpeg" },
  { ext: "png", fileExt: ".png", contentType: "image/png" },
];

export interface SyncMapsR2Deps {
  r2Uploader: R2FullUploader;
  localThumbnailsDir?: string;
  logger?: Logger;
}

export interface SyncMapsR2Result {
  linkedPk3s: string[];
  uploadedThumbnails: string[];
  linkedThumbnails: string[];
  unchanged: number;
}

/**
 * Matches a Warfork map slug against `basewf/*.pk3` object keys.
 * Supports `map_<slug>.pk3`, `map_<slug>_*.pk3`, and `<slug>.pk3` (case-insensitive),
 * preferring the lexicographically latest version when multiple builds exist.
 */
export function findMatchingPk3Object(
  slug: string,
  pk3Objects: readonly R2ObjectSummary[],
  allKnownSlugs?: ReadonlySet<string>,
): R2ObjectSummary | null {
  const cleanSlug = slug.trim().toLowerCase();
  if (!cleanSlug) {
    return null;
  }

  const exactDirect = `${cleanSlug}.pk3`;
  const exactPrefixed = `map_${cleanSlug}.pk3`;
  const versionPrefix = `map_${cleanSlug}_`;

  const matches = pk3Objects
    .filter((obj) => {
      const base = (obj.key.split("/").pop() ?? "").toLowerCase();
      if (!base.endsWith(".pk3")) {
        return false;
      }
      if (base === exactDirect || base === exactPrefixed) {
        return true;
      }
      if (!base.startsWith(versionPrefix)) {
        return false;
      }
      // Prevent sibling slug prefix collisions (e.g. `wfdm1` matching `map_wfdm1_pro.pk3`
      // when `wfdm1_pro` is its own registered map slug).
      if (allKnownSlugs) {
        for (const other of allKnownSlugs) {
          if (other.length > cleanSlug.length && other.startsWith(`${cleanSlug}_`)) {
            if (
              base === `${other}.pk3` ||
              base === `map_${other}.pk3` ||
              base.startsWith(`map_${other}_`)
            ) {
              return false;
            }
          }
        }
      }
      return true;
    })
    .sort((a, b) => a.key.localeCompare(b.key));

  return matches.length > 0 ? matches[matches.length - 1]! : null;
}

/**
 * Synchronizes PostgreSQL `maps` metadata with Cloudflare R2:
 * 1. Discovers `basewf/*.pk3` objects in R2 and backfills `pk3_filename`, `pk3_r2_key`,
 *    `pk3_size_bytes`, and `pk3_sha256` for matching maps.
 * 2. Links existing `maps/thumbnails/<slug>.<ext>` objects in R2 or uploads local
 *    bundled thumbnails (`.webp` / `.jpg` / `.png`) to R2.
 */
export async function syncMapsWithR2(
  db: Database,
  deps: SyncMapsR2Deps,
): Promise<SyncMapsR2Result> {
  const logger = deps.logger ?? defaultLogger;
  if (!deps.r2Uploader.enabled) {
    throw new Error(
      "Cloudflare R2 is not configured on the worker; cannot sync maps.",
    );
  }

  const [mapRows, pk3Objects, thumbObjects] = await Promise.all([
    db.select().from(maps),
    deps.r2Uploader.listObjects("basewf/"),
    deps.r2Uploader.listObjects("maps/thumbnails/"),
  ]);

  const existingThumbBySlug = new Map<string, string>();
  for (const obj of thumbObjects) {
    const filename = (obj.key.split("/").pop() ?? "").toLowerCase();
    const match = /^([a-z0-9_-]+)\.(webp|jpg|jpeg|png)$/.exec(filename);
    if (match?.[1]) {
      const slug = match[1];
      // Prefer .webp if multiple formats exist
      if (!existingThumbBySlug.has(slug) || match[2] === "webp") {
        existingThumbBySlug.set(slug, obj.key);
      }
    }
  }

  const linkedPk3s: string[] = [];
  const uploadedThumbnails: string[] = [];
  const linkedThumbnails: string[] = [];
  let unchanged = 0;

  const allKnownSlugs = new Set(
    mapRows.map((row) => row.slug.trim().toLowerCase()).filter(Boolean),
  );

  for (const mapRow of mapRows) {
    const slug = mapRow.slug.trim().toLowerCase();
    const updates: Partial<typeof maps.$inferInsert> = {};
    let changed = false;

    // 1. Link basewf/*.pk3 if present in R2 (also re-sync if size changed in R2)
    const matchedPk3 = findMatchingPk3Object(slug, pk3Objects, allKnownSlugs);
    if (
      matchedPk3 &&
      (mapRow.pk3R2Key !== matchedPk3.key ||
        !mapRow.pk3Sha256 ||
        !mapRow.pk3Filename ||
        (matchedPk3.size > 0 && mapRow.pk3SizeBytes !== matchedPk3.size))
    ) {
      const body = await deps.r2Uploader.downloadObject(matchedPk3.key);
      const sha256 = createHash("sha256").update(body).digest("hex");
      const filename = matchedPk3.key.split("/").pop() ?? matchedPk3.key;
      updates.pk3Filename = filename;
      updates.pk3R2Key = matchedPk3.key;
      updates.pk3SizeBytes = body.byteLength;
      updates.pk3Sha256 = sha256;
      linkedPk3s.push(`${slug} (${filename})`);
      changed = true;
    }

    // 2. Link existing R2 thumbnail or upload local bundled thumbnail
    if (!mapRow.thumbnailR2Key) {
      const existingR2Thumb = existingThumbBySlug.get(slug);
      if (existingR2Thumb) {
        updates.thumbnailR2Key = existingR2Thumb;
        linkedThumbnails.push(slug);
        changed = true;
      } else if (deps.localThumbnailsDir && existsSync(deps.localThumbnailsDir)) {
        for (const candidate of THUMB_CANDIDATES) {
          const localPath = join(
            deps.localThumbnailsDir,
            `${slug}${candidate.fileExt}`,
          );
          if (existsSync(localPath)) {
            const body = await readFile(localPath);
            const r2Key = await deps.r2Uploader.uploadMapThumbnail({
              slug,
              ext: candidate.ext,
              contentType: candidate.contentType,
              body,
            });
            if (r2Key) {
              updates.thumbnailR2Key = r2Key;
              uploadedThumbnails.push(slug);
              changed = true;
            }
            break;
          }
        }
      }
    }

    if (changed) {
      updates.updatedAt = new Date();
      await db.update(maps).set(updates).where(eq(maps.slug, mapRow.slug));
    } else {
      unchanged += 1;
    }
  }

  logger.info("maps_r2_sync_completed", {
    linkedPk3s: linkedPk3s.length,
    uploadedThumbnails: uploadedThumbnails.length,
    linkedThumbnails: linkedThumbnails.length,
    unchanged,
  });

  return {
    linkedPk3s,
    uploadedThumbnails,
    linkedThumbnails,
    unchanged,
  };
}
