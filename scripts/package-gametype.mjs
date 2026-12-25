#!/usr/bin/env node
/**
 * Stages the Warfork Ranked `duel_ranked` server-side gametype files into:
 *   dist/gametype/duel_ranked/progs/gametypes/
 *
 * Uses unique filenames (`duel_ranked.gt`, `duel_ranked.gtd`, `duel_ranked.as`,
 * and `ranked/ranked_logger.as`) so `sv_pure 1` / `data0_21pure.pk3` never
 * shadows them and clients never download server-only logging code.
 */

import console from "node:console";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const sourceProgsDir = path.join(repoRoot, "gametypes", "warfork_ranked", "progs");
const outDir = path.join(repoRoot, "dist", "gametype");
const bundleDir = path.join(outDir, "duel_ranked");

const REQUIRED_ENTRIES = [
  "progs/gametypes/duel_ranked.gt",
  "progs/gametypes/duel_ranked.gtd",
  "progs/gametypes/duel_ranked.as",
  "progs/gametypes/ranked/ranked_logger.as",
  "progs/gametypes/ranked/ranked_ratings.as",
  "progs/gametypes/ranked/ranked_moderation.as",
  "progs/gametypes/ranked/ranked_clips.as",
  "progs/gametypes/ranked/ranked_series.as",
  "progs/gametypes/ranked/ranked_mappools.as",
];

function main() {
  const entries = REQUIRED_ENTRIES.map((relPosix) => {
    const subPath = relPosix.replace(/^progs\//, "").split("/");
    const fullPath = path.join(sourceProgsDir, ...subPath);
    if (!existsSync(fullPath)) {
      console.error(`Missing required gametype source file: ${fullPath}`);
      process.exit(1);
    }
    return { fullPath, relPosix };
  });

  // Clean and recreate output directory to purge any stale artifacts
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(bundleDir, { recursive: true });

  for (const entry of entries) {
    const destPath = path.join(bundleDir, ...entry.relPosix.split("/"));
    mkdirSync(path.dirname(destPath), { recursive: true });
    copyFileSync(entry.fullPath, destPath);
  }

  console.log("Staged Warfork Ranked duel_ranked gametype files:");
  console.log(`  Output: ${path.relative(repoRoot, bundleDir)}/`);
  console.log("  Entries:");
  for (const entry of entries) {
    const destPath = path.join(bundleDir, ...entry.relPosix.split("/"));
    const size = statSync(destPath).size;
    console.log(`    - ${entry.relPosix} (${size} bytes)`);
  }
}

main();
