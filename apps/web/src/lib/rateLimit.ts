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
      if (opsSincePrune >= 256 || buckets.size >= maxTrackedKeys) {
        opsSincePrune = 0;
        pruneExpired(now);
      }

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
  return IP_CHAR_REGEX.test(first) ? first : null;
}

function parseRightmostIpHeader(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  const parts = raw.split(",");
  const last = parts[parts.length - 1]?.trim() ?? "";
  return IP_CHAR_REGEX.test(last) ? last : null;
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
