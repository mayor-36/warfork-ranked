import { createHash, randomBytes } from "node:crypto";

/** Unambiguous 32-character base32 alphabet (omits 0/O and 1/I/L). */
export const DISCORD_LINK_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const DISCORD_LINK_CODE_PREFIX = "WFR";
export const DISCORD_LINK_TOKEN_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const DISCORD_SNOWFLAKE_REGEX = /^\d{17,22}$/;

const PAYLOAD_REGEX = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;

/**
 * Generates a short-lived CSPRNG verification code in `WFR-XXXX-XXXX` format
 * (8 unambiguous base32 characters = 40 bits entropy).
 */
export function generateDiscordLinkCode(): string {
  const bytes = randomBytes(8);
  let payload = "";
  for (let i = 0; i < 8; i++) {
    payload += DISCORD_LINK_ALPHABET[bytes[i]! & 31]!;
  }
  return `${DISCORD_LINK_CODE_PREFIX}-${payload.slice(0, 4)}-${payload.slice(4, 8)}`;
}

/**
 * Normalizes a user-entered verification code into canonical `WFR-XXXX-XXXX`.
 * Uppercases, strips whitespace/hyphens, accepts optional `WFR` prefix, and
 * validates the 8-character unambiguous payload. Returns `null` if invalid.
 */
export function normalizeDiscordLinkCode(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const compact = raw.trim().toUpperCase().replace(/[\s-]+/g, "");
  let payload: string;
  if (compact.length === 11 && compact.startsWith(DISCORD_LINK_CODE_PREFIX)) {
    payload = compact.slice(DISCORD_LINK_CODE_PREFIX.length);
  } else if (compact.length === 8) {
    payload = compact;
  } else {
    return null;
  }

  if (!PAYLOAD_REGEX.test(payload)) {
    return null;
  }
  return `${DISCORD_LINK_CODE_PREFIX}-${payload.slice(0, 4)}-${payload.slice(4, 8)}`;
}

/**
 * Computes the SHA-256 hex digest of a normalized Discord link verification code.
 */
export function hashDiscordLinkCode(code: string): string {
  const normalized = normalizeDiscordLinkCode(code);
  if (!normalized) {
    throw new Error("Invalid Discord link verification code.");
  }
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}
