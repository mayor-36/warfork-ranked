import { readdirSync } from "node:fs";
import { resolve } from "node:path";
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

let cachedStylesheetHrefs: string[] | null = null;
function getBuiltStylesheetHrefs(): string[] {
  if (cachedStylesheetHrefs !== null) {
    return cachedStylesheetHrefs;
  }
  const candidates = [
    resolve(process.cwd(), "dist/client/_astro"),
    resolve(process.cwd(), "apps/web/dist/client/_astro"),
  ];
  for (const dir of candidates) {
    try {
      const files = readdirSync(dir)
        .filter((f) => f.endsWith(".css"))
        .map((f) => `/_astro/${f}`);
      if (files.length > 0) {
        cachedStylesheetHrefs = files;
        return files;
      }
    } catch {
      // ignore missing dist directory in dev/test
    }
  }
  cachedStylesheetHrefs = [];
  return [];
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function resolveReturnTarget(
  rawNext: string | null | undefined,
  isAdminDenied = false,
): { href: string; label: string } {
  const next = sanitizeNextPath(rawNext);
  if (!next) {
    return { href: "/", label: "Return to Home" };
  }
  if (next === "/admin" || next.startsWith("/admin/")) {
    return isAdminDenied
      ? { href: "/", label: "Return to Home" }
      : { href: "/admin/login", label: "Try Admin Sign In" };
  }
  if (next === "/clips" || next.startsWith("/clips/")) {
    return { href: next, label: "Return to Clips" };
  }
  if (next === "/competitions" || next.startsWith("/competitions/")) {
    return { href: next, label: "Return to Competitions" };
  }
  if (next === "/matches" || next.startsWith("/matches/")) {
    return { href: next, label: "Return to Match" };
  }
  if (next.startsWith("/players/")) {
    return { href: next, label: "Return to Player Profile" };
  }
  if (next === "/profile" || next.startsWith("/profile/")) {
    return { href: "/", label: "Return to Home" };
  }
  return { href: next, label: "Return to previous page" };
}

function renderErrorHtml(
  status: number,
  title: string,
  detail: string,
  returnHref: string,
  returnLabel: string,
  extraCookies: string[] = [],
): Response {
  const safeTitle = escapeHtml(title);
  const safeDetail = escapeHtml(detail);
  const safeHref = escapeHtml(returnHref);
  const safeLabel = escapeHtml(returnLabel);
  const cssLinks = getBuiltStylesheetHrefs()
    .map((href) => `<link rel="stylesheet" href="${escapeHtml(href)}">`)
    .join("");

  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store, private",
  });
  for (const cookie of extraCookies) {
    headers.append("Set-Cookie", cookie);
  }

  return new Response(
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="theme-color" content="#0d1015">
    <title>Warfork Ranked | ${safeTitle}</title>
    <link rel="icon" href="/favicon.svg" type="image/svg+xml">
    ${cssLinks}
  </head>
  <body class="bg-canvas text-ink flex min-h-screen flex-col">
    <div class="wf-accent-rule h-[2px] w-full" aria-hidden="true"></div>
    <header class="wf-site-header">
      <div class="wf-site-header-inner mx-auto max-w-6xl px-4 sm:px-6">
        <a href="/" class="flex items-baseline py-2 tracking-wider no-underline hover:no-underline" aria-label="Warfork Ranked home">
          <span class="text-war text-base font-bold tracking-[0.14em]">WAR</span><span class="text-fork text-base font-bold tracking-[0.14em]">FORK</span><span class="text-muted ml-1.5 text-sm font-semibold tracking-[0.12em] uppercase">Ranked</span>
        </a>
      </div>
    </header>
    <main id="main-content" class="mx-auto w-full max-w-6xl flex-1 px-4 py-10 sm:px-6">
      <section class="border-border bg-surface mx-auto max-w-lg space-y-4 border p-6">
        <h1 class="text-ink text-lg font-semibold">${safeTitle}</h1>
        <p role="alert" class="text-negative text-sm leading-relaxed">${safeDetail}</p>
        <p class="pt-1">
          <a href="${safeHref}" class="border-border-strong bg-surface-alt text-ink hover:border-fork hover:text-fork wf-touch-target inline-flex items-center border px-4 py-1.5 text-sm font-medium no-underline hover:no-underline">${safeLabel}</a>
        </p>
      </section>
    </main>
  </body>
</html>`,
    { status, headers },
  );
}

export const GET: APIRoute = async (context) => {
  const env = getWebEnv();
  const db = getAdminDb();
  const ip = getAdminClientIp(context, env);
  const cookies = parseCookies(context.request.headers.get("cookie"));
  const rawCookieNext = cookies[getLoginNextCookieName(env.publicSiteUrl)];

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
    const target = resolveReturnTarget(rawCookieNext, false);
    return renderErrorHtml(
      403,
      "Steam Authentication Failed",
      "Login session expired or state mismatch. Please start Sign in again.",
      target.href,
      target.label,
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
    const target = resolveReturnTarget(rawCookieNext, false);
    return renderErrorHtml(
      403,
      "Steam Authentication Failed",
      verification.reason,
      target.href,
      target.label,
      [
        buildClearLoginNextCookieHeader(env),
        buildClearLoginStateCookieHeader(env),
      ],
    );
  }

  const { steamId } = verification;
  const next = sanitizeNextPath(rawCookieNext) ?? "/profile";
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
      const target = resolveReturnTarget(next, true);
      return renderErrorHtml(
        403,
        "Access Denied",
        `SteamID64 ${steamId} is not authorized for /admin access. Contact an owner if you believe this is an error.`,
        target.href,
        target.label,
        headers.getSetCookie(),
      );
    }
  }

  const targetOrigin = new URL(env.publicSiteUrl).origin;
  headers.set("Location", `${targetOrigin}${next}`);
  return new Response(null, { status: 303, headers });
};
