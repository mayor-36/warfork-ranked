import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, lt } from "drizzle-orm";
import {
  isEnabledRegion,
  STEAM_ID_64_REGEX,
  type EnabledRegionSlug,
} from "@warfork-ranked/shared";
import { playerSessions, type Database } from "@warfork-ranked/db";
import { getWebEnv, type WebEnv } from "./env.js";
import {
  hashSessionToken,
  parseCookies,
  verifyCsrfToken,
} from "./admin/session.js";

export const PLAYER_SESSION_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1000; // 24 hours
export const PLAYER_SESSION_ABSOLUTE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const LAST_SEEN_REFRESH_INTERVAL_MS = 60 * 1000;

export const PLAYER_HINT_COOKIE_NAME = "wf_player_hint";
export const PLAYER_STEAM_COOKIE_NAME = "wf_player_steam";
export const PLAYER_REGION_COOKIE_NAME = "wf_region";
export const LOGIN_NEXT_COOKIE_NAME = "wf_login_next";
export const LOGIN_STATE_COOKIE_NAME = "wf_login_state";
export const LOGIN_NEXT_MAX_AGE_SECONDS = 300;

export interface AuthenticatedPlayerSession {
  steamId: string;
  csrfToken: string;
  tokenHash: string;
  expiresAt: Date;
}

type EnvUrl = Pick<WebEnv, "publicSiteUrl">;

function isHttps(env: EnvUrl): boolean {
  return env.publicSiteUrl.startsWith("https://");
}

export function getPlayerSessionCookieName(publicSiteUrl: string): string {
  return publicSiteUrl.startsWith("https://")
    ? "__Host-wf_player_session"
    : "wf_player_session";
}

export function buildPlayerSessionCookieHeader(
  rawToken: string,
  env: EnvUrl,
  maxAgeSeconds = Math.floor(PLAYER_SESSION_ABSOLUTE_TTL_MS / 1000),
): string {
  const parts = [
    `${getPlayerSessionCookieName(env.publicSiteUrl)}=${encodeURIComponent(rawToken)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isHttps(env)) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function buildClearPlayerSessionCookieHeader(env: EnvUrl): string {
  return buildPlayerSessionCookieHeader("", env, 0);
}

/** Non-secret, JS-readable hint so static pages can show Sign in / Sign out. */
export function buildPlayerHintCookieHeader(
  env: EnvUrl,
  maxAgeSeconds = Math.floor(PLAYER_SESSION_ABSOLUTE_TTL_MS / 1000),
  value = "1",
): string {
  const parts = [
    `${PLAYER_HINT_COOKIE_NAME}=${value}`,
    "Path=/",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isHttps(env)) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function buildClearPlayerHintCookieHeader(env: EnvUrl): string {
  return buildPlayerHintCookieHeader(env, 0, "");
}

/** Non-secret, JS-readable SteamID64 hint for My Stats & Edit Profile UI links. Never trusted for auth. */
export function buildPlayerSteamCookieHeader(
  steamId: string,
  env: EnvUrl,
  maxAgeSeconds = Math.floor(PLAYER_SESSION_ABSOLUTE_TTL_MS / 1000),
): string {
  const value = STEAM_ID_64_REGEX.test(steamId) ? steamId : "";
  const parts = [
    `${PLAYER_STEAM_COOKIE_NAME}=${value}`,
    "Path=/",
    "SameSite=Lax",
    `Max-Age=${value ? maxAgeSeconds : 0}`,
  ];
  if (isHttps(env)) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function buildClearPlayerSteamCookieHeader(env: EnvUrl): string {
  return buildPlayerSteamCookieHeader("", env, 0);
}

/** Non-secret default region preference cookie mirrored from player_profiles.default_region. */
export function buildPlayerRegionCookieHeader(
  region: string,
  env: EnvUrl,
  maxAgeSeconds = Math.floor(PLAYER_SESSION_ABSOLUTE_TTL_MS / 1000),
): string {
  const cleaned = region.trim().toLowerCase();
  const value = isEnabledRegion(cleaned) ? cleaned : "";
  const parts = [
    `${PLAYER_REGION_COOKIE_NAME}=${value}`,
    "Path=/",
    "SameSite=Lax",
    `Max-Age=${value ? maxAgeSeconds : 0}`,
  ];
  if (isHttps(env)) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function buildClearPlayerRegionCookieHeader(env: EnvUrl): string {
  return buildPlayerRegionCookieHeader("", env, 0);
}

export function appendClearPlayerCookies(headers: Headers, env: EnvUrl): void {
  headers.append("Set-Cookie", buildClearPlayerSessionCookieHeader(env));
  headers.append("Set-Cookie", buildClearPlayerHintCookieHeader(env));
  headers.append("Set-Cookie", buildClearPlayerSteamCookieHeader(env));
  headers.append("Set-Cookie", buildClearPlayerRegionCookieHeader(env));
}

export function readPreferredRegionCookie(
  request: Request,
): EnabledRegionSlug | null {
  const cookies = parseCookies(request.headers.get("cookie"));
  const raw = cookies[PLAYER_REGION_COOKIE_NAME]?.trim().toLowerCase() ?? "";
  return isEnabledRegion(raw) ? raw : null;
}

export function hasPlayerSessionCookie(
  request: Request,
  env: EnvUrl,
): boolean {
  const cookies = parseCookies(request.headers.get("cookie"));
  const raw = cookies[getPlayerSessionCookieName(env.publicSiteUrl)];
  return typeof raw === "string" && raw.length >= 32;
}

export function getLoginStateCookieName(publicSiteUrl: string): string {
  return publicSiteUrl.startsWith("https://")
    ? "__Host-wf_login_state"
    : LOGIN_STATE_COOKIE_NAME;
}

export function getLoginNextCookieName(publicSiteUrl: string): string {
  return publicSiteUrl.startsWith("https://")
    ? "__Host-wf_login_next"
    : LOGIN_NEXT_COOKIE_NAME;
}

export function buildLoginStateCookieHeader(
  state: string,
  env: EnvUrl,
  maxAgeSeconds = LOGIN_NEXT_MAX_AGE_SECONDS,
): string {
  const cookieName = getLoginStateCookieName(env.publicSiteUrl);
  const parts = [
    `${cookieName}=${encodeURIComponent(state)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isHttps(env)) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function buildClearLoginStateCookieHeader(env: EnvUrl): string {
  return buildLoginStateCookieHeader("", env, 0);
}

export function generateLoginStateNonce(): string {
  return randomBytes(24).toString("hex");
}

export function verifyLoginStateNonce(
  cookieState: string | undefined,
  queryState: string | null,
): boolean {
  if (!cookieState || !queryState) {
    return false;
  }
  const a = Buffer.from(cookieState, "utf8");
  const b = Buffer.from(queryState, "utf8");
  if (a.length !== b.length || a.length < 16) {
    return false;
  }
  return timingSafeEqual(a, b);
}

export function buildLoginNextCookieHeader(
  next: string,
  env: EnvUrl,
  maxAgeSeconds = LOGIN_NEXT_MAX_AGE_SECONDS,
): string {
  const cookieName = getLoginNextCookieName(env.publicSiteUrl);
  const parts = [
    `${cookieName}=${encodeURIComponent(next)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isHttps(env)) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function buildClearLoginNextCookieHeader(env: EnvUrl): string {
  return buildLoginNextCookieHeader("", env, 0);
}

/**
 * Validates a post-login redirect target. Only same-site relative paths are
 * allowed (must start with a single `/`).
 */
export function sanitizeNextPath(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const value = raw.trim();
  if (value.length === 0 || value.length > 512) {
    return null;
  }
  if (!value.startsWith("/") || value.startsWith("//")) {
    return null;
  }
  if (value.includes("\\") || value.includes("://")) {
    return null;
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return null;
  }
  return value;
}

export function isPlayerSessionExpired(
  session: { lastSeenAt: Date; expiresAt: Date },
  nowMs: number = Date.now(),
): boolean {
  if (nowMs >= session.expiresAt.getTime()) {
    return true;
  }
  if (nowMs - session.lastSeenAt.getTime() >= PLAYER_SESSION_IDLE_TIMEOUT_MS) {
    return true;
  }
  return false;
}

export async function createPlayerSession(
  db: Database,
  params: {
    steamId: string;
    ipAddress: string | null;
    userAgent: string | null;
    env: EnvUrl;
  },
): Promise<{
  rawToken: string;
  tokenHash: string;
  csrfToken: string;
  expiresAt: Date;
  cookieHeader: string;
}> {
  const rawToken = randomBytes(32).toString("hex");
  const tokenHash = hashSessionToken(rawToken);
  const csrfToken = randomBytes(32).toString("hex");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + PLAYER_SESSION_ABSOLUTE_TTL_MS);

  await db
    .delete(playerSessions)
    .where(
      and(
        eq(playerSessions.steamId, params.steamId),
        lt(playerSessions.expiresAt, now),
      ),
    );

  await db.insert(playerSessions).values({
    tokenHash,
    steamId: params.steamId,
    csrfToken,
    ipAddress: params.ipAddress,
    userAgent: params.userAgent ? params.userAgent.slice(0, 256) : null,
    createdAt: now,
    lastSeenAt: now,
    expiresAt,
  });

  return {
    rawToken,
    tokenHash,
    csrfToken,
    expiresAt,
    cookieHeader: buildPlayerSessionCookieHeader(rawToken, params.env),
  };
}

export async function revokePlayerSessionByHash(
  db: Database,
  tokenHash: string,
): Promise<void> {
  await db.delete(playerSessions).where(eq(playerSessions.tokenHash, tokenHash));
}

export function verifyPlayerCsrfToken(
  session: Pick<AuthenticatedPlayerSession, "csrfToken">,
  provided: string | null | undefined,
): boolean {
  return verifyCsrfToken(session, provided);
}

export async function resolvePlayerSession(
  db: Database,
  request: Request,
  env: WebEnv = getWebEnv(),
): Promise<AuthenticatedPlayerSession | null> {
  const cookies = parseCookies(request.headers.get("cookie"));
  const rawToken = cookies[getPlayerSessionCookieName(env.publicSiteUrl)];
  if (!rawToken || rawToken.length < 32) {
    return null;
  }

  const tokenHash = hashSessionToken(rawToken);
  const rows = await db
    .select()
    .from(playerSessions)
    .where(eq(playerSessions.tokenHash, tokenHash))
    .limit(1);
  const row = rows[0];
  if (!row) {
    return null;
  }

  const nowMs = Date.now();
  if (isPlayerSessionExpired(row, nowMs)) {
    await revokePlayerSessionByHash(db, tokenHash);
    return null;
  }

  if (nowMs - row.lastSeenAt.getTime() >= LAST_SEEN_REFRESH_INTERVAL_MS) {
    await db
      .update(playerSessions)
      .set({ lastSeenAt: new Date(nowMs) })
      .where(eq(playerSessions.tokenHash, tokenHash));
  }

  return {
    steamId: row.steamId,
    csrfToken: row.csrfToken,
    tokenHash,
    expiresAt: row.expiresAt,
  };
}
