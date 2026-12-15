import type { APIRoute } from "astro";
import { resolveEffectiveRole } from "@warfork-ranked/shared";
import { adminUsers } from "@warfork-ranked/db";
import { eq } from "drizzle-orm";
import { writeAuditLog } from "../../../lib/admin/audit.js";
import { getAdminClientIp } from "../../../lib/admin/pageHelpers.js";
import { createAdminSession } from "../../../lib/admin/session.js";
import { buildSteamLoginUrl } from "../../../lib/admin/steamOpenId.js";
import { getAdminDb } from "../../../lib/db.js";
import { getWebEnv } from "../../../lib/env.js";

export const GET: APIRoute = async (context) => {
  const env = getWebEnv();

  // Local development bypass only when NODE_ENV !== "production"
  if (!env.isProduction && env.adminDevBypass && env.adminDevSteamId) {
    const db = getAdminDb();
    const userRows = await db
      .select({ role: adminUsers.role, isActive: adminUsers.isActive })
      .from(adminUsers)
      .where(eq(adminUsers.steamId, env.adminDevSteamId))
      .limit(1);

    const role = resolveEffectiveRole(
      env.adminDevSteamId,
      userRows[0] ?? null,
      env.adminOwnerSteamIds,
    );

    if (!role) {
      return new Response("Forbidden: ADMIN_DEV_STEAM_ID is not active staff.", {
        status: 403,
      });
    }

    const ip = getAdminClientIp(context, env);
    const session = await createAdminSession(db, {
      steamId: env.adminDevSteamId,
      ipAddress: ip,
      userAgent: context.request.headers.get("user-agent"),
      env,
    });

    await writeAuditLog(db, {
      actorSteamId: env.adminDevSteamId,
      actorRole: role,
      action: "auth.dev_bypass_login",
      targetType: "auth",
      targetId: env.adminDevSteamId,
      ipAddress: ip,
    });

    return new Response(null, {
      status: 303,
      headers: {
        Location: `${new URL(env.publicSiteUrl).origin}/admin`,
        "Set-Cookie": session.cookieHeader,
        "Cache-Control": "no-store, private",
      },
    });
  }

  const loginUrl = buildSteamLoginUrl(env.publicSiteUrl);
  return new Response(null, {
    status: 302,
    headers: {
      Location: loginUrl,
      "Cache-Control": "no-store, private",
    },
  });
};
