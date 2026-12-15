import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const AES_GCM_ALGO = "aes-256-gcm";
const KEY_LENGTH_BYTES = 32;
const IV_LENGTH_BYTES = 12;
const TAG_LENGTH_BYTES = 16;

/**
 * Parses a 32-byte AES-256 key from either 64 hex characters or base64 encoding.
 */
export function parseRconEncKey(raw: string | undefined): Buffer {
  if (!raw || raw.trim().length === 0) {
    throw new Error(
      "ADMIN_RCON_ENC_KEY is not configured; cannot encrypt or decrypt RCON credentials.",
    );
  }
  const trimmed = raw.trim();
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    key = Buffer.from(trimmed, "hex");
  } else {
    key = Buffer.from(trimmed, "base64");
  }

  if (key.length !== KEY_LENGTH_BYTES) {
    throw new Error(
      `Invalid ADMIN_RCON_ENC_KEY length (${key.length} bytes); expected 32 bytes (64 hex chars or 44-char base64).`,
    );
  }
  return key;
}

/**
 * Encrypts a server RCON password using AES-256-GCM (`ivHex:tagHex:ciphertextHex`).
 */
export function encryptRconPassword(plaintext: string, key: Buffer): string {
  if (key.length !== KEY_LENGTH_BYTES) {
    throw new Error("Encryption key must be 32 bytes.");
  }
  if (!plaintext || plaintext.length === 0) {
    throw new Error("RCON password must not be empty.");
  }

  const iv = randomBytes(IV_LENGTH_BYTES);
  const cipher = createCipheriv(AES_GCM_ALGO, key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return `${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

/**
 * Decrypts a stored `ivHex:tagHex:ciphertextHex` RCON password using AES-256-GCM.
 */
export function decryptRconPassword(stored: string, key: Buffer): string {
  if (key.length !== KEY_LENGTH_BYTES) {
    throw new Error("Decryption key must be 32 bytes.");
  }

  const parts = stored.trim().split(":");
  if (parts.length !== 3) {
    throw new Error("Malformed encrypted RCON credential format.");
  }

  const [ivHex, tagHex, ciphertextHex] = parts as [string, string, string];
  if (
    !/^[0-9a-fA-F]{24}$/.test(ivHex) ||
    !/^[0-9a-fA-F]{32}$/.test(tagHex) ||
    !/^[0-9a-fA-F]+$/.test(ciphertextHex) ||
    ciphertextHex.length % 2 !== 0
  ) {
    throw new Error("Invalid hex encoding in encrypted RCON credential.");
  }

  const iv = Buffer.from(ivHex, "hex");
  const tag = Buffer.from(tagHex, "hex");
  const ciphertext = Buffer.from(ciphertextHex, "hex");

  if (iv.length !== IV_LENGTH_BYTES || tag.length !== TAG_LENGTH_BYTES) {
    throw new Error("Invalid IV or auth tag length in encrypted RCON credential.");
  }

  const decipher = createDecipheriv(AES_GCM_ALGO, key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}
