export const TWITCH_HANDLE_REGEX = /^[a-zA-Z0-9_]{3,25}$/;
export const YOUTUBE_PATH_REGEX =
  /^(?:@[a-zA-Z0-9._-]{3,30}|channel\/UC[a-zA-Z0-9_-]{20,30}|c\/[a-zA-Z0-9._-]{2,64}|user\/[a-zA-Z0-9._-]{2,64})$/;
const YOUTUBE_HANDLE_ONLY_REGEX = /^@[a-zA-Z0-9._-]{3,30}$/;

const ALLOWED_TWITCH_HOSTS = new Set([
  "twitch.tv",
  "www.twitch.tv",
  "m.twitch.tv",
]);

const ALLOWED_YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
]);

const SCHEME_REGEX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * Normalizes a Twitch username or URL (`https://(www.|m.)?twitch.tv/<handle>`)
 * into a lowercase canonical handle (`twitch_handle`), or returns `null` when empty.
 * Throws a descriptive Error on invalid hosts, schemes, query strings, fragments,
 * extra path segments, or invalid handles.
 */
export function normalizeTwitchInput(
  raw: string | null | undefined,
): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    throw new Error("Twitch link must not contain query parameters or fragments.");
  }

  const looksLikeUrl =
    trimmed.includes("://") ||
    SCHEME_REGEX.test(trimmed) ||
    /^(?:www\.|m\.)?twitch\.tv\//i.test(trimmed) ||
    trimmed.includes("/");

  if (!looksLikeUrl) {
    if (!TWITCH_HANDLE_REGEX.test(trimmed)) {
      throw new Error(
        "Twitch username must be 3–25 letters, numbers, or underscores.",
      );
    }
    return trimmed.toLowerCase();
  }

  const candidate = SCHEME_REGEX.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("Invalid Twitch URL.");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Twitch URL must use https://.");
  }
  if (parsed.username || parsed.password || parsed.port) {
    throw new Error("Invalid Twitch URL.");
  }
  if (!ALLOWED_TWITCH_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error("Twitch URL must point to twitch.tv.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Twitch link must not contain query parameters or fragments.");
  }

  const pathNoLeading = parsed.pathname.replace(/^\/+/, "");
  const pathClean = pathNoLeading.endsWith("/")
    ? pathNoLeading.slice(0, -1)
    : pathNoLeading;

  if (!pathClean || pathClean.includes("/") || !TWITCH_HANDLE_REGEX.test(pathClean)) {
    throw new Error(
      "Twitch URL must be in the form https://www.twitch.tv/<username> (3–25 alphanumeric/underscore characters).",
    );
  }

  return pathClean.toLowerCase();
}

export function buildTwitchUrl(
  handle: string | null | undefined,
): string | null {
  if (!handle || !TWITCH_HANDLE_REGEX.test(handle)) {
    return null;
  }
  return `https://www.twitch.tv/${handle.toLowerCase()}`;
}

/**
 * Normalizes a YouTube `@handle` or channel URL (`https://(www.|m.)?youtube.com/<path>`)
 * into canonical `https://www.youtube.com/<path>`, or returns `null` when empty.
 */
export function normalizeYoutubeInput(
  raw: string | null | undefined,
): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    throw new Error(
      "YouTube link must not contain query parameters or fragments.",
    );
  }

  if (trimmed.startsWith("@")) {
    if (!YOUTUBE_HANDLE_ONLY_REGEX.test(trimmed) || trimmed.includes("..")) {
      throw new Error(
        "YouTube handle must match @handle (3–30 letters, numbers, '.', '_', or '-').",
      );
    }
    return `https://www.youtube.com/${trimmed}`;
  }

  const looksLikeUrl =
    trimmed.includes("://") ||
    SCHEME_REGEX.test(trimmed) ||
    /^(?:www\.|m\.)?youtube\.com\//i.test(trimmed);

  if (!looksLikeUrl) {
    throw new Error(
      "Enter a YouTube @handle or a youtube.com channel URL (@handle, /channel/UC..., /c/..., or /user/...).",
    );
  }

  const candidate = SCHEME_REGEX.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("Invalid YouTube URL.");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("YouTube URL must use https://.");
  }
  if (parsed.username || parsed.password || parsed.port) {
    throw new Error("Invalid YouTube URL.");
  }
  if (!ALLOWED_YOUTUBE_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      "YouTube URL must point to youtube.com (youtu.be video links are not allowed).",
    );
  }
  if (parsed.search || parsed.hash) {
    throw new Error(
      "YouTube link must not contain query parameters or fragments.",
    );
  }

  const pathNoLeading = parsed.pathname.replace(/^\/+/, "");
  const pathClean = pathNoLeading.endsWith("/")
    ? pathNoLeading.slice(0, -1)
    : pathNoLeading;

  if (
    !pathClean ||
    pathClean.includes("..") ||
    !YOUTUBE_PATH_REGEX.test(pathClean)
  ) {
    throw new Error(
      "YouTube URL must be a channel link: /@handle, /channel/UC..., /c/..., or /user/....",
    );
  }

  return `https://www.youtube.com/${pathClean}`;
}

/**
 * Re-validates a stored YouTube channel URL at read/render time, returning a
 * canonical `https://www.youtube.com/...` URL or `null` if invalid/unsafe.
 */
export function buildYoutubeUrl(
  raw: string | null | undefined,
): string | null {
  if (!raw) {
    return null;
  }
  try {
    const normalized = normalizeYoutubeInput(raw);
    if (!normalized || !normalized.startsWith("https://www.youtube.com/")) {
      return null;
    }
    return normalized;
  } catch {
    return null;
  }
}

/**
 * Extracts the handle/path segment of a canonical YouTube URL for slur checking.
 */
export function extractYoutubeSlurCheckText(
  canonicalUrl: string | null | undefined,
): string {
  if (!canonicalUrl) {
    return "";
  }
  const prefix = "https://www.youtube.com/";
  const rest = canonicalUrl.startsWith(prefix)
    ? canonicalUrl.slice(prefix.length)
    : canonicalUrl;
  return rest.replace(/^(?:@|channel\/|c\/|user\/)/i, "");
}
