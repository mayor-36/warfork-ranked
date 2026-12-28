import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export const MAX_THUMBNAIL_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_PK3_BYTES = 120 * 1024 * 1024; // 120 MB
export const MAX_MATCH_JSON_BYTES = 256 * 1024; // 256 KB
export const MAX_DEMO_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB

export type ThumbnailExt = "webp" | "jpg" | "png";

export interface ValidatedThumbnail {
  ext: ThumbnailExt;
  contentType: string;
  buffer: Buffer;
}

export function validateThumbnailUpload(
  filename: string,
  buffer: Buffer,
): ValidatedThumbnail {
  if (buffer.byteLength === 0) {
    throw new Error("Thumbnail file is empty.");
  }
  if (buffer.byteLength > MAX_THUMBNAIL_BYTES) {
    throw new Error("Thumbnail exceeds 5 MB maximum size.");
  }

  const lower = filename.trim().toLowerCase();
  if (lower.endsWith(".webp")) {
    const isWebp =
      buffer.byteLength >= 12 &&
      buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
      buffer.subarray(8, 12).toString("ascii") === "WEBP";
    if (!isWebp) {
      throw new Error("File extension .webp does not match WebP magic bytes.");
    }
    return { ext: "webp", contentType: "image/webp", buffer };
  }

  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) {
    const isJpeg =
      buffer.byteLength >= 3 &&
      buffer[0] === 0xff &&
      buffer[1] === 0xd8 &&
      buffer[2] === 0xff;
    if (!isJpeg) {
      throw new Error("File extension .jpg does not match JPEG magic bytes.");
    }
    return { ext: "jpg", contentType: "image/jpeg", buffer };
  }

  if (lower.endsWith(".png")) {
    const isPng =
      buffer.byteLength >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47;
    if (!isPng) {
      throw new Error("File extension .png does not match PNG magic bytes.");
    }
    return { ext: "png", contentType: "image/png", buffer };
  }

  throw new Error(
    "Unsupported thumbnail format; allowed extensions: .webp, .jpg, .jpeg, .png.",
  );
}

const MAX_ZIP_ENTRIES = 2048;
const MAX_ZIP_UNCOMPRESSED_BYTES = 256 * 1024 * 1024; // 256 MB
const ALLOWED_HUD_PK3_EXTENSIONS = new Set([
  ".hud",
  ".png",
  ".tga",
  ".jpg",
  ".jpeg",
  ".webp",
  ".ttf",
  ".otf",
  ".shader",
  ".txt",
]);

interface ZipCentralEntry {
  name: string;
  uncompressedSize: number;
}

function parseZipCentralDirectory(buffer: Buffer): ZipCentralEntry[] {
  if (buffer.byteLength < 22) {
    throw new Error("Invalid ZIP/PK3 archive: file too small.");
  }
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from end of buffer,
  // verifying that eocdOffset + 22 + commentLen === buffer.byteLength (prevents trailing EOCD spoofing).
  const minEocdOffset = Math.max(0, buffer.byteLength - 65_557);
  let eocdOffset = -1;
  for (let i = buffer.byteLength - 22; i >= minEocdOffset; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buffer.byteLength) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP/PK3 archive: missing valid End of Central Directory.");
  }

  const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buffer.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocdOffset + 8);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (
    diskNumber !== 0 ||
    cdStartDisk !== 0 ||
    entriesOnDisk !== totalEntries ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error(
      "Invalid ZIP/PK3 archive: multi-disk or ZIP64 archives are not supported.",
    );
  }

  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(
      `ZIP/PK3 archive has too many entries (${totalEntries} > ${MAX_ZIP_ENTRIES}).`,
    );
  }
  if (cdOffset + cdSize !== eocdOffset) {
    throw new Error("Invalid ZIP/PK3 archive: central directory bounds mismatch.");
  }

  const entries: ZipCentralEntry[] = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + 46 > eocdOffset) {
      throw new Error("Invalid ZIP/PK3 archive: truncated central directory entry.");
    }
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("Invalid ZIP/PK3 archive: corrupt central directory signature.");
    }
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      throw new Error("Invalid ZIP/PK3 archive: ZIP64 entry sizes are not supported.");
    }
    const externalAttr = buffer.readUInt32LE(cursor + 38);
    const posixFileType = (externalAttr >>> 16) & 0o170000;
    if (posixFileType === 0o120000) {
      throw new Error("Invalid ZIP/PK3 archive: symbolic link entries are not allowed.");
    }

    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const headerEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > eocdOffset) {
      throw new Error("Invalid ZIP/PK3 archive: entry extends past central directory.");
    }

    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    if (
      // eslint-disable-next-line no-control-regex
      /[\x00-\x1f\x7f]/.test(name) ||
      name.startsWith("/") ||
      name.startsWith("\\") ||
      /^[A-Za-z]:/.test(name) ||
      name.split(/[\\/]/).includes("..")
    ) {
      throw new Error(`Unsafe path entry "${name}" inside ZIP/PK3 archive.`);
    }

    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new Error(
        `ZIP/PK3 uncompressed size exceeds ${Math.round(MAX_ZIP_UNCOMPRESSED_BYTES / (1024 * 1024))} MB limit.`,
      );
    }

    entries.push({ name, uncompressedSize });
    cursor = headerEnd;
  }

  if (cursor !== cdOffset + cdSize) {
    throw new Error("Invalid ZIP/PK3 archive: trailing bytes in central directory.");
  }

  return entries;
}

export function validatePk3Upload(
  filename: string,
  buffer: Buffer,
): { safeFilename: string; buffer: Buffer; entries: ZipCentralEntry[] } {
  if (buffer.byteLength === 0) {
    throw new Error(".pk3 archive is empty.");
  }
  if (buffer.byteLength > MAX_PK3_BYTES) {
    throw new Error(".pk3 archive exceeds 120 MB maximum size.");
  }

  const trimmed = filename.trim();
  if (
    !trimmed ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    trimmed.startsWith(".") ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,123}\.pk3$/i.test(trimmed)
  ) {
    throw new Error(
      "Invalid .pk3 filename (allowed characters: A-Z, a-z, 0-9, '.', '_', '-').",
    );
  }
  const safeFilename = trimmed;

  // .pk3 files are ZIP archives starting with PK\x03\x04
  const isZip =
    buffer.byteLength >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    buffer[2] === 0x03 &&
    buffer[3] === 0x04;
  if (!isZip) {
    throw new Error("Uploaded .pk3 file is not a valid ZIP/PK3 archive.");
  }

  const entries = parseZipCentralDirectory(buffer);

  return { safeFilename, buffer, entries };
}

export function validateHudPk3Upload(
  filename: string,
  buffer: Buffer,
): { safeFilename: string; buffer: Buffer } {
  const validated = validatePk3Upload(filename, buffer);
  for (const entry of validated.entries) {
    if (entry.name.endsWith("/") && entry.uncompressedSize === 0) {
      continue;
    }
    const lower = entry.name.toLowerCase();
    const dotIdx = lower.lastIndexOf(".");
    const ext = dotIdx >= 0 ? lower.slice(dotIdx) : "";
    if (!ALLOWED_HUD_PK3_EXTENSIONS.has(ext)) {
      throw new Error(
        `HUD .pk3 archive contains forbidden file "${entry.name}" (only safe HUD asset extensions are allowed).`,
      );
    }
  }
  return { safeFilename: validated.safeFilename, buffer: validated.buffer };
}

export function validateDemoUpload(
  filename: string,
  buffer: Buffer,
): { safeFilename: string; buffer: Buffer } {
  if (buffer.byteLength === 0) {
    throw new Error("Demo file is empty.");
  }
  if (buffer.byteLength > MAX_DEMO_UPLOAD_BYTES) {
    throw new Error("Demo file exceeds 50 MB maximum size.");
  }
  const trimmed = filename.trim();
  if (
    !trimmed ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    trimmed.startsWith(".") ||
    !/^[A-Za-z0-9._-]+\.wfdz22$/i.test(trimmed)
  ) {
    throw new Error("Invalid .wfdz22 demo filename.");
  }
  const safeFilename = trimmed;
  return { safeFilename, buffer };
}

export async function stageUploadBuffer(
  uploadDir: string,
  prefix: string,
  ext: string,
  data: Buffer | string,
  mode = 0o640,
): Promise<string> {
  const dir = resolve(uploadDir);
  await mkdir(dir, { recursive: true });
  const safePrefix = prefix.replace(/[^a-z0-9_-]/gi, "_");
  const safeExt = ext.replace(/[^a-z0-9.]/gi, "");
  const stagedName = `${safePrefix}-${randomUUID()}${safeExt}`;
  const fullPath = resolve(dir, stagedName);
  await writeFile(fullPath, data, { mode });
  return stagedName;
}
