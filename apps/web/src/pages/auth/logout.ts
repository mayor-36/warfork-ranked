import type { APIRoute } from "astro";
import { writeAuditLog } from "../../lib/admin/audit.js";
import { getAdminClientIp } from "../../lib/admin/pageHelpers.js";
import {
  buildClearSessionCookieHeader,
  getSessionCookieName,
  hashSessionToken,
  parseCookies,
  resolveAdminSession,
  revokeSessionByHash,
} from "../../lib/admin/session.js";
import { getAdminDb, getPlayerDb } from "../../lib/db.js";
import { getWebEnv } from "../../lib/env.js";
import {
  appendClearPlayerCookies,
  getPlayerSessionCookieName,
  revokePlayerSessionByHash,
  sanitizeNextPath,
} from "../../lib/playerSession.js";

export const POST: APIRoute = async (context) => {
  const env = getWebEnv();
  const adminDb = getAdminDb();
  const ip = getAdminClientIp(context, env);

  let returnTo: string | null;
  try {
    const formData = await context.request.formData();
    const raw = formData.get("return_to");
    returnTo = sanitizeNextPath(typeof raw === "string" ? raw : null);
  } catch {
    returnTo = null;
  }

  const cookies = parseCookies(context.request.headers.get("cookie"));
  const playerToken = cookies[getPlayerSessionCookieName(env.publicSiteUrl)];
  if (playerToken && playerToken.length >= 32) {
    await revokePlayerSessionByHash(
      getPlayerDb(),
      hashSessionToken(playerToken),
    );
  }

  const adminCookieName = getSessionCookieName(env.publicSiteUrl);
  const rawAdminToken = cookies[adminCookieName];
  let hadAdminSessionOrCookie = Boolean(rawAdminToken);
  const adminSession = await resolveAdminSession(adminDb, context.request, env);
  if (adminSession) {
    await revokeSessionByHash(adminDb, adminSession.tokenHash);
    await writeAuditLog(adminDb, {
      actorSteamId: adminSession.steamId,
      actorRole: adminSession.role,
      action: "auth.logout",
      targetType: "auth",
      targetId: adminSession.steamId,
      ipAddress: ip,
    });
    hadAdminSessionOrCookie = true;
  } else if (rawAdminToken && rawAdminToken.length >= 32) {
    await revokeSessionByHash(adminDb, hashSessionToken(rawAdminToken)).catch(
      () => {},
    );
  }

  const safeReturnTo =
    returnTo &&
    returnTo !== "/profile" &&
    !returnTo.startsWith("/profile/") &&
    !returnTo.startsWith("/profile?")
      ? returnTo
      : "/leaderboard";

  const headers = new Headers({
    Location: `${new URL(env.publicSiteUrl).origin}${safeReturnTo}`,
    "Cache-Control": "no-store, private",
  });
  appendClearPlayerCookies(headers, env);
  if (hadAdminSessionOrCookie) {
    headers.append("Set-Cookie", buildClearSessionCookieHeader(env));
  }
  return new Response(null, { status: 303, headers });
};
