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

export function validatePk3Upload(
  filename: string,
  buffer: Buffer,
): { safeFilename: string; buffer: Buffer } {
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
    !/^[A-Za-z0-9._-]+\.pk3$/i.test(trimmed)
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

  return { safeFilename, buffer };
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
