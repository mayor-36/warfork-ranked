import type { APIRoute } from "astro";
import { resolveEffectiveRole } from "@warfork-ranked/shared";
import { adminUsers } from "@warfork-ranked/db";
import { eq } from "drizzle-orm";
import { writeAuditLog } from "../../../lib/admin/audit.js";
import { getAdminClientIp } from "../../../lib/admin/pageHelpers.js";
import { createAdminSession } from "../../../lib/admin/session.js";
import { buildSteamLoginUrl } from "../../../lib/admin/steamOpenId.js";
import { getAdminDb, getPlayerDb } from "../../../lib/db.js";
import { getWebEnv } from "../../../lib/env.js";
import {
  buildClearLoginNextCookieHeader,
  buildLoginNextCookieHeader,
  buildLoginStateCookieHeader,
  buildPlayerHintCookieHeader,
  createPlayerSession,
  generateLoginStateNonce,
  sanitizeNextPath,
} from "../../../lib/playerSession.js";

export const GET: APIRoute = async (context) => {
  const env = getWebEnv();
  const next = sanitizeNextPath(context.url.searchParams.get("next"));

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
    const userAgent = context.request.headers.get("user-agent");
    const session = await createAdminSession(db, {
      steamId: env.adminDevSteamId,
      ipAddress: ip,
      userAgent,
      env,
    });
    const playerSession = await createPlayerSession(getPlayerDb(), {
      steamId: env.adminDevSteamId,
      ipAddress: ip,
      userAgent,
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

    const headers = new Headers({
      Location: `${new URL(env.publicSiteUrl).origin}${next ?? "/admin"}`,
      "Cache-Control": "no-store, private",
    });
    headers.append("Set-Cookie", session.cookieHeader);
    headers.append("Set-Cookie", playerSession.cookieHeader);
    headers.append("Set-Cookie", buildPlayerHintCookieHeader(env));
    return new Response(null, { status: 303, headers });
  }

  const loginState = generateLoginStateNonce();
  const loginUrl = buildSteamLoginUrl(env.publicSiteUrl, loginState);
  const headers = new Headers({
    Location: loginUrl,
    "Cache-Control": "no-store, private",
  });
  headers.append("Set-Cookie", buildLoginStateCookieHeader(loginState, env));
  if (next) {
    headers.append("Set-Cookie", buildLoginNextCookieHeader(next, env));
  } else {
    headers.append("Set-Cookie", buildClearLoginNextCookieHeader(env));
  }
  return new Response(null, { status: 302, headers });
};
