import { defineMiddleware } from "astro:middleware";
import { STEAM_AVATAR_CDN_ORIGIN } from "@warfork-ranked/shared";
import { getWebEnv } from "./lib/env.js";
import { errorResponse, PUBLIC_CACHE_CONTROL } from "./lib/http.js";
import {
  isPlayerActionPath,
  isPlayerMatchFlagStatusPath,
  isSameOriginMutation,
  selectRateLimiterBucket,
  type RateLimiterBucket,
} from "./lib/requestGuards.js";
import {
  createRateLimiter,
  extractClientIp,
  isLoopbackIp,
  normalizeRateLimitIp,
} from "./lib/rateLimit.js";

const apiLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
  maxTrackedKeys: 10_000,
});

const pageLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 120,
  maxTrackedKeys: 10_000,
});

const authLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 20,
  maxTrackedKeys: 10_000,
});

const adminLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
  maxTrackedKeys: 10_000,
});

const clipActionLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 20,
  maxTrackedKeys: 10_000,
});

const profileActionLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 20,
  maxTrackedKeys: 10_000,
});

const profileReadLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 120,
  maxTrackedKeys: 10_000,
});

const matchFlagLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 10,
  maxTrackedKeys: 10_000,
});

const competitionActionLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 30,
  maxTrackedKeys: 10_000,
});

const demoDownloadLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 15,
  maxTrackedKeys: 10_000,
});

const RATE_LIMITERS: Record<RateLimiterBucket, ReturnType<typeof createRateLimiter>> = {
  demoDownload: demoDownloadLimiter,
  matchFlag: matchFlagLimiter,
  competitionAction: competitionActionLimiter,
  profileAction: profileActionLimiter,
  profileRead: profileReadLimiter,
  clipAction: clipActionLimiter,
  auth: authLimiter,
  admin: adminLimiter,
  api: apiLimiter,
  page: pageLimiter,
};

const BLOCKED_INTERNAL_PREFIXES = ["/_image", "/_server-islands"];

function isPrivilegedPath(pathname: string): boolean {
  return (
    pathname === "/admin" ||
    pathname.startsWith("/admin/") ||
    pathname.startsWith("/auth/")
  );
}

function buildCspHeader(isHttps: boolean, r2PublicBaseUrl: string | null): string {
  const isDev = import.meta.env.DEV;
  let r2Origin = "";
  if (r2PublicBaseUrl) {
    try {
      r2Origin = ` ${new URL(r2PublicBaseUrl).origin}`;
    } catch {
      r2Origin = "";
    }
  }

  const directives = [
    "default-src 'self'",
    isDev ? "script-src 'self' 'unsafe-inline'" : "script-src 'self'",
    isDev ? "style-src 'self' 'unsafe-inline'" : "style-src 'self'",
    `img-src 'self' data:${r2Origin} ${STEAM_AVATAR_CDN_ORIGIN}`,
    `media-src 'self'${r2Origin}`,
    "font-src 'self'",
    isDev ? "connect-src 'self' ws: wss:" : "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self' https://steamcommunity.com",
    "object-src 'none'",
  ];
  if (isHttps && !isDev) {
    directives.push("upgrade-insecure-requests");
  }
  return directives.join("; ");
}

function applySecurityHeaders(
  response: Response,
  isHttps: boolean,
  r2PublicBaseUrl: string | null,
  options: { isApiRoute: boolean; isPublicV1Api: boolean; isPrivileged: boolean },
): Response {
  const headers = new Headers(response.headers);
  headers.set("Content-Security-Policy", buildCspHeader(isHttps, r2PublicBaseUrl));
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  );
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set(
    "Cross-Origin-Resource-Policy",
    options.isPublicV1Api ? "cross-origin" : "same-origin",
  );

  if (options.isPublicV1Api) {
    headers.set("Access-Control-Allow-Origin", "*");
    headers.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Accept, Content-Type");
  }

  if (options.isPrivileged) {
    headers.set("Cache-Control", "no-store, private");
    headers.set("Pragma", "no-cache");
  } else if (
    !options.isApiRoute &&
    response.status === 200 &&
    !headers.has("Cache-Control")
  ) {
    headers.set("Cache-Control", PUBLIC_CACHE_CONTROL);
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export const onRequest = defineMiddleware(async (context, next) => {
  const { request, url, clientAddress } = context;
  const env = getWebEnv();
  const isHttps = env.publicSiteUrl.startsWith("https://");
  const pathname = url.pathname;
  const isApiRoute = pathname.startsWith("/api/");
  const isPublicV1Api = pathname.startsWith("/api/v1/");
  const isPlayerMatchFlagStatus = isPlayerMatchFlagStatusPath(pathname);
  const isPlayerAction = isPlayerActionPath(pathname);
  const isPrivileged = isPrivilegedPath(pathname) || isPlayerAction;
  const allowsPost = isPrivileged && !isPlayerMatchFlagStatus;

  // 0. CORS preflight for public read-only /api/v1/* endpoints
  if (isPublicV1Api && request.method === "OPTIONS") {
    const preflight = new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Max-Age": "86400",
        "Cache-Control": "public, max-age=86400",
      },
    });
    return applySecurityHeaders(preflight, isHttps, env.r2PublicBaseUrl, {
      isApiRoute: true,
      isPublicV1Api: true,
      isPrivileged: false,
    });
  }

  // 1. Strict HTTP method enforcement (POST allowed strictly on /auth/*, /admin/* and player action routes)
  const methodAllowed = allowsPost
    ? request.method === "GET" ||
      request.method === "HEAD" ||
      request.method === "POST"
    : request.method === "GET" || request.method === "HEAD";

  if (!methodAllowed) {
    const res = isApiRoute
      ? errorResponse("METHOD_NOT_ALLOWED", "Only GET and HEAD are supported.", 405)
      : new Response("Method Not Allowed", { status: 405 });
    const secured = applySecurityHeaders(res, isHttps, env.r2PublicBaseUrl, {
      isApiRoute,
      isPublicV1Api,
      isPrivileged,
    });
    secured.headers.set(
      "Allow",
      allowsPost
        ? "GET, HEAD, POST"
        : isPublicV1Api
          ? "GET, HEAD, OPTIONS"
          : "GET, HEAD",
    );
    return secured;
  }

  // 2. Same-origin Origin/Referer guard on mutating privileged requests
  if (isPrivileged && request.method === "POST") {
    if (!isSameOriginMutation(request, env.publicSiteUrl)) {
      return applySecurityHeaders(
        new Response("Forbidden: Origin mismatch", {
          status: 403,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        }),
        isHttps,
        env.r2PublicBaseUrl,
        { isApiRoute: false, isPublicV1Api: false, isPrivileged: true },
      );
    }
  }

  // 3. Disable unused Astro image optimization / server island internal endpoints
  if (
    BLOCKED_INTERNAL_PREFIXES.some(
      (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
    )
  ) {
    return applySecurityHeaders(
      new Response("Not Found", { status: 404 }),
      isHttps,
      env.r2PublicBaseUrl,
      { isApiRoute: false, isPublicV1Api: false, isPrivileged },
    );
  }

  // 4. Per-IP rate limiting (exempting local Docker container healthchecks)
  const ip = extractClientIp(request, clientAddress, env.trustCloudflareProxy);
  const isLocalHealthCheck =
    pathname === "/api/v1/health" && isLoopbackIp(ip);

  if (!isLocalHealthCheck) {
    const limiter = RATE_LIMITERS[selectRateLimiterBucket(pathname, request.method)];
    const rate = limiter.check(normalizeRateLimitIp(ip));
    if (!rate.allowed) {
      const res = isApiRoute
        ? errorResponse(
            "RATE_LIMITED",
            "Too many requests. Please slow down.",
            429,
          )
        : new Response("Too Many Requests", {
            status: 429,
            headers: {
              "Content-Type": "text/plain; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
      const secured = applySecurityHeaders(res, isHttps, env.r2PublicBaseUrl, {
        isApiRoute,
        isPublicV1Api,
        isPrivileged,
      });
      secured.headers.set("Retry-After", String(rate.retryAfterSeconds));
      return secured;
    }
  }

  const response = await next();
  return applySecurityHeaders(response, isHttps, env.r2PublicBaseUrl, {
    isApiRoute,
    isPublicV1Api,
    isPrivileged,
  });
});
