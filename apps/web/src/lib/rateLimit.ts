import net from "node:net";

export interface RateLimiterOptions {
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
export function createRateLimiter(options: RateLimiterOptions) {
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

  return {
    check(key: string, now: number = Date.now()): RateLimitResult {
      opsSincePrune += 1;
      if (opsSincePrune >= 256) {
        opsSincePrune = 0;
        pruneExpired(now);
      }

      const existing = buckets.get(key);
      if (!existing || existing.resetAtMs <= now) {
        if (existing) {
          // Delete first so re-insertion refreshes Map order to match new resetAtMs (S3-03)
          buckets.delete(key);
        } else if (buckets.size >= maxTrackedKeys) {
          const oldestKey = buckets.keys().next().value;
          if (oldestKey !== undefined) {
            buckets.delete(oldestKey);
          }
        }
        const resetAtMs = now + windowMs;
        buckets.set(key, { count: 1, resetAtMs });
        return {
          allowed: true,
          limit: maxRequests,
          remaining: Math.max(0, maxRequests - 1),
          resetAtMs,
          retryAfterSeconds: Math.ceil(windowMs / 1000),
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
    },
  };
}

function parseSingleIpHeader(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  const first = raw.split(",")[0]?.trim() ?? "";
  return IP_CHAR_REGEX.test(first) && net.isIP(first) !== 0 ? first : null;
}

function parseRightmostIpHeader(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  const parts = raw.split(",");
  const last = parts[parts.length - 1]?.trim() ?? "";
  return IP_CHAR_REGEX.test(last) && net.isIP(last) !== 0 ? last : null;
}

export function extractClientIp(
  request: Request,
  clientAddress: string | undefined,
  trustCloudflareProxy: boolean,
): string {
  if (trustCloudflareProxy) {
    const cfIp = parseSingleIpHeader(request.headers.get("cf-connecting-ip"));
    if (cfIp) {
      return cfIp;
    }
  }

  const trimmed = clientAddress?.trim() ?? "";
  if (trimmed.length > 0 && IP_CHAR_REGEX.test(trimmed)) {
    return trimmed;
  }

  // Only fall back to rightmost X-Forwarded-For hop when clientAddress is unavailable
  const forwarded = parseRightmostIpHeader(request.headers.get("x-forwarded-for"));
  if (forwarded) {
    return forwarded;
  }

  return "unknown";
}

export function isLoopbackIp(ip: string): boolean {
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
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
export function normalizeRateLimitIp(ip: string): string {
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
      // Unwrap hex-formatted IPv4-mapped IPv6 (e.g. ::ffff:c000:0201 -> 192.0.2.1)
      if (
        groups[0] === "0000" &&
        groups[1] === "0000" &&
        groups[2] === "0000" &&
        groups[3] === "0000" &&
        groups[4] === "0000" &&
        groups[5] === "ffff"
      ) {
        const hi = Number.parseInt(groups[6]!, 16);
        const lo = Number.parseInt(groups[7]!, 16);
        return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
      }
      return `${groups[0]}:${groups[1]}:${groups[2]}:${groups[3]}::/64`;
    }
  }

  return trimmed;
}
