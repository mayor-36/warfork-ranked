#!/usr/bin/env node
/**
 * Builds the pure-safe client UI overlay PK3 archive(s) for `duel_ranked`:
 *   - `wf_ranked_veto_v1.pk3` containing `ui/porkui/wf_ranked_veto_v1.rml`
 *   - `wf_ranked_levelshots_v1.pk3` (optional) if `.jpg` files exist under `levelshotsDir`
 *
 * Uses a zero-dependency standard PKZIP writer compatible with Qfusion/minizip.
 */

import { Buffer } from "node:buffer";
import console from "node:console";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

const DEFAULT_OUT_DIR = path.join(repoRoot, "dist", "gametype", "duel_ranked");
const DEFAULT_RML_PATH = path.join(
  repoRoot,
  "gametypes",
  "warfork_ranked",
  "ui",
  "porkui",
  "wf_ranked_veto_v1.rml",
);
const DEFAULT_LEVELSHOTS_DIR = path.join(
  repoRoot,
  "gametypes",
  "warfork_ranked",
  "gfx",
  "wf_ranked_levelshots",
);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function getDosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((date.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function buildZipArchive(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const { dosTime, dosDate } = getDosDateTime();

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, "/"), "utf8");
    const rawData = entry.data;
    const checksum = crc32(rawData);
    const deflated = deflateRawSync(rawData, { level: 9 });
    const useDeflate = deflated.byteLength < rawData.byteLength;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : rawData;

    const localHeader = Buffer.alloc(30 + nameBuf.byteLength);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.byteLength, 18);
    localHeader.writeUInt32LE(rawData.byteLength, 22);
    localHeader.writeUInt16LE(nameBuf.byteLength, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field length
    nameBuf.copy(localHeader, 30);

    localParts.push(localHeader, payload);

    const centralHeader = Buffer.alloc(46 + nameBuf.byteLength);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory file header signature
    centralHeader.writeUInt16LE(20, 4); // Version made by
    centralHeader.writeUInt16LE(20, 6); // Version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.byteLength, 20);
    centralHeader.writeUInt32LE(rawData.byteLength, 24);
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra length
    centralHeader.writeUInt16LE(0, 32); // Comment length
    centralHeader.writeUInt16LE(0, 34); // Disk number start
    centralHeader.writeUInt16LE(0, 36); // Internal attributes
    centralHeader.writeUInt32LE(0, 38); // External attributes
    centralHeader.writeUInt32LE(offset, 42); // Relative offset of local header
    nameBuf.copy(centralHeader, 46);

    centralParts.push(centralHeader);
    offset += localHeader.byteLength + payload.byteLength;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  eocd.writeUInt16LE(0, 4); // Number of this disk
  eocd.writeUInt16LE(0, 6); // Disk where central directory starts
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // Comment length

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

export function buildVetoUiPak({
  outDir = DEFAULT_OUT_DIR,
  levelshotsDir = DEFAULT_LEVELSHOTS_DIR,
} = {}) {
  if (!existsSync(DEFAULT_RML_PATH)) {
    throw new Error(`Missing required veto UI RML file: ${DEFAULT_RML_PATH}`);
  }

  mkdirSync(outDir, { recursive: true });

  const vetoPakPath = path.join(outDir, "wf_ranked_veto_v1.pk3");
  const rmlData = readFileSync(DEFAULT_RML_PATH);
  const vetoZip = buildZipArchive([
    {
      name: "ui/porkui/wf_ranked_veto_v1.rml",
      data: rmlData,
    },
  ]);
  writeFileSync(vetoPakPath, vetoZip);

  let levelshotsPakPath = null;
  if (levelshotsDir && existsSync(levelshotsDir)) {
    const jpgFiles = readdirSync(levelshotsDir)
      .filter((name) => name.toLowerCase().endsWith(".jpg"))
      .sort()
      .filter((name) => {
        const full = path.join(levelshotsDir, name);
        return statSync(full).isFile();
      });

    if (jpgFiles.length > 0) {
      levelshotsPakPath = path.join(outDir, "wf_ranked_levelshots_v1.pk3");
      const entries = jpgFiles.map((name) => ({
        name: `gfx/wf_ranked_levelshots/${name}`,
        data: readFileSync(path.join(levelshotsDir, name)),
      }));
      writeFileSync(levelshotsPakPath, buildZipArchive(entries));
    }
  }

  return { vetoPakPath, levelshotsPakPath };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out-dir" && i + 1 < argv.length) {
      opts.outDir = path.resolve(argv[++i]);
    } else if (arg === "--levelshots-dir" && i + 1 < argv.length) {
      opts.levelshotsDir = path.resolve(argv[++i]);
    }
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const opts = parseCliArgs(process.argv.slice(2));
  const { vetoPakPath, levelshotsPakPath } = buildVetoUiPak(opts);
  console.log(`Built ${path.relative(repoRoot, vetoPakPath)} (${statSync(vetoPakPath).size} bytes)`);
  if (levelshotsPakPath) {
    console.log(
      `Built ${path.relative(repoRoot, levelshotsPakPath)} (${statSync(levelshotsPakPath).size} bytes)`,
    );
  }
}
