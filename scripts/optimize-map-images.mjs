#!/usr/bin/env node
/**
 * Converts raster map screenshots (`.png`, `.jpg`, `.jpeg`) in `apps/web/public/maps`
 * to 1280x720 (16:9) WebP files (`<slug>.webp`), then removes the original source file.
 */

import console from "node:console";
import { existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const mapsDir = path.join(repoRoot, "apps", "web", "public", "maps");

const TARGET_WIDTH = 1280;
const TARGET_HEIGHT = 720;
const WEBP_QUALITY = 82;
const WEBP_EFFORT = 5;
const SOURCE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg"]);

async function loadSharp() {
  const pnpmStoreDir = path.join(repoRoot, "node_modules", ".pnpm");
  if (existsSync(pnpmStoreDir)) {
    const entries = readdirSync(pnpmStoreDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("sharp@"))
      .map((entry) => entry.name)
      .sort()
      .reverse();

    for (const dirName of entries) {
      const sharpRoot = path.join(pnpmStoreDir, dirName, "node_modules", "sharp");
      const esmEntry = path.join(sharpRoot, "dist", "index.mjs");
      if (existsSync(esmEntry)) {
        const mod = await import(pathToFileURL(esmEntry).href);
        return mod.default ?? mod;
      }
      const cjsEntry = path.join(sharpRoot, "lib", "index.js");
      if (existsSync(cjsEntry)) {
        const require = createRequire(import.meta.url);
        const mod = require(cjsEntry);
        return mod.default ?? mod;
      }
    }
  }

  throw new Error(
    "Could not locate sharp under node_modules/.pnpm. Run `pnpm install` first.",
  );
}

function formatKb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

async function main() {
  if (!existsSync(mapsDir)) {
    console.error(`Maps directory not found: ${mapsDir}`);
    process.exit(1);
  }

  const candidates = readdirSync(mapsDir, { withFileTypes: true })
    .filter((entry) => {
      if (!entry.isFile()) {
        return false;
      }
      const ext = path.extname(entry.name).toLowerCase();
      return SOURCE_EXTENSIONS.has(ext);
    })
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  if (candidates.length === 0) {
    console.log("No .png/.jpg/.jpeg map images found to optimize.");
    return;
  }

  const sharp = await loadSharp();

  for (const filename of candidates) {
    const srcPath = path.join(mapsDir, filename);
    const ext = path.extname(filename);
    const slug = path.basename(filename, ext).toLowerCase();
    const destFilename = `${slug}.webp`;
    const destPath = path.join(mapsDir, destFilename);

    const beforeBytes = statSync(srcPath).size;
    const meta = await sharp(srcPath).metadata();

    await sharp(srcPath)
      .resize(TARGET_WIDTH, TARGET_HEIGHT, {
        fit: "cover",
        position: "centre",
        withoutEnlargement: true,
      })
      .webp({
        quality: WEBP_QUALITY,
        effort: WEBP_EFFORT,
      })
      .toFile(destPath);

    const afterBytes = statSync(destPath).size;
    if (afterBytes <= 0) {
      throw new Error(`Generated empty WebP output for ${filename}`);
    }

    const outMeta = await sharp(destPath).metadata();
    unlinkSync(srcPath);

    const srcDims =
      meta.width && meta.height ? `${meta.width}x${meta.height}` : "unknown";
    const outDims =
      outMeta.width && outMeta.height
        ? `${outMeta.width}x${outMeta.height}`
        : "unknown";

    console.log(
      `${filename} (${srcDims}, ${formatKb(beforeBytes)}) -> ${destFilename} (${outDims}, ${formatKb(afterBytes)})`,
    );
  }
}

main().catch((err) => {
  console.error("Failed to optimize map images:", err);
  process.exit(1);
});
