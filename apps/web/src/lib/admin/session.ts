import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { APIContext } from "astro";
import { eq, lt } from "drizzle-orm";
import {
  hasPermission,
  resolveEffectiveRole,
  type AdminPermission,
  type AdminRole,
} from "@warfork-ranked/shared";
import { adminSessions, adminUsers, type Database } from "@warfork-ranked/db";
import { getAdminDb } from "../db.js";
import { getWebEnv, type WebEnv } from "../env.js";

export const SESSION_IDLE_TIMEOUT_MS = 4 * 60 * 60 * 1000; // 4 hours
export const SESSION_ABSOLUTE_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const LAST_SEEN_REFRESH_INTERVAL_MS = 60 * 1000;

export interface AuthenticatedAdminSession {
  steamId: string;
  role: AdminRole;
  label: string | null;
  csrfToken: string;
  tokenHash: string;
  expiresAt: Date;
}

export function getSessionCookieName(publicSiteUrl: string): string {
  return publicSiteUrl.startsWith("https://")
    ? "__Host-wf_session"
    : "wf_session";
}

export function hashSessionToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export function parseCookies(
  cookieHeader: string | null,
): Record<string, string> {
  const result = Object.create(null) as Record<string, string>;
  if (!cookieHeader) {
    return result;
  }
  for (const part of cookieHeader.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const name = part.slice(0, eqIndex).trim();
    const rawValue = part.slice(eqIndex + 1).trim();
    if (!name || name in result) {
      continue;
    }
    try {
      result[name] = decodeURIComponent(rawValue);
    } catch {
      result[name] = rawValue;
    }
  }
  return result;
}

export function buildSessionCookieHeader(
  rawToken: string,
  env: Pick<WebEnv, "publicSiteUrl">,
  maxAgeSeconds = Math.floor(SESSION_ABSOLUTE_TTL_MS / 1000),
): string {
  const cookieName = getSessionCookieName(env.publicSiteUrl);
  const isHttps = env.publicSiteUrl.startsWith("https://");
  const parts = [
    `${cookieName}=${encodeURIComponent(rawToken)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isHttps) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function buildClearSessionCookieHeader(
  env: Pick<WebEnv, "publicSiteUrl">,
): string {
  return buildSessionCookieHeader("", env, 0);
}

export function isSessionExpired(
  session: { lastSeenAt: Date; expiresAt: Date },
  nowMs: number = Date.now(),
): boolean {
  if (nowMs >= session.expiresAt.getTime()) {
    return true;
  }
  if (nowMs - session.lastSeenAt.getTime() >= SESSION_IDLE_TIMEOUT_MS) {
    return true;
  }
  return false;
}

export async function createAdminSession(
  db: Database,
  params: {
    steamId: string;
    ipAddress: string | null;
    userAgent: string | null;
    env: Pick<WebEnv, "publicSiteUrl">;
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
  const expiresAt = new Date(now.getTime() + SESSION_ABSOLUTE_TTL_MS);

  // Opportunistically prune expired admin sessions (S3-11)
  await db
    .delete(adminSessions)
    .where(lt(adminSessions.expiresAt, now))
    .catch(() => {});

  await db.insert(adminSessions).values({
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
    cookieHeader: buildSessionCookieHeader(rawToken, params.env),
  };
}

export async function revokeSessionByHash(
  db: Database,
  tokenHash: string,
): Promise<void> {
  await db.delete(adminSessions).where(eq(adminSessions.tokenHash, tokenHash));
}

export async function revokeAllUserSessions(
  db: Database,
  steamId: string,
): Promise<void> {
  await db.delete(adminSessions).where(eq(adminSessions.steamId, steamId));
}

export function verifyCsrfToken(
  session: Pick<AuthenticatedAdminSession, "csrfToken">,
  providedToken: string | null | undefined,
): boolean {
  if (typeof providedToken !== "string" || providedToken.length === 0) {
    return false;
  }
  const expectedBuf = Buffer.from(session.csrfToken, "utf8");
  const providedBuf = Buffer.from(providedToken.trim(), "utf8");
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, providedBuf);
}

export async function resolveAdminSession(
  db: Database,
  request: Request,
  env: WebEnv = getWebEnv(),
): Promise<AuthenticatedAdminSession | null> {
  const cookies = parseCookies(request.headers.get("cookie"));
  const cookieName = getSessionCookieName(env.publicSiteUrl);
  const rawToken = cookies[cookieName];
  if (!rawToken || rawToken.length < 32) {
    return null;
  }

  const tokenHash = hashSessionToken(rawToken);
  const sessionRows = await db
    .select()
    .from(adminSessions)
    .where(eq(adminSessions.tokenHash, tokenHash))
    .limit(1);

  const sessionRow = sessionRows[0];
  if (!sessionRow) {
    return null;
  }

  const nowMs = Date.now();
  if (isSessionExpired(sessionRow, nowMs)) {
    await revokeSessionByHash(db, tokenHash);
    return null;
  }

  const userRows = await db
    .select({
      role: adminUsers.role,
      label: adminUsers.label,
      isActive: adminUsers.isActive,
    })
    .from(adminUsers)
    .where(eq(adminUsers.steamId, sessionRow.steamId))
    .limit(1);

  const userRow = userRows[0] ?? null;
  const effectiveRole = resolveEffectiveRole(
    sessionRow.steamId,
    userRow,
    env.adminOwnerSteamIds,
  );

  if (!effectiveRole) {
    await revokeSessionByHash(db, tokenHash);
    return null;
  }

  if (nowMs - sessionRow.lastSeenAt.getTime() >= LAST_SEEN_REFRESH_INTERVAL_MS) {
    await db
      .update(adminSessions)
      .set({ lastSeenAt: new Date(nowMs) })
      .where(eq(adminSessions.tokenHash, tokenHash));
  }

  return {
    steamId: sessionRow.steamId,
    role: effectiveRole,
    label: userRow?.label ?? null,
    csrfToken: sessionRow.csrfToken,
    tokenHash,
    expiresAt: sessionRow.expiresAt,
  };
}

export type AdminAuthGuardResult =
  | {
      ok: true;
      session: AuthenticatedAdminSession;
      db: Database;
      env: WebEnv;
    }
  | {
      ok: false;
      status: 401 | 403;
      reason: string;
      session: AuthenticatedAdminSession | null;
      db: Database;
      env: WebEnv;
    };

export async function requireAdminAuth(
  context: Pick<APIContext, "request">,
  requiredPermission: AdminPermission = "admin:read",
): Promise<AdminAuthGuardResult> {
  const env = getWebEnv();
  const db = getAdminDb();
  const session = await resolveAdminSession(db, context.request, env);

  if (!session) {
    return {
      ok: false,
      status: 401,
      reason: "Authentication required. Sign in with an authorized Steam account.",
      session: null,
      db,
      env,
    };
  }

  if (!hasPermission(session.role, requiredPermission)) {
    return {
      ok: false,
      status: 403,
      reason: `Your role (${session.role}) lacks the "${requiredPermission}" permission.`,
      session,
      db,
      env,
    };
  }

  return {
    ok: true,
    session,
    db,
    env,
  };
}
