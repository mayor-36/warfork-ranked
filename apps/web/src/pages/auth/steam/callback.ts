import type { APIRoute } from "astro";
import { eq } from "drizzle-orm";
import { isEnabledRegion, resolveEffectiveRole } from "@warfork-ranked/shared";
import { adminUsers, playerProfiles } from "@warfork-ranked/db";
import { writeAuditLog } from "../../../lib/admin/audit.js";
import { getAdminClientIp } from "../../../lib/admin/pageHelpers.js";
import {
  buildClearSessionCookieHeader,
  createAdminSession,
  getSessionCookieName,
  hashSessionToken,
  parseCookies,
  revokeSessionByHash,
} from "../../../lib/admin/session.js";
import { verifySteamCallback } from "../../../lib/admin/steamOpenId.js";
import { getAdminDb, getPlayerDb } from "../../../lib/db.js";
import { getWebEnv } from "../../../lib/env.js";
import {
  buildClearLoginNextCookieHeader,
  buildClearLoginStateCookieHeader,
  buildClearPlayerRegionCookieHeader,
  buildPlayerHintCookieHeader,
  buildPlayerRegionCookieHeader,
  buildPlayerSteamCookieHeader,
  createPlayerSession,
  getLoginNextCookieName,
  getLoginStateCookieName,
  getPlayerSessionCookieName,
  revokePlayerSessionByHash,
  sanitizeNextPath,
  verifyLoginStateNonce,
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
  const cookies = parseCookies(context.request.headers.get("cookie"));

  const cookieState = cookies[getLoginStateCookieName(env.publicSiteUrl)];
  if (
    !verifyLoginStateNonce(
      cookieState,
      context.url.searchParams.get("state"),
    )
  ) {
    // Log unauthenticated/missing-cookie callback failures to structured server logs
    // rather than writing to admin_audit_logs (prevents unauthenticated audit log flooding, S3-07).
    console.warn(
      JSON.stringify({
        event: "steam_openid_invalid_state",
        ip,
        hasCookieState: Boolean(cookieState),
      }),
    );
    return renderErrorHtml(
      403,
      "Steam Authentication Failed",
      "Login session expired or state mismatch. Please start Sign in again.",
      "/clips",
      "Return to Clips",
      [
        buildClearLoginNextCookieHeader(env),
        buildClearLoginStateCookieHeader(env),
      ],
    );
  }

  const verification = await verifySteamCallback(
    context.url.searchParams,
    env.publicSiteUrl,
    fetch,
    cookieState,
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
      [
        buildClearLoginNextCookieHeader(env),
        buildClearLoginStateCookieHeader(env),
      ],
    );
  }

  const { steamId } = verification;
  const next =
    sanitizeNextPath(cookies[getLoginNextCookieName(env.publicSiteUrl)]) ??
    "/profile";
  const userAgent = context.request.headers.get("user-agent");

  // Revoke any prior player/admin session tokens before issuing fresh ones
  const playerDb = getPlayerDb();
  const prevPlayerToken = cookies[getPlayerSessionCookieName(env.publicSiteUrl)];
  if (prevPlayerToken && prevPlayerToken.length >= 32) {
    await revokePlayerSessionByHash(
      playerDb,
      hashSessionToken(prevPlayerToken),
    ).catch(() => {});
  }
  const prevAdminToken = cookies[getSessionCookieName(env.publicSiteUrl)];
  if (prevAdminToken && prevAdminToken.length >= 32) {
    await revokeSessionByHash(db, hashSessionToken(prevAdminToken)).catch(
      () => {},
    );
  }

  const [playerSession, profileRows] = await Promise.all([
    createPlayerSession(playerDb, {
      steamId,
      ipAddress: ip,
      userAgent,
      env,
    }),
    playerDb
      .select({ defaultRegion: playerProfiles.defaultRegion })
      .from(playerProfiles)
      .where(eq(playerProfiles.steamId, steamId))
      .limit(1),
  ]);

  const defaultRegion = profileRows[0]?.defaultRegion ?? null;
  const headers = new Headers({ "Cache-Control": "no-store, private" });
  headers.append("Set-Cookie", playerSession.cookieHeader);
  headers.append("Set-Cookie", buildPlayerHintCookieHeader(env));
  headers.append("Set-Cookie", buildPlayerSteamCookieHeader(steamId, env));
  if (defaultRegion && isEnabledRegion(defaultRegion)) {
    headers.append("Set-Cookie", buildPlayerRegionCookieHeader(defaultRegion, env));
  } else {
    headers.append("Set-Cookie", buildClearPlayerRegionCookieHeader(env));
  }
  headers.append("Set-Cookie", buildClearLoginNextCookieHeader(env));
  headers.append("Set-Cookie", buildClearLoginStateCookieHeader(env));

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
  } else {
    if (prevAdminToken) {
      headers.append("Set-Cookie", buildClearSessionCookieHeader(env));
    }
    if (next === "/admin" || next.startsWith("/admin/")) {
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
  }

  const targetOrigin = new URL(env.publicSiteUrl).origin;
  headers.set("Location", `${targetOrigin}${next}`);
  return new Response(null, { status: 303, headers });
};
