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

  let returnTo: string | null;
  let csrfToken: string | null = null;
  try {
    const formData = await context.request.formData();
    const raw = formData.get("return_to");
    returnTo = sanitizeNextPath(typeof raw === "string" ? raw : null);
    const rawCsrf = formData.get("_csrf");
    csrfToken = typeof rawCsrf === "string" ? rawCsrf : null;
  } catch {
    returnTo = null;
    csrfToken = null;
  }

  const cookies = parseCookies(context.request.headers.get("cookie"));
  const playerToken = cookies[getPlayerSessionCookieName(env.publicSiteUrl)];
  if (playerToken && playerToken.length >= 32) {
    await revokePlayerSessionByHash(
      getPlayerDb(),
      hashSessionToken(playerToken),
    );
  }

  let revokedAdmin = false;
  const adminSession = await resolveAdminSession(adminDb, context.request, env);
  if (adminSession && verifyCsrfToken(adminSession, csrfToken)) {
    await revokeSessionByHash(adminDb, adminSession.tokenHash);
    await writeAuditLog(adminDb, {
      actorSteamId: adminSession.steamId,
      actorRole: adminSession.role,
      action: "auth.logout",
      targetType: "auth",
      targetId: adminSession.steamId,
      ipAddress: ip,
    });
    revokedAdmin = true;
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
  if (revokedAdmin) {
    headers.append("Set-Cookie", buildClearSessionCookieHeader(env));
  }
  return new Response(null, { status: 303, headers });
};
