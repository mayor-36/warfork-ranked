import type { APIRoute } from "astro";
import { writeAuditLog } from "../../lib/admin/audit.js";
import { getAdminClientIp } from "../../lib/admin/pageHelpers.js";
import {
  buildClearSessionCookieHeader,
  hashSessionToken,
  parseCookies,
  resolveAdminSession,
  revokeSessionByHash,
  verifyCsrfToken,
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

  let csrfToken: string | null = null;
  let returnTo: string | null = null;
  try {
    const formData = await context.request.formData();
    const rawCsrf = formData.get("_csrf");
    csrfToken = typeof rawCsrf === "string" ? rawCsrf : null;
    const rawReturn = formData.get("return_to");
    returnTo = sanitizeNextPath(typeof rawReturn === "string" ? rawReturn : null);
  } catch {
    csrfToken = null;
    returnTo = null;
  }

  const adminSession = await resolveAdminSession(adminDb, context.request, env);
  if (adminSession) {
    if (!verifyCsrfToken(adminSession, csrfToken)) {
      return new Response("Forbidden: invalid CSRF token.", {
        status: 403,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store, private",
        },
      });
    }

    await revokeSessionByHash(adminDb, adminSession.tokenHash);
    await writeAuditLog(adminDb, {
      actorSteamId: adminSession.steamId,
      actorRole: adminSession.role,
      action: "auth.logout",
      targetType: "auth",
      targetId: adminSession.steamId,
      ipAddress: ip,
    });
  }

  const cookies = parseCookies(context.request.headers.get("cookie"));
  const playerToken = cookies[getPlayerSessionCookieName(env.publicSiteUrl)];
  if (playerToken && playerToken.length >= 32) {
    await revokePlayerSessionByHash(
      getPlayerDb(),
      hashSessionToken(playerToken),
    ).catch(() => {});
  }

  const safeReturnTo = returnTo ?? "/admin/login";
  const headers = new Headers({
    Location: `${new URL(env.publicSiteUrl).origin}${safeReturnTo}`,
    "Cache-Control": "no-store, private",
  });
  appendClearPlayerCookies(headers, env);
  headers.append("Set-Cookie", buildClearSessionCookieHeader(env));
  return new Response(null, { status: 303, headers });
};
