import { defineMiddleware } from "astro:middleware";
import { getWebEnv } from "./lib/env.js";
import { errorResponse, PUBLIC_CACHE_CONTROL } from "./lib/http.js";
import {
  createRateLimiter,
  extractClientIp,
  isLoopbackIp,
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

const BLOCKED_INTERNAL_PREFIXES = ["/_image", "/_server-islands"];

function buildCspHeader(isHttps: boolean): string {
  const isDev = import.meta.env.DEV;
  const directives = [
    "default-src 'self'",
    isDev ? "script-src 'self' 'unsafe-inline'" : "script-src 'self'",
    isDev ? "style-src 'self' 'unsafe-inline'" : "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    isDev ? "connect-src 'self' ws: wss:" : "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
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
  isApiRoute: boolean,
): Response {
  const headers = new Headers(response.headers);
  headers.set("Content-Security-Policy", buildCspHeader(isHttps));
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  );
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");

  if (!isApiRoute && response.status === 200 && !headers.has("Cache-Control")) {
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

  // 1. Strict read-only HTTP method enforcement
  if (request.method !== "GET" && request.method !== "HEAD") {
    const res = isApiRoute
      ? errorResponse("METHOD_NOT_ALLOWED", "Only GET and HEAD are supported.", 405)
      : new Response("Method Not Allowed", { status: 405 });
    const secured = applySecurityHeaders(res, isHttps, isApiRoute);
    secured.headers.set("Allow", "GET, HEAD");
    return secured;
  }

  // 2. Disable unused Astro image optimization / server island internal endpoints
  if (
    BLOCKED_INTERNAL_PREFIXES.some(
      (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
    )
  ) {
    return applySecurityHeaders(
      new Response("Not Found", { status: 404 }),
      isHttps,
      false,
    );
  }

  // 3. Per-IP rate limiting (exempting local Docker container healthchecks)
  const ip = extractClientIp(request, clientAddress, env.trustCloudflareProxy);
  const isLocalHealthCheck =
    pathname === "/api/v1/health" && isLoopbackIp(ip);

  if (!isLocalHealthCheck) {
    const limiter = isApiRoute ? apiLimiter : pageLimiter;
    const rate = limiter.check(ip);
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
      const secured = applySecurityHeaders(res, isHttps, isApiRoute);
      secured.headers.set("Retry-After", String(rate.retryAfterSeconds));
      return secured;
    }
  }

  const response = await next();
  return applySecurityHeaders(response, isHttps, isApiRoute);
});
