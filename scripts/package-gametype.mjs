#!/usr/bin/env node
/**
 * Stages the Warfork Ranked `duel_ranked` and `dm_ranked` server-side gametype
 * files into:
 *   dist/gametype/duel_ranked/progs/gametypes/
 *   dist/gametype/dm_ranked/progs/gametypes/
 *
 * Uses unique filenames (`duel_ranked.*`, `dm_ranked.*`, and `ranked/*.as`) so
 * `sv_pure 1` / `data0_21pure.pk3` never shadows them and clients never
 * download server-only logging/veto code.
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

import { buildVetoUiPak } from "./build-veto-ui-pak.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const sourceProgsDir = path.join(repoRoot, "gametypes", "warfork_ranked", "progs");
const outDir = path.join(repoRoot, "dist", "gametype");

const BUNDLES = [
  {
    name: "duel_ranked",
    entries: [
      "progs/gametypes/duel_ranked.gt",
      "progs/gametypes/duel_ranked.gtd",
      "progs/gametypes/duel_ranked.as",
      "progs/gametypes/ranked/ranked_logger.as",
      "progs/gametypes/ranked/ranked_ratings.as",
      "progs/gametypes/ranked/ranked_moderation.as",
      "progs/gametypes/ranked/ranked_clips.as",
      "progs/gametypes/ranked/ranked_series.as",
      "progs/gametypes/ranked/ranked_mappools.as",
      "progs/gametypes/ranked/ranked_veto.as",
      "progs/gametypes/ranked/ranked_vote_filter.as",
      "progs/gametypes/ranked/ranked_handicap.as",
      "progs/gametypes/ranked/ranked_console_say.as",
      "progs/gametypes/ranked/ranked_tips.as",
      "progs/gametypes/ranked/ranked_client_settings.as",
    ],
  },
  {
    name: "dm_ranked",
    entries: [
      "progs/gametypes/dm_ranked.gt",
      "progs/gametypes/dm_ranked.gtd",
      "progs/gametypes/dm_ranked.as",
      "progs/gametypes/ranked/ranked_dm_logger.as",
      "progs/gametypes/ranked/ranked_dm_mod_bridge.as",
      "progs/gametypes/ranked/ranked_moderation.as",
      "progs/gametypes/ranked/ranked_console_say.as",
    ],
  },
];

function main() {
  const resolvedBundles = BUNDLES.map((bundle) => {
    const entries = bundle.entries.map((relPosix) => {
      const subPath = relPosix.replace(/^progs\//, "").split("/");
      const fullPath = path.join(sourceProgsDir, ...subPath);
      if (!existsSync(fullPath)) {
        console.error(`Missing required gametype source file: ${fullPath}`);
        process.exit(1);
      }
      return { fullPath, relPosix };
    });
    return { name: bundle.name, bundleDir: path.join(outDir, bundle.name), entries };
  });

  // Clean and recreate output directory to purge any stale artifacts
  rmSync(outDir, { recursive: true, force: true });

  for (const bundle of resolvedBundles) {
    mkdirSync(bundle.bundleDir, { recursive: true });
    for (const entry of bundle.entries) {
      const destPath = path.join(bundle.bundleDir, ...entry.relPosix.split("/"));
      mkdirSync(path.dirname(destPath), { recursive: true });
      copyFileSync(entry.fullPath, destPath);
    }

    console.log(`Staged Warfork Ranked ${bundle.name} gametype files:`);
    console.log(`  Output: ${path.relative(repoRoot, bundle.bundleDir)}/`);
    console.log("  Entries:");
    for (const entry of bundle.entries) {
      const destPath = path.join(bundle.bundleDir, ...entry.relPosix.split("/"));
      const size = statSync(destPath).size;
      console.log(`    - ${entry.relPosix} (${size} bytes)`);
    }

    if (bundle.name === "duel_ranked") {
      const { vetoPakPath, levelshotsPakPath } = buildVetoUiPak({ outDir: bundle.bundleDir });
      console.log(
        `    - ${path.basename(vetoPakPath)} (${statSync(vetoPakPath).size} bytes)`,
      );
      if (levelshotsPakPath) {
        console.log(
          `    - ${path.basename(levelshotsPakPath)} (${statSync(levelshotsPakPath).size} bytes)`,
        );
      }
    }
  }
}

main();
