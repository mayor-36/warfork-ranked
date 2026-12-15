import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildR2PublicUrl, getWebEnv, type WebEnv } from "./env.js";

const MAP_IMAGE_EXTENSIONS = [".webp", ".jpg", ".jpeg", ".png", ".svg"] as const;
const SAFE_MAP_SLUG_REGEX = /^[a-z0-9_-]+$/;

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

/**
 * Resolves the thumbnail URL for a map, preferring `${R2_PUBLIC_BASE_URL}/${thumbnailR2Key}`
 * when `thumbnailR2Key` is set and falling back to local `/maps/<slug>.<ext>` assets.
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

  const dirs = getMapImageDirectories();
  if (dirs.length === 0) {
    return null;
  }

  for (const ext of MAP_IMAGE_EXTENSIONS) {
    const filename = `${safeSlug}${ext}`;
    for (const dir of dirs) {
      if (existsSync(join(dir, filename))) {
        return `/maps/${filename}`;
      }
    }
  }

  return null;
}
