/**
 * Same-origin guard for mutating requests: `Origin` (or `Referer` fallback)
 * must match the origin of `PUBLIC_SITE_URL`.
 */
export function isSameOriginMutation(
  request: Request,
  publicSiteUrl: string,
): boolean {
  let expectedOrigin: string;
  try {
    expectedOrigin = new URL(publicSiteUrl).origin;
  } catch {
    return false;
  }

  const originHeader = request.headers.get("origin");
  if (originHeader) {
    return originHeader === expectedOrigin;
  }

  const refererHeader = request.headers.get("referer");
  if (refererHeader) {
    try {
      return new URL(refererHeader).origin === expectedOrigin;
    } catch {
      return false;
    }
  }

  return false;
}

const PLAYER_CLIP_ACTION_REGEX = /^\/clips\/\d{1,10}\/(actions|export)\/?$/;
const PLAYER_MATCH_FLAG_REGEX = /^\/matches\/\d{1,10}\/flag\/?$/;
const PLAYER_MATCH_FLAG_STATUS_REGEX = /^\/profile\/match-flag-status\/?$/;
const MATCH_DEMO_DOWNLOAD_REGEX = /^\/matches\/\d{1,10}\/demo\/?$/;
const PLAYER_COMPETITION_ACTION_REGEX =
  /^\/competitions\/(manage(\/.*)?|[a-z0-9-]+\/(register|checkin|manage)(\/.*)?)$/;

export function isMatchDemoDownloadPath(pathname: string): boolean {
  return MATCH_DEMO_DOWNLOAD_REGEX.test(pathname);
}

export function isPlayerClipActionPath(pathname: string): boolean {
  return PLAYER_CLIP_ACTION_REGEX.test(pathname);
}

export function isPlayerMatchFlagStatusPath(pathname: string): boolean {
  return PLAYER_MATCH_FLAG_STATUS_REGEX.test(pathname);
}

export function isPlayerProfilePath(pathname: string): boolean {
  return pathname === "/profile" || pathname.startsWith("/profile/");
}

export function isPlayerMatchFlagPath(pathname: string): boolean {
  return PLAYER_MATCH_FLAG_REGEX.test(pathname);
}

export function isPlayerCompetitionActionPath(pathname: string): boolean {
  return PLAYER_COMPETITION_ACTION_REGEX.test(pathname);
}

export function isPlayerActionPath(pathname: string): boolean {
  return (
    isPlayerClipActionPath(pathname) ||
    isPlayerProfilePath(pathname) ||
    isPlayerMatchFlagPath(pathname) ||
    isPlayerCompetitionActionPath(pathname)
  );
}

export type RateLimiterBucket =
  | "demoDownload"
  | "matchFlag"
  | "competitionAction"
  | "profileAction"
  | "profileRead"
  | "clipAction"
  | "auth"
  | "admin"
  | "api"
  | "page";

export function selectRateLimiterBucket(
  pathname: string,
  method: string,
): RateLimiterBucket {
  if (isMatchDemoDownloadPath(pathname)) {
    return "demoDownload";
  }
  if (isPlayerMatchFlagPath(pathname)) {
    return "matchFlag";
  }
  if (isPlayerCompetitionActionPath(pathname)) {
    return "competitionAction";
  }
  if (isPlayerMatchFlagStatusPath(pathname)) {
    return "profileRead";
  }
  if (isPlayerProfilePath(pathname)) {
    return method.toUpperCase() === "POST" ? "profileAction" : "profileRead";
  }
  if (isPlayerClipActionPath(pathname)) {
    return "clipAction";
  }
  if (pathname.startsWith("/auth/")) {
    return "auth";
  }
  if (pathname === "/admin" || pathname.startsWith("/admin/")) {
    return "admin";
  }
  if (pathname.startsWith("/api/")) {
    return "api";
  }
  return "page";
}
