import { existsSync, readdirSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildR2PublicUrl, getWebEnv, type WebEnv } from "./env.js";

const MAP_IMAGE_EXTENSIONS = [".webp", ".jpg", ".jpeg", ".png", ".svg"] as const;
const SAFE_MAP_SLUG_REGEX = /^[a-z0-9_-]+$/;

let cachedLocalMapImages: Map<string, string> | null = null;

function getMapImageDirectories(): string[] {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    // Production standalone Node build (`apps/web/dist/server/...` -> `apps/web/dist/client/maps`)
    resolve(currentDir, "../../dist/client/maps"),
    resolve(currentDir, "../client/maps"),
    // Dev / source tree (`apps/web/src/lib` -> `apps/web/public/maps`)
    resolve(currentDir, "../../public/maps"),
    resolve(currentDir, "../../../public/maps"),
    // Working directory fallbacks
    resolve(process.cwd(), "apps/web/dist/client/maps"),
    resolve(process.cwd(), "apps/web/public/maps"),
    resolve(process.cwd(), "dist/client/maps"),
    resolve(process.cwd(), "public/maps"),
  ];

  return Array.from(new Set(candidates)).filter((dir) => existsSync(dir));
}

function getLocalMapImageIndex(): Map<string, string> {
  if (cachedLocalMapImages !== null) {
    return cachedLocalMapImages;
  }

  const index = new Map<string, string>();
  const rankBySlug = new Map<string, number>();
  const dirs = getMapImageDirectories();

  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }

    for (const filename of entries) {
      const ext = extname(filename).toLowerCase();
      const extRank = (MAP_IMAGE_EXTENSIONS as readonly string[]).indexOf(ext);
      if (extRank === -1) {
        continue;
      }
      const slug = filename.slice(0, filename.length - ext.length).toLowerCase();
      if (!SAFE_MAP_SLUG_REGEX.test(slug)) {
        continue;
      }
      const existingRank = rankBySlug.get(slug);
      if (existingRank === undefined || extRank < existingRank) {
        rankBySlug.set(slug, extRank);
        index.set(slug, `/maps/${filename}`);
      }
    }
  }

  cachedLocalMapImages = index;
  return index;
}

export function clearMapImageCache(): void {
  cachedLocalMapImages = null;
}

/**
 * Resolves the thumbnail URL for a map, preferring `${R2_PUBLIC_BASE_URL}/${thumbnailR2Key}`
 * when `thumbnailR2Key` is set and falling back to cached local `/maps/<slug>.<ext>` assets.
 */
export function resolveMapImageUrl(
  slug: string,
  thumbnailR2Key?: string | null,
  env: WebEnv = getWebEnv(),
): string | null {
  if (thumbnailR2Key) {
    const r2Url = buildR2PublicUrl(thumbnailR2Key, env);
    if (r2Url) {
      return r2Url;
    }
  }

  const safeSlug = slug.trim().toLowerCase();
  if (!SAFE_MAP_SLUG_REGEX.test(safeSlug)) {
    return null;
  }

  return getLocalMapImageIndex().get(safeSlug) ?? null;
}
