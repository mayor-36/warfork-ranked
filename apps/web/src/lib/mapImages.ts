import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
 * Resolves the public `/maps/<slug>.<ext>` URL for a map thumbnail if present on disk.
 * Raster formats (`.webp`, `.jpg`, `.jpeg`, `.png`) take precedence over `.svg` placeholders.
 */
export function resolveMapImageUrl(slug: string): string | null {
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
