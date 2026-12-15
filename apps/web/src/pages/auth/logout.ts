import type { APIRoute } from "astro";
import { writeAuditLog } from "../../lib/admin/audit.js";
import { getAdminClientIp } from "../../lib/admin/pageHelpers.js";
import {
  buildClearSessionCookieHeader,
  resolveAdminSession,
  revokeSessionByHash,
  verifyCsrfToken,
} from "../../lib/admin/session.js";
import { getAdminDb } from "../../lib/db.js";
import { getWebEnv } from "../../lib/env.js";

export const POST: APIRoute = async (context) => {
  const env = getWebEnv();
  const db = getAdminDb();
  const ip = getAdminClientIp(context, env);

  const session = await resolveAdminSession(db, context.request, env);
  if (!session) {
    return new Response(null, {
      status: 303,
      headers: {
        Location: `${new URL(env.publicSiteUrl).origin}/admin/login`,
        "Set-Cookie": buildClearSessionCookieHeader(env),
        "Cache-Control": "no-store, private",
      },
    });
  }

  const formData = await context.request.formData();
  const csrf = formData.get("_csrf");
  if (!verifyCsrfToken(session, typeof csrf === "string" ? csrf : null)) {
    return new Response("Forbidden: Invalid CSRF token", { status: 403 });
  }

  await revokeSessionByHash(db, session.tokenHash);
  await writeAuditLog(db, {
    actorSteamId: session.steamId,
    actorRole: session.role,
    action: "auth.logout",
    targetType: "auth",
    targetId: session.steamId,
    ipAddress: ip,
  });

  return new Response(null, {
    status: 303,
    headers: {
      Location: `${new URL(env.publicSiteUrl).origin}/admin/login`,
      "Set-Cookie": buildClearSessionCookieHeader(env),
      "Cache-Control": "no-store, private",
    },
  });
};
