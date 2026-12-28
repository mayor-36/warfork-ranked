export const STEAM_AVATAR_CDN_ORIGIN = "https://avatars.steamstatic.com" as const;
export const STEAM_AVATAR_HASH_REGEX = /^[0-9a-f]{40}$/;

const STEAM_AVATAR_URL_HASH_REGEX = /\/([0-9a-f]{40})(?:_(?:medium|full))?\.jpg$/i;

export type SteamAvatarSize = "sm" | "md" | "lg";

/**
 * Validates and normalizes a Steam 40-char hex avatar hash, falling back to
 * extracting the hash from a Steam avatar CDN URL when `rawHash` is omitted.
 */
export function normalizeSteamAvatarHash(
  rawHash: string | null | undefined,
  fallbackUrl?: string | null,
): string | null {
  if (typeof rawHash === "string") {
    const trimmed = rawHash.trim().toLowerCase();
    if (STEAM_AVATAR_HASH_REGEX.test(trimmed)) {
      return trimmed;
    }
  }

  if (typeof fallbackUrl === "string") {
    const trimmedUrl = fallbackUrl.trim();
    const match = STEAM_AVATAR_URL_HASH_REGEX.exec(trimmedUrl);
    if (match?.[1]) {
      return match[1].toLowerCase();
    }
  }

  return null;
}

/**
 * Builds a strict Steam CDN avatar URL from a validated 40-char hex hash.
 * - `sm`: 32x32 (`<hash>.jpg`)
 * - `md`: 64x64 (`<hash>_medium.jpg`)
 * - `lg`: 184x184 (`<hash>_full.jpg`)
 */
export function buildSteamAvatarUrl(
  hash: string | null | undefined,
  size: SteamAvatarSize = "md",
): string | null {
  const valid = normalizeSteamAvatarHash(hash);
  if (!valid) {
    return null;
  }
  const suffix = size === "sm" ? "" : size === "lg" ? "_full" : "_medium";
  return `${STEAM_AVATAR_CDN_ORIGIN}/${valid}${suffix}.jpg`;
}
