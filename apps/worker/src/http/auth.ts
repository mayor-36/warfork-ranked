import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { servers, type Database } from "@warfork-ranked/db";

export const API_TOKEN_PREFIX = "wfr_";
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

export interface AuthenticatedServer {
  id: number;
  slug: string;
  name: string;
  region: string;
  isActive: boolean;
  archivedAt?: Date | null;
  apiTokenHash: string | null;
}

export type ServerAuthResult =
  | {
      ok: true;
      server: AuthenticatedServer;
    }
  | {
      ok: false;
      status: 401 | 403;
      error: string;
    };

/**
 * Generates a high-entropy per-server API token prefixed with `wfr_`.
 */
export function generateApiToken(): string {
  return `${API_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
}

/**
 * Computes the lowercase SHA-256 hex digest of a plaintext API token.
 */
export function hashApiToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Constant-time comparison of a candidate plaintext token against a stored SHA-256 hex digest.
 */
export function verifyApiTokenHash(
  candidateToken: string,
  storedHashHex: string,
): boolean {
  const trimmedCandidate = candidateToken.trim();
  const normalizedStored = storedHashHex.trim().toLowerCase();
  if (!trimmedCandidate || !SHA256_HEX_REGEX.test(normalizedStored)) {
    return false;
  }

  const candidateBuf = Buffer.from(hashApiToken(trimmedCandidate), "hex");
  const storedBuf = Buffer.from(normalizedStored, "hex");
  if (candidateBuf.length !== 32 || storedBuf.length !== 32) {
    return false;
  }
  return timingSafeEqual(candidateBuf, storedBuf);
}

/**
 * Extracts a Bearer token from an HTTP Authorization header value.
 */
export function extractBearerToken(
  authorizationHeader: string | string[] | undefined,
): string | null {
  const raw = Array.isArray(authorizationHeader)
    ? authorizationHeader[0]
    : authorizationHeader;
  if (typeof raw !== "string") {
    return null;
  }
  const match = /^\s*Bearer\s+(\S+)\s*$/i.exec(raw);
  return match?.[1] ?? null;
}

/**
 * Looks up a server row by its stored SHA-256 API token hash.
 */
export async function findServerByTokenHash(
  db: Database,
  tokenHash: string,
): Promise<AuthenticatedServer | null> {
  const rows = await db
    .select({
      id: servers.id,
      slug: servers.slug,
      name: servers.name,
      region: servers.region,
      isActive: servers.isActive,
      archivedAt: servers.archivedAt,
      apiTokenHash: servers.apiTokenHash,
    })
    .from(servers)
    .where(and(eq(servers.apiTokenHash, tokenHash), isNull(servers.archivedAt)))
    .limit(1);

  return rows[0] ?? null;
}

/**
 * Authenticates a Bearer token against `servers.api_token_hash` using constant-time
 * verification and ensures the matched server is active.
 */
export async function authenticateServerToken(
  token: string | null,
  lookupFn: (tokenHash: string) => Promise<AuthenticatedServer | null>,
): Promise<ServerAuthResult> {
  if (!token || !token.trim()) {
    return {
      ok: false,
      status: 401,
      error: "Missing or malformed Authorization Bearer token.",
    };
  }

  const tokenHash = hashApiToken(token.trim());
  const server = await lookupFn(tokenHash);
  if (
    !server ||
    !server.apiTokenHash ||
    !verifyApiTokenHash(token, server.apiTokenHash)
  ) {
    return {
      ok: false,
      status: 401,
      error: "Invalid server API token.",
    };
  }

  if (!server.isActive || server.archivedAt != null) {
    return {
      ok: false,
      status: 403,
      error: `Server "${server.slug}" is inactive or archived.`,
    };
  }

  return { ok: true, server };
}
