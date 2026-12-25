import type { IncomingMessage } from "node:http";
import net from "node:net";
import { isAllowedBotSourceIp } from "./botInternal.js";

export const DEFAULT_INTERNAL_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_INTERNAL_RATE_LIMIT_MAX = 300;
export const DEFAULT_INTERNAL_AUTH_FAIL_WINDOW_MS = 60_000;
export const DEFAULT_INTERNAL_AUTH_FAIL_MAX = 15;

export interface FixedWindowLimiterOptions {
  windowMs: number;
  maxRequests: number;
  maxTrackedKeys?: number;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtMs: number;
  retryAfterSeconds: number;
}

export interface BlockCheckResult {
  blocked: boolean;
  retryAfterSeconds: number;
  resetAtMs: number;
}

interface BucketEntry {
  count: number;
  resetAtMs: number;
}

const IP_CHAR_REGEX = /^[0-9a-fA-F:.]{2,64}$/;

/**
 * Memory-bounded fixed-window rate limiter.
 * Evicts expired buckets periodically and drops oldest keys if `maxTrackedKeys`
 * is reached so distributed floods cannot exhaust Node heap.
 */
export function createFixedWindowLimiter(options: FixedWindowLimiterOptions) {
  const { windowMs, maxRequests, maxTrackedKeys = 10_000 } = options;
  const buckets = new Map<string, BucketEntry>();
  let opsSincePrune = 0;

  const pruneExpired = (now: number): void => {
    for (const [key, entry] of buckets) {
      if (entry.resetAtMs <= now) {
        buckets.delete(key);
      }
    }
  };

  const maybePrune = (now: number): void => {
    opsSincePrune += 1;
    if (opsSincePrune >= 256 || buckets.size >= maxTrackedKeys) {
      opsSincePrune = 0;
      pruneExpired(now);
    }
  };

  const increment = (key: string, now: number): RateLimitResult => {
    maybePrune(now);

    const existing = buckets.get(key);
    if (!existing || existing.resetAtMs <= now) {
      if (!existing && buckets.size >= maxTrackedKeys) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) {
          buckets.delete(oldestKey);
        }
      }
      const resetAtMs = now + windowMs;
      buckets.set(key, { count: 1, resetAtMs });
      return {
        allowed: maxRequests >= 1,
        limit: maxRequests,
        remaining: Math.max(0, maxRequests - 1),
        resetAtMs,
        retryAfterSeconds: Math.max(1, Math.ceil(windowMs / 1000)),
      };
    }

    if (existing.count >= maxRequests) {
      return {
        allowed: false,
        limit: maxRequests,
        remaining: 0,
        resetAtMs: existing.resetAtMs,
        retryAfterSeconds: Math.max(
          1,
          Math.ceil((existing.resetAtMs - now) / 1000),
        ),
      };
    }

    existing.count += 1;
    return {
      allowed: true,
      limit: maxRequests,
      remaining: Math.max(0, maxRequests - existing.count),
      resetAtMs: existing.resetAtMs,
      retryAfterSeconds: Math.max(
        1,
        Math.ceil((existing.resetAtMs - now) / 1000),
      ),
    };
  };

  return {
    check(key: string, now: number = Date.now()): RateLimitResult {
      return increment(key, now);
    },

    isBlocked(key: string, now: number = Date.now()): BlockCheckResult {
      const existing = buckets.get(key);
      if (!existing || existing.resetAtMs <= now) {
        if (existing && existing.resetAtMs <= now) {
          buckets.delete(key);
        }
        return {
          blocked: false,
          retryAfterSeconds: 0,
          resetAtMs: now,
        };
      }
      if (existing.count >= maxRequests) {
        return {
          blocked: true,
          retryAfterSeconds: Math.max(
            1,
            Math.ceil((existing.resetAtMs - now) / 1000),
          ),
          resetAtMs: existing.resetAtMs,
        };
      }
      return {
        blocked: false,
        retryAfterSeconds: 0,
        resetAtMs: existing.resetAtMs,
      };
    },

    record(key: string, now: number = Date.now()): RateLimitResult {
      return increment(key, now);
    },
  };
}

function expandIpv6Groups(rawIp: string): string[] | null {
  let ip = rawIp.toLowerCase();
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx !== -1) {
    ip = ip.slice(0, zoneIdx);
  }

  // Handle embedded IPv4 suffix (e.g. ::ffff:192.0.2.1 or 2001:db8::192.0.2.1)
  const lastColon = ip.lastIndexOf(":");
  if (lastColon !== -1 && ip.includes(".")) {
    const v4Part = ip.slice(lastColon + 1);
    if (!net.isIPv4(v4Part)) {
      return null;
    }
    const octets = v4Part.split(".").map((n) => Number.parseInt(n, 10));
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = ip.split("::");
  if (halves.length > 2) {
    return null;
  }

  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && left.length !== 8) {
    return null;
  }
  if (halves.length === 2 && missing < 1) {
    return null;
  }

  const groups =
    halves.length === 2
      ? [...left, ...Array<string>(missing).fill("0"), ...right]
      : left;
  if (groups.length !== 8) {
    return null;
  }
  return groups.map((g) => g.padStart(4, "0"));
}

/**
 * Normalizes client IPs for rate-limit bucketing:
 * - Unwraps IPv4-mapped IPv6 (`::ffff:a.b.c.d` -> `a.b.c.d`)
 * - Leaves IPv4 addresses unchanged
 * - Collapses IPv6 addresses to their `/64` prefix so rotating the low 64 bits
 *   cannot bypass per-IP rate limits.
 */
export function normalizeClientIp(ip: string): string {
  const trimmed = ip.trim();
  if (!trimmed) {
    return "unknown";
  }

  if (net.isIPv4(trimmed)) {
    return trimmed;
  }

  const v4Mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(trimmed);
  if (v4Mapped?.[1] && net.isIPv4(v4Mapped[1])) {
    return v4Mapped[1];
  }

  if (net.isIPv6(trimmed)) {
    const groups = expandIpv6Groups(trimmed);
    if (groups) {
      return `${groups[0]}:${groups[1]}:${groups[2]}:${groups[3]}::/64`;
    }
  }

  return trimmed;
}

function headerToString(
  value: string | string[] | undefined,
): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && value.length > 0) {
    return value.join(",");
  }
  return null;
}

function parseFirstIpToken(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  const first = raw.split(",")[0]?.trim() ?? "";
  return IP_CHAR_REGEX.test(first) && net.isIP(first) !== 0 ? first : null;
}

function parseRightmostIpToken(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  const parts = raw.split(",");
  for (let i = parts.length - 1; i >= 0; i--) {
    const candidate = parts[i]?.trim() ?? "";
    if (IP_CHAR_REGEX.test(candidate) && net.isIP(candidate) !== 0) {
      return candidate;
    }
  }
  return null;
}

/**
 * Extracts and normalizes the client IP for `/api/internal/*` rate limiting.
 * Proxy headers (`CF-Connecting-IP`, `X-Forwarded-For`) are honored ONLY when
 * the TCP socket peer is a trusted private/loopback reverse proxy (e.g. Caddy).
 */
export function extractInternalClientIp(
  req: IncomingMessage,
  getRemoteAddressFn?: (req: IncomingMessage) => string | undefined,
): string {
  const socketIp = getRemoteAddressFn
    ? getRemoteAddressFn(req)
    : req.socket.remoteAddress;

  if (isAllowedBotSourceIp(socketIp)) {
    const cfIp = parseFirstIpToken(
      headerToString(req.headers["cf-connecting-ip"]),
    );
    if (cfIp) {
      return normalizeClientIp(cfIp);
    }

    const forwarded = parseRightmostIpToken(
      headerToString(req.headers["x-forwarded-for"]),
    );
    if (forwarded) {
      return normalizeClientIp(forwarded);
    }
  }

  if (typeof socketIp === "string" && socketIp.trim().length > 0) {
    return normalizeClientIp(socketIp);
  }

  return "unknown";
}
