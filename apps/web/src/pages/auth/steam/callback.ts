import type { APIRoute } from "astro";
import { eq } from "drizzle-orm";
import { resolveEffectiveRole } from "@warfork-ranked/shared";
import { adminUsers } from "@warfork-ranked/db";
import { writeAuditLog } from "../../../lib/admin/audit.js";
import { getAdminClientIp } from "../../../lib/admin/pageHelpers.js";
import { createAdminSession, parseCookies } from "../../../lib/admin/session.js";
import { verifySteamCallback } from "../../../lib/admin/steamOpenId.js";
import { getAdminDb, getPlayerDb } from "../../../lib/db.js";
import { getWebEnv } from "../../../lib/env.js";
import {
  buildClearLoginNextCookieHeader,
  buildPlayerHintCookieHeader,
  createPlayerSession,
  LOGIN_NEXT_COOKIE_NAME,
  sanitizeNextPath,
} from "../../../lib/playerSession.js";

function renderErrorHtml(
  status: number,
  title: string,
  detail: string,
  returnHref: string,
  returnLabel: string,
  extraCookies: string[] = [],
): Response {
  const safeDetail = detail
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store, private",
  });
  for (const cookie of extraCookies) {
    headers.append("Set-Cookie", cookie);
  }
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1><p>${safeDetail}</p><p><a href="${returnHref}">${returnLabel}</a></p></body></html>`,
    { status, headers },
  );
}

export const GET: APIRoute = async (context) => {
  const env = getWebEnv();
  const db = getAdminDb();
  const ip = getAdminClientIp(context, env);

  const verification = await verifySteamCallback(
    context.url.searchParams,
    env.publicSiteUrl,
  );

  if (!verification.ok) {
    await writeAuditLog(db, {
      actorSteamId: "unknown",
      actorRole: "denied",
      action: "auth.invalid_callback",
      targetType: "auth",
      targetId: "steam_openid",
      payload: { reason: verification.reason },
      ipAddress: ip,
    });
    return renderErrorHtml(
      403,
      "Steam Authentication Failed",
      verification.reason,
      "/clips",
      "Return to Clips",
      [buildClearLoginNextCookieHeader(env)],
    );
  }

  const { steamId } = verification;
  const cookies = parseCookies(context.request.headers.get("cookie"));
  const next = sanitizeNextPath(cookies[LOGIN_NEXT_COOKIE_NAME]) ?? "/clips";
  const userAgent = context.request.headers.get("user-agent");

  const playerSession = await createPlayerSession(getPlayerDb(), {
    steamId,
    ipAddress: ip,
    userAgent,
    env,
  });

  const headers = new Headers({ "Cache-Control": "no-store, private" });
  headers.append("Set-Cookie", playerSession.cookieHeader);
  headers.append("Set-Cookie", buildPlayerHintCookieHeader(env));
  headers.append("Set-Cookie", buildClearLoginNextCookieHeader(env));

  const userRows = await db
    .select({
      role: adminUsers.role,
      isActive: adminUsers.isActive,
    })
    .from(adminUsers)
    .where(eq(adminUsers.steamId, steamId))
    .limit(1);

  const role = resolveEffectiveRole(
    steamId,
    userRows[0] ?? null,
    env.adminOwnerSteamIds,
  );

  if (role) {
    const session = await createAdminSession(db, {
      steamId,
      ipAddress: ip,
      userAgent,
      env,
    });
    headers.append("Set-Cookie", session.cookieHeader);

    await writeAuditLog(db, {
      actorSteamId: steamId,
      actorRole: role,
      action: "auth.login",
      targetType: "auth",
      targetId: steamId,
      payload: { role, next },
      ipAddress: ip,
    });
  } else if (next === "/admin" || next.startsWith("/admin/")) {
    await writeAuditLog(db, {
      actorSteamId: steamId,
      actorRole: "denied",
      action: "auth.denied",
      targetType: "auth",
      targetId: steamId,
      payload: { reason: "SteamID64 is not an active staff member." },
      ipAddress: ip,
    });
    return renderErrorHtml(
      403,
      "Access Denied",
      `SteamID64 ${steamId} is not authorized for /admin access. Contact an owner if you believe this is an error.`,
      "/clips",
      "Return to Clips",
      headers.getSetCookie(),
    );
  }

  const targetOrigin = new URL(env.publicSiteUrl).origin;
  headers.set("Location", `${targetOrigin}${next}`);
  return new Response(null, { status: 303, headers });
};
