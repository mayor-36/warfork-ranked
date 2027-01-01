#!/usr/bin/env node
/**
 * Builds `dist/community-kit/warfork-ranked-community-kit.tar.gz` using pure
 * Node.js (zero external dependencies) so community server hosts can download
 * a single self-contained archive containing:
 *   - `progs/gametypes/...` (`duel_ranked` & `dm_ranked` AngelScript gametypes)
 *   - `wf_ranked_veto_v1.pk3` (clickable RML veto overlay)
 *   - `sidecar/warfork_ranked_sidecar.py`
 *   - `sidecar/warfork-ranked-sidecar.service`
 *   - `README.txt`
 */

import { Buffer } from "node:buffer";
import console from "node:console";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { buildVetoUiPak } from "./build-veto-ui-pak.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const KIT_FILES = [
  {
    src: path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes", "duel_ranked.gt"),
    dest: "warfork-ranked-community-kit/progs/gametypes/duel_ranked.gt",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes", "duel_ranked.gtd"),
    dest: "warfork-ranked-community-kit/progs/gametypes/duel_ranked.gtd",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes", "duel_ranked.as"),
    dest: "warfork-ranked-community-kit/progs/gametypes/duel_ranked.as",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes", "ranked", "ranked_logger.as"),
    dest: "warfork-ranked-community-kit/progs/gametypes/ranked/ranked_logger.as",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes", "ranked", "ranked_ratings.as"),
    dest: "warfork-ranked-community-kit/progs/gametypes/ranked/ranked_ratings.as",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes", "ranked", "ranked_moderation.as"),
    dest: "warfork-ranked-community-kit/progs/gametypes/ranked/ranked_moderation.as",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes", "ranked", "ranked_clips.as"),
    dest: "warfork-ranked-community-kit/progs/gametypes/ranked/ranked_clips.as",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes", "ranked", "ranked_series.as"),
    dest: "warfork-ranked-community-kit/progs/gametypes/ranked/ranked_series.as",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes", "ranked", "ranked_mappools.as"),
    dest: "warfork-ranked-community-kit/progs/gametypes/ranked/ranked_mappools.as",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes", "ranked", "ranked_veto.as"),
    dest: "warfork-ranked-community-kit/progs/gametypes/ranked/ranked_veto.as",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes", "ranked", "ranked_vote_filter.as"),
    dest: "warfork-ranked-community-kit/progs/gametypes/ranked/ranked_vote_filter.as",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes", "ranked", "ranked_handicap.as"),
    dest: "warfork-ranked-community-kit/progs/gametypes/ranked/ranked_handicap.as",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes", "ranked", "ranked_console_say.as"),
    dest: "warfork-ranked-community-kit/progs/gametypes/ranked/ranked_console_say.as",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes", "ranked", "ranked_tips.as"),
    dest: "warfork-ranked-community-kit/progs/gametypes/ranked/ranked_tips.as",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes", "ranked", "ranked_client_settings.as"),
    dest: "warfork-ranked-community-kit/progs/gametypes/ranked/ranked_client_settings.as",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes", "dm_ranked.gt"),
    dest: "warfork-ranked-community-kit/progs/gametypes/dm_ranked.gt",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes", "dm_ranked.gtd"),
    dest: "warfork-ranked-community-kit/progs/gametypes/dm_ranked.gtd",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes", "dm_ranked.as"),
    dest: "warfork-ranked-community-kit/progs/gametypes/dm_ranked.as",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes", "ranked", "ranked_dm_logger.as"),
    dest: "warfork-ranked-community-kit/progs/gametypes/ranked/ranked_dm_logger.as",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes", "ranked", "ranked_dm_mod_bridge.as"),
    dest: "warfork-ranked-community-kit/progs/gametypes/ranked/ranked_dm_mod_bridge.as",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "dist", "gametype", "duel_ranked", "wf_ranked_veto_v1.pk3"),
    dest: "warfork-ranked-community-kit/wf_ranked_veto_v1.pk3",
    mode: 0o644,
  },
  {
    src: path.join(repoRoot, "sidecar", "warfork_ranked_sidecar.py"),
    dest: "warfork-ranked-community-kit/sidecar/warfork_ranked_sidecar.py",
    mode: 0o755,
  },
  {
    src: path.join(repoRoot, "sidecar", "warfork-ranked-sidecar.service"),
    dest: "warfork-ranked-community-kit/sidecar/warfork-ranked-sidecar.service",
    mode: 0o644,
  },
];

const README_TXT = `Warfork Ranked — Community Server Setup Kit
===========================================

Contents:
  - progs/gametypes/...              Server-side duel_ranked & dm_ranked gametypes
  - wf_ranked_veto_v1.pk3            Pure-safe clickable RML veto overlay pak (FastDL)
  - sidecar/warfork_ranked_sidecar.py Python 3 (stdlib-only) match/ratings sync daemon
  - sidecar/warfork-ranked-sidecar.service Systemd unit file

Quick Install (Linux / Dedicated Warfork Server)
------------------------------------------------
1. Copy the gametype files and veto UI pak into your Warfork server's basewf/ folder:
     cp -r progs /home/warfork/.local/share/warfork-2.1/basewf/
     cp wf_ranked_veto_v1.pk3 /home/warfork/.local/share/warfork-2.1/basewf/

2. Add the ranked settings to your server.cfg / dedicated_autoexec.cfg
   (using the exact server slug provided by the Warfork Ranked admin):
     set sv_ip6 ""
     set sv_useSteamAuth "1"
     set g_autorecord "1"
     set g_autorecord_maxdemos "200"
     set wf_ranked_server_slug "<YOUR_SERVER_SLUG>"
     set wf_ranked_steamid_key "steam_id"
     set g_gametype "duel_ranked"
     set g_disable_vote_gametype "1"
     set g_disable_vote_numbots "1"
     set g_disable_vote_maxteamplayers "1"
     set wf_ranked_veto_ui "1"
     set wf_ranked_veto_postmatch_vote "0"

3. Install the sidecar daemon (Python 3.9+, zero pip packages required):
     sudo mkdir -p /opt/warfork-ranked-sidecar /etc/warfork-ranked
     sudo cp sidecar/warfork_ranked_sidecar.py /opt/warfork-ranked-sidecar/
     sudo chmod 755 /opt/warfork-ranked-sidecar/warfork_ranked_sidecar.py

4. Save the sidecar.json config provided by the Warfork Ranked admin to:
     /etc/warfork-ranked/sidecar.json
   Lock down permissions so only the warfork user can read the API token:
     sudo chown warfork:warfork /etc/warfork-ranked/sidecar.json
     sudo chmod 600 /etc/warfork-ranked/sidecar.json

5. Enable and start the systemd service:
     sudo cp sidecar/warfork-ranked-sidecar.service /etc/systemd/system/
     sudo systemctl daemon-reload
     sudo systemctl enable --now warfork-ranked-sidecar
     sudo journalctl -u warfork-ranked-sidecar -n 20 --no-pager

6. Restart your Warfork server and verify in console logs:
     [warfork-ranked] Match logger active (serverSlug=<YOUR_SERVER_SLUG>, variant=duel_ranked)
`;

function writeOctal(buf, offset, length, value) {
  const str = value.toString(8).padStart(length - 1, "0");
  buf.write(str.slice(-(length - 1)), offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

function createTarHeader(entryName, size, mode, mtimeSec) {
  const header = Buffer.alloc(512, 0);
  if (Buffer.byteLength(entryName, "utf8") > 100) {
    throw new Error(`Tar entry name exceeds 100 bytes: ${entryName}`);
  }
  header.write(entryName, 0, 100, "utf8");
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0); // uid
  writeOctal(header, 116, 8, 0); // gid
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, mtimeSec);
  // Checksum placeholder: 8 spaces
  header.fill(0x20, 148, 156);
  header[156] = 0x30; // '0' regular file
  header.write("ustar", 257, 5, "ascii");
  header[262] = 0;
  header.write("00", 263, 2, "ascii");

  let checksum = 0;
  for (let i = 0; i < 512; i++) {
    checksum += header[i];
  }
  const chkStr = checksum.toString(8).padStart(6, "0");
  header.write(chkStr, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function buildTarArchive(entries) {
  const chunks = [];
  const mtimeSec = Math.floor(Date.now() / 1000);
  for (const entry of entries) {
    chunks.push(createTarHeader(entry.name, entry.data.byteLength, entry.mode, mtimeSec));
    chunks.push(entry.data);
    const remainder = entry.data.byteLength % 512;
    if (remainder !== 0) {
      chunks.push(Buffer.alloc(512 - remainder, 0));
    }
  }
  // End-of-archive: two 512-byte zero blocks
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

function assertGtReferencesPackaged() {
  const destSet = new Set(KIT_FILES.map((item) => item.dest));
  const gtDir = path.join(repoRoot, "gametypes", "warfork_ranked", "progs", "gametypes");
  for (const gtFile of ["duel_ranked.gt", "dm_ranked.gt"]) {
    const gtPath = path.join(gtDir, gtFile);
    const content = readFileSync(gtPath, "utf8");
    const refs = content
      .split(/\r?\n/)
      .map((line) => line.replace(/;.*$/, "").trim())
      .filter((line) => line.startsWith("ranked/") && line.endsWith(".as"));
    for (const ref of refs) {
      const expectedDest = `warfork-ranked-community-kit/progs/gametypes/${ref}`;
      if (!destSet.has(expectedDest)) {
        throw new Error(
          `Community kit is missing ${ref} referenced by ${gtFile} (expected ${expectedDest})`,
        );
      }
    }
  }
}

function main() {
  assertGtReferencesPackaged();

  const duelStageDir = path.join(repoRoot, "dist", "gametype", "duel_ranked");
  const { vetoPakPath, levelshotsPakPath } = buildVetoUiPak({
    outDir: duelStageDir,
  });

  const entries = [];
  for (const item of KIT_FILES) {
    const srcPath =
      item.dest === "warfork-ranked-community-kit/wf_ranked_veto_v1.pk3" &&
      vetoPakPath
        ? vetoPakPath
        : item.src;
    if (!existsSync(srcPath)) {
      console.error(`Missing community kit source file: ${srcPath}`);
      process.exit(1);
    }
    entries.push({
      name: item.dest,
      data: readFileSync(srcPath),
      mode: item.mode,
    });
  }
  if (levelshotsPakPath && existsSync(levelshotsPakPath)) {
    const levelshotsDest = `warfork-ranked-community-kit/${path.basename(levelshotsPakPath)}`;
    if (!entries.some((e) => e.name === levelshotsDest)) {
      entries.push({
        name: levelshotsDest,
        data: readFileSync(levelshotsPakPath),
        mode: 0o644,
      });
    }
  }
  entries.push({
    name: "warfork-ranked-community-kit/README.txt",
    data: Buffer.from(README_TXT, "utf8"),
    mode: 0o644,
  });

  const tarBuffer = buildTarArchive(entries);
  const gzBuffer = gzipSync(tarBuffer, { level: 9 });

  const outDir = path.join(repoRoot, "dist", "community-kit");
  mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, "warfork-ranked-community-kit.tar.gz");
  writeFileSync(outPath, gzBuffer);

  console.log(
    `Packaged community server kit: ${path.relative(repoRoot, outPath)} (${gzBuffer.byteLength} bytes, ${entries.length} files)`,
  );
}

main();
