import type { APIRoute } from "astro";
import { eq } from "drizzle-orm";
import { resolveEffectiveRole } from "@warfork-ranked/shared";
import { adminUsers } from "@warfork-ranked/db";
import { writeAuditLog } from "../../../lib/admin/audit.js";
import { getAdminClientIp } from "../../../lib/admin/pageHelpers.js";
import { createAdminSession } from "../../../lib/admin/session.js";
import { verifySteamCallback } from "../../../lib/admin/steamOpenId.js";
import { getAdminDb } from "../../../lib/db.js";
import { getWebEnv } from "../../../lib/env.js";

function renderErrorHtml(status: number, title: string, detail: string): Response {
  const safeDetail = detail
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1><p>${safeDetail}</p><p><a href="/admin/login">Return to Admin Login</a></p></body></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store, private",
      },
    },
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
    return renderErrorHtml(403, "Steam Authentication Failed", verification.reason);
  }

  const { steamId } = verification;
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

  if (!role) {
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
    );
  }

  const session = await createAdminSession(db, {
    steamId,
    ipAddress: ip,
    userAgent: context.request.headers.get("user-agent"),
    env,
  });

  await writeAuditLog(db, {
    actorSteamId: steamId,
    actorRole: role,
    action: "auth.login",
    targetType: "auth",
    targetId: steamId,
    payload: { role },
    ipAddress: ip,
  });

  const targetOrigin = new URL(env.publicSiteUrl).origin;
  return new Response(null, {
    status: 303,
    headers: {
      Location: `${targetOrigin}/admin`,
      "Set-Cookie": session.cookieHeader,
      "Cache-Control": "no-store, private",
    },
  });
};
