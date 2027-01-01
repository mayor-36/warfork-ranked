import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  botInternalCeremonialDmProvisionSchema,
  botInternalCommunityProbeSchema,
  botInternalCompetitionProvisionSchema,
  botInternalProvisionSchema,
  botInternalRerollSchema,
  getRegionLabel,
  internalClientSettingsBatchSchema,
  internalModerationEventsBatchSchema,
  internalServerMapsSyncSchema,
  internalVetoEventSchema,
  matchLogSchema,
  type ClientSettingsSnapshot,
  type InternalModerationEvent,
  type InternalVetoEvent,
} from "@warfork-ranked/shared";
import { eq } from "drizzle-orm";
import { servers, type Database } from "@warfork-ranked/db";
import type { UnlockedMatchAchievement } from "../ingest/achievements.js";
import type { PlayerMatchXpDelta } from "../ingest/xp.js";
import {
  getClipPermissionsSnapshot,
  type ClipPermissionsSnapshot,
} from "../clips/permissions.js";
import {
  getMappoolsSnapshot,
  type InternalMappoolsSnapshot,
} from "../competitions/mappools.js";
import {
  getCupAssignmentForServer,
  processInternalVetoEvent,
  type CupAssignmentSnapshot,
  type VetoEventProcessResult,
} from "../competitions/cupVetoSync.js";
import {
  getModerationSnapshot,
  recordModerationEvents,
  redactMatchIngestNames,
  type ModerationSnapshot,
} from "../ingest/moderation.js";
import { recordClientSettingsSnapshots } from "../ingest/clientSettings.js";
import {
  determineWinnerTeam,
  ingestMatch,
  DEFAULT_SEASON_ID,
  type IngestMatchOptions,
  type IngestMatchResult,
} from "../ingest/processor.js";
import {
  getRegionRatingsSnapshot,
  type PlayerMatchRatingDelta,
  type RegionRatingsSnapshot,
} from "../ingest/ranks.js";
import { defaultLogger, serializeError, type Logger } from "../logger.js";
import { MAX_FUTURE_SKEW_MS, MAX_MATCH_AGE_MS } from "../sftp/poller.js";
import {
  authenticateServerToken,
  extractBearerToken,
  findServerByTokenHash,
  type AuthenticatedServer,
} from "./auth.js";
import {
  isAllowedBotSourceIp,
  probeCommunityServers,
  provisionCeremonialDmServer,
  provisionCupMatchServer,
  provisionPickupServer,
  rerollPickupServer,
  verifyBotInternalToken,
  type BotInternalDeps,
} from "./botInternal.js";
import {
  createFixedWindowLimiter,
  DEFAULT_INTERNAL_AUTH_FAIL_MAX,
  DEFAULT_INTERNAL_AUTH_FAIL_WINDOW_MS,
  DEFAULT_INTERNAL_RATE_LIMIT_MAX,
  DEFAULT_INTERNAL_RATE_LIMIT_WINDOW_MS,
  extractInternalClientIp,
} from "./rateLimit.js";
import {
  createInternalSnapshotCache,
  invalidateRatingsSnapshotCache,
  type CachedSnapshotEntry,
} from "./snapshotCache.js";

export const MAX_INTERNAL_BODY_BYTES = 256 * 1024;
export const MAX_INTERNAL_QUERY_PARAM_LENGTH = 32;
export const SUPPORTED_INTERNAL_GAMETYPES: ReadonlySet<string> = new Set([
  "duel",
]);
export const SUPPORTED_INTERNAL_SEASONS: ReadonlySet<string> = new Set([
  DEFAULT_SEASON_ID,
]);
export const DEFAULT_INTERNAL_KEEP_ALIVE_TIMEOUT_MS = 5_000;
export const DEFAULT_INTERNAL_HEADERS_TIMEOUT_MS = 10_000;
export const DEFAULT_INTERNAL_REQUEST_TIMEOUT_MS = 30_000;

export interface InternalApiDependencies {
  db?: Database;
  findServerByTokenHashFn?: (
    tokenHash: string,
  ) => Promise<AuthenticatedServer | null>;
  getSnapshotFn?: (params: {
    region: string;
    gametype?: string;
    seasonId?: string;
  }) => Promise<RegionRatingsSnapshot>;
  ingestMatchFn?: (
    rawPayload: unknown,
    options?: IngestMatchOptions,
  ) => Promise<IngestMatchResult>;
  onUnsyncedSteamPlayers?: () => void;
  getModerationSnapshotFn?: () => Promise<ModerationSnapshot>;
  getClipPermissionsSnapshotFn?: () => Promise<ClipPermissionsSnapshot>;
  getMappoolsSnapshotFn?: () => Promise<InternalMappoolsSnapshot>;
  getCupAssignmentFn?: (serverId: number) => Promise<CupAssignmentSnapshot>;
  processVetoEventFn?: (
    serverId: number,
    event: InternalVetoEvent,
  ) => Promise<VetoEventProcessResult>;
  recordModerationEventsFn?: (
    serverId: number,
    events: readonly InternalModerationEvent[],
  ) => Promise<number>;
  recordClientSettingsFn?: (
    serverId: number,
    snapshots: readonly ClientSettingsSnapshot[],
  ) => Promise<number>;
  updateServerInstalledMapsFn?: (
    serverId: number,
    maps: readonly string[],
  ) => Promise<void>;
  redactMatchIngestNamesFn?: (
    players: readonly PlayerMatchRatingDelta[],
    achievements: readonly UnlockedMatchAchievement[],
    xp?: readonly PlayerMatchXpDelta[],
  ) => Promise<{
    players: PlayerMatchRatingDelta[];
    achievements: UnlockedMatchAchievement[];
    xp?: PlayerMatchXpDelta[];
  }>;
  botInternalApiToken?: string;
  rconEncKey?: string;
  allowPublicRcon?: boolean;
  getRemoteAddressFn?: (req: IncomingMessage) => string | undefined;
  botInternalDeps?: Partial<BotInternalDeps>;
  now?: () => number;
  maxMatchAgeMs?: number;
  logger?: Logger;
  generalRateLimit?: { windowMs: number; maxRequests: number };
  authFailureRateLimit?: { windowMs: number; maxFailures: number };
  ratingsCacheTtlMs?: number;
  moderationCacheTtlMs?: number;
  clipPermissionsCacheTtlMs?: number;
  mappoolsCacheTtlMs?: number;
  headersTimeoutMs?: number;
  requestTimeoutMs?: number;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super(`Request body exceeds ${MAX_INTERNAL_BODY_BYTES} bytes`);
  }
}

class InvalidJsonError extends Error {
  constructor() {
    super("Request body is not valid JSON");
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

function sendPayloadTooLarge(
  req: IncomingMessage,
  res: ServerResponse,
  message: string,
): void {
  req.pause();
  const payload = JSON.stringify({ error: message });
  res.writeHead(413, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "close",
  });
  res.end(payload);
}

function sendCachedSnapshot(
  req: IncomingMessage,
  res: ServerResponse,
  cached: CachedSnapshotEntry,
): void {
  if (matchesIfNoneMatch(req.headers["if-none-match"], cached.version)) {
    res.writeHead(304, {
      ETag: cached.etag,
      "Cache-Control": "no-store",
    });
    res.end();
    return;
  }

  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ETag: cached.etag,
  });
  res.end(cached.serializedBody);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const contentLengthHeader = req.headers["content-length"];
  if (typeof contentLengthHeader === "string") {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > MAX_INTERNAL_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_INTERNAL_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }

  const rawText = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(rawText);
  } catch {
    throw new InvalidJsonError();
  }
}

function matchesIfNoneMatch(
  headerValue: string | string[] | undefined,
  version: string,
): boolean {
  const raw = Array.isArray(headerValue) ? headerValue.join(",") : headerValue;
  if (typeof raw !== "string" || !raw.trim()) {
    return false;
  }

  return raw.split(",").some((part) => {
    let tag = part.trim();
    if (tag.startsWith("W/") || tag.startsWith("w/")) {
      tag = tag.slice(2).trim();
    }
    if (tag.startsWith('"') && tag.endsWith('"') && tag.length >= 2) {
      tag = tag.slice(1, -1);
    }
    tag = tag.replace(/-(?:gzip|zstd|br)$/i, "");
    return tag === version;
  });
}

/**
 * Creates the worker's internal HTTP server for `/api/internal/*` sidecar endpoints.
 */
export function createInternalApiServer(
  deps: InternalApiDependencies,
): Server {
  const logger = deps.logger ?? defaultLogger;
  const nowFn = deps.now ?? Date.now;

  const generalLimiter = createFixedWindowLimiter({
    windowMs:
      deps.generalRateLimit?.windowMs ?? DEFAULT_INTERNAL_RATE_LIMIT_WINDOW_MS,
    maxRequests:
      deps.generalRateLimit?.maxRequests ?? DEFAULT_INTERNAL_RATE_LIMIT_MAX,
  });

  const authFailLimiter = createFixedWindowLimiter({
    windowMs:
      deps.authFailureRateLimit?.windowMs ??
      DEFAULT_INTERNAL_AUTH_FAIL_WINDOW_MS,
    maxRequests:
      deps.authFailureRateLimit?.maxFailures ?? DEFAULT_INTERNAL_AUTH_FAIL_MAX,
  });

  const snapshotCache = createInternalSnapshotCache({
    ratingsTtlMs: deps.ratingsCacheTtlMs,
    moderationTtlMs: deps.moderationCacheTtlMs,
    clipPermissionsTtlMs: deps.clipPermissionsCacheTtlMs,
    mappoolsTtlMs: deps.mappoolsCacheTtlMs,
    now: nowFn,
  });

  const lookupServer =
    deps.findServerByTokenHashFn ??
    ((tokenHash: string) => {
      if (!deps.db) {
        throw new Error("Database connection is required for token lookup.");
      }
      return findServerByTokenHash(deps.db, tokenHash);
    });

  const getSnapshot =
    deps.getSnapshotFn ??
    ((params: { region: string; gametype?: string; seasonId?: string }) => {
      if (!deps.db) {
        throw new Error("Database connection is required for ratings snapshot.");
      }
      return getRegionRatingsSnapshot(deps.db, params);
    });

  const runIngest =
    deps.ingestMatchFn ??
    ((rawPayload: unknown, options?: IngestMatchOptions) => {
      if (!deps.db) {
        throw new Error("Database connection is required for match ingest.");
      }
      return ingestMatch(deps.db, rawPayload, options);
    });

  const getModSnapshot =
    deps.getModerationSnapshotFn ??
    (() => {
      if (!deps.db) {
        throw new Error("Database connection is required for moderation snapshot.");
      }
      return getModerationSnapshot(deps.db);
    });

  const getClipPermsSnapshot =
    deps.getClipPermissionsSnapshotFn ??
    (() => {
      if (!deps.db) {
        throw new Error("Database connection is required for clip permissions snapshot.");
      }
      return getClipPermissionsSnapshot(deps.db);
    });

  const getMappoolsSnap =
    deps.getMappoolsSnapshotFn ??
    (() => {
      if (!deps.db) {
        throw new Error("Database connection is required for mappools snapshot.");
      }
      return getMappoolsSnapshot(deps.db);
    });

  const getCupAssignment =
    deps.getCupAssignmentFn ??
    ((serverId: number) => {
      if (!deps.db) {
        throw new Error("Database connection is required for cup assignment.");
      }
      return getCupAssignmentForServer(deps.db, serverId);
    });

  const handleVetoEvent =
    deps.processVetoEventFn ??
    ((serverId: number, event: InternalVetoEvent) => {
      if (!deps.db) {
        throw new Error("Database connection is required for veto events.");
      }
      return processInternalVetoEvent(deps.db, serverId, event, { logger });
    });

  const saveModEvents =
    deps.recordModerationEventsFn ??
    ((serverId: number, events: readonly InternalModerationEvent[]) => {
      if (!deps.db) {
        throw new Error("Database connection is required for moderation events.");
      }
      return recordModerationEvents(deps.db, serverId, events);
    });

  const saveClientSettings =
    deps.recordClientSettingsFn ??
    ((serverId: number, snapshots: readonly ClientSettingsSnapshot[]) => {
      if (!deps.db) {
        throw new Error("Database connection is required for client settings.");
      }
      return recordClientSettingsSnapshots(deps.db, serverId, snapshots);
    });

  const saveServerInstalledMaps =
    deps.updateServerInstalledMapsFn ??
    (async (serverId: number, installedMaps: readonly string[]) => {
      if (!deps.db) {
        throw new Error("Database connection is required for server maps sync.");
      }
      const now = new Date();
      await deps.db
        .update(servers)
        .set({
          installedMaps: [...installedMaps],
          installedMapsSyncedAt: now,
          updatedAt: now,
        })
        .where(eq(servers.id, serverId));
    });

  const redactIngest =
    deps.redactMatchIngestNamesFn ??
    (async (
      players: readonly PlayerMatchRatingDelta[],
      achievements: readonly UnlockedMatchAchievement[],
      xp: readonly PlayerMatchXpDelta[] = [],
    ) => {
      if (!deps.db) {
        return {
          players: [...players],
          achievements: [...achievements],
          xp: [...xp],
        };
      }
      return redactMatchIngestNames(deps.db, players, achievements, xp);
    });

  const authenticateInternalRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    clientIp: string,
  ): Promise<AuthenticatedServer | null> => {
    const blocked = authFailLimiter.isBlocked(clientIp, nowFn());
    if (blocked.blocked) {
      logger.warn("internal_api_auth_rate_limited", {
        clientIp,
        retryAfterSeconds: blocked.retryAfterSeconds,
      });
      sendJson(
        res,
        429,
        { error: "Too Many Requests" },
        { "Retry-After": String(blocked.retryAfterSeconds) },
      );
      return null;
    }

    const token = extractBearerToken(req.headers.authorization);
    const auth = await authenticateServerToken(token, lookupServer);
    if (!auth.ok) {
      authFailLimiter.record(clientIp, nowFn());
      sendJson(res, auth.status, { error: auth.error });
      return null;
    }

    return auth.server;
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const pathname = url.pathname;
      const method = (req.method ?? "GET").toUpperCase();

      if (pathname.startsWith("/api/internal/")) {
        const clientIp = extractInternalClientIp(req, deps.getRemoteAddressFn);
        const rate = generalLimiter.check(clientIp, nowFn());
        if (!rate.allowed) {
          logger.warn("internal_api_rate_limited", {
            clientIp,
            pathname,
            retryAfterSeconds: rate.retryAfterSeconds,
          });
          sendJson(
            res,
            429,
            { error: "Too Many Requests" },
            { "Retry-After": String(rate.retryAfterSeconds) },
          );
          return;
        }

        if (pathname === "/api/internal/health") {
          if (method !== "GET") {
            sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET" });
            return;
          }
          sendJson(res, 200, { status: "ok" });
          return;
        }

        if (pathname === "/api/internal/ratings") {
          if (method !== "GET") {
            sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET" });
            return;
          }

          const authServer = await authenticateInternalRequest(
            req,
            res,
            clientIp,
          );
          if (!authServer) {
            return;
          }

          const rawGametype = url.searchParams.get("gametype")?.trim() ?? "";
          let gametype = "duel";
          if (rawGametype.length > 0) {
            const normalizedGametype = rawGametype.toLowerCase();
            if (
              rawGametype.length > MAX_INTERNAL_QUERY_PARAM_LENGTH ||
              !SUPPORTED_INTERNAL_GAMETYPES.has(normalizedGametype)
            ) {
              sendJson(res, 400, {
                error: "Unsupported gametype. Supported values: duel.",
              });
              return;
            }
            gametype = normalizedGametype;
          }

          const rawSeason = url.searchParams.get("season")?.trim() ?? "";
          let seasonId = DEFAULT_SEASON_ID;
          if (rawSeason.length > 0) {
            if (
              rawSeason.length > MAX_INTERNAL_QUERY_PARAM_LENGTH ||
              !SUPPORTED_INTERNAL_SEASONS.has(rawSeason)
            ) {
              sendJson(res, 400, {
                error: `Unsupported season. Supported values: ${DEFAULT_SEASON_ID}.`,
              });
              return;
            }
            seasonId = rawSeason;
          }

          const cached = await snapshotCache.getRatings(
            { region: authServer.region, gametype, seasonId },
            () =>
              getSnapshot({
                region: authServer.region,
                gametype,
                seasonId,
              }),
          );
          sendCachedSnapshot(req, res, cached);
          return;
        }

        if (pathname === "/api/internal/moderation") {
          if (method !== "GET") {
            sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET" });
            return;
          }

          const authServer = await authenticateInternalRequest(
            req,
            res,
            clientIp,
          );
          if (!authServer) {
            return;
          }

          const cached = await snapshotCache.getModeration(() =>
            getModSnapshot(),
          );
          sendCachedSnapshot(req, res, cached);
          return;
        }

        if (pathname === "/api/internal/clips/permissions") {
          if (method !== "GET") {
            sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET" });
            return;
          }

          const authServer = await authenticateInternalRequest(
            req,
            res,
            clientIp,
          );
          if (!authServer) {
            return;
          }

          const cached = await snapshotCache.getClipPermissions(() =>
            getClipPermsSnapshot(),
          );
          sendCachedSnapshot(req, res, cached);
          return;
        }

        if (pathname === "/api/internal/mappools") {
          if (method !== "GET") {
            sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET" });
            return;
          }

          const authServer = await authenticateInternalRequest(
            req,
            res,
            clientIp,
          );
          if (!authServer) {
            return;
          }

          const cached = await snapshotCache.getMappools(() =>
            getMappoolsSnap(),
          );
          sendCachedSnapshot(req, res, cached);
          return;
        }

        if (pathname === "/api/internal/cup-assignment") {
          if (method !== "GET") {
            sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET" });
            return;
          }

          const authServer = await authenticateInternalRequest(
            req,
            res,
            clientIp,
          );
          if (!authServer) {
            return;
          }

          const snapshot = await getCupAssignment(authServer.id);
          const etag = `"${snapshot.version}"`;
          if (matchesIfNoneMatch(req.headers["if-none-match"], snapshot.version)) {
            res.writeHead(304, {
              ETag: etag,
              "Cache-Control": "no-store",
            });
            res.end();
            return;
          }

          sendJson(res, 200, snapshot, { ETag: etag });
          return;
        }

        if (pathname === "/api/internal/competitions/veto-events") {
          if (method !== "POST") {
            sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST" });
            return;
          }

          const authServer = await authenticateInternalRequest(
            req,
            res,
            clientIp,
          );
          if (!authServer) {
            return;
          }

          let rawPayload: unknown;
          try {
            rawPayload = await readJsonBody(req);
          } catch (err: unknown) {
            if (err instanceof PayloadTooLargeError) {
              sendPayloadTooLarge(req, res, err.message);
              return;
            }
            if (err instanceof InvalidJsonError) {
              sendJson(res, 400, { error: err.message });
              return;
            }
            throw err;
          }

          const validation = internalVetoEventSchema.safeParse(rawPayload);
          if (!validation.success) {
            sendJson(res, 400, {
              error: "Invalid veto event payload.",
              issues: validation.error.issues.map((issue) => ({
                path: issue.path.join("."),
                message: issue.message,
              })),
            });
            return;
          }

          const outcome = await handleVetoEvent(authServer.id, validation.data);
          sendJson(res, outcome.status, outcome.body);
          return;
        }

        if (pathname === "/api/internal/server-maps") {
          if (method !== "POST") {
            sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST" });
            return;
          }

          const authServer = await authenticateInternalRequest(
            req,
            res,
            clientIp,
          );
          if (!authServer) {
            return;
          }

          let rawPayload: unknown;
          try {
            rawPayload = await readJsonBody(req);
          } catch (err: unknown) {
            if (err instanceof PayloadTooLargeError) {
              sendPayloadTooLarge(req, res, err.message);
              return;
            }
            if (err instanceof InvalidJsonError) {
              sendJson(res, 400, { error: err.message });
              return;
            }
            throw err;
          }

          const validation = internalServerMapsSyncSchema.safeParse(rawPayload);
          if (!validation.success) {
            sendJson(res, 400, {
              error: "Invalid server maps payload.",
              issues: validation.error.issues.map((issue) => ({
                path: issue.path.join("."),
                message: issue.message,
              })),
            });
            return;
          }

          await saveServerInstalledMaps(authServer.id, validation.data.maps);
          logger.info("internal_api_server_maps_synced", {
            serverSlug: authServer.slug,
            serverId: authServer.id,
            mapCount: validation.data.maps.length,
          });

          sendJson(res, 200, {
            ok: true,
            serverSlug: authServer.slug,
            mapCount: validation.data.maps.length,
          });
          return;
        }

        if (pathname === "/api/internal/moderation/events") {
          if (method !== "POST") {
            sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST" });
            return;
          }

          const authServer = await authenticateInternalRequest(
            req,
            res,
            clientIp,
          );
          if (!authServer) {
            return;
          }

          let rawPayload: unknown;
          try {
            rawPayload = await readJsonBody(req);
          } catch (err: unknown) {
            if (err instanceof PayloadTooLargeError) {
              sendPayloadTooLarge(req, res, err.message);
              return;
            }
            if (err instanceof InvalidJsonError) {
              sendJson(res, 400, { error: err.message });
              return;
            }
            throw err;
          }

          const validation =
            internalModerationEventsBatchSchema.safeParse(rawPayload);
          if (!validation.success) {
            sendJson(res, 400, {
              error: "Invalid moderation events payload.",
              issues: validation.error.issues.map((issue) => ({
                path: issue.path.join("."),
                message: issue.message,
              })),
            });
            return;
          }

          const recordedCount = await saveModEvents(
            authServer.id,
            validation.data.events,
          );
          logger.info("internal_api_moderation_events_recorded", {
            serverSlug: authServer.slug,
            serverId: authServer.id,
            count: recordedCount,
          });

          sendJson(res, 200, {
            status: "recorded",
            count: recordedCount,
          });
          return;
        }

        if (pathname === "/api/internal/client-settings") {
          if (method !== "POST") {
            sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST" });
            return;
          }

          const authServer = await authenticateInternalRequest(
            req,
            res,
            clientIp,
          );
          if (!authServer) {
            return;
          }

          let rawPayload: unknown;
          try {
            rawPayload = await readJsonBody(req);
          } catch (err: unknown) {
            if (err instanceof PayloadTooLargeError) {
              sendPayloadTooLarge(req, res, err.message);
              return;
            }
            if (err instanceof InvalidJsonError) {
              sendJson(res, 400, { error: err.message });
              return;
            }
            throw err;
          }

          const validation =
            internalClientSettingsBatchSchema.safeParse(rawPayload);
          if (!validation.success) {
            sendJson(res, 400, {
              error: "Invalid client settings payload.",
              issues: validation.error.issues.map((issue) => ({
                path: issue.path.join("."),
                message: issue.message,
              })),
            });
            return;
          }

          const recordedCount = await saveClientSettings(
            authServer.id,
            validation.data.snapshots,
          );
          logger.info("internal_api_client_settings_recorded", {
            serverSlug: authServer.slug,
            serverId: authServer.id,
            count: recordedCount,
          });

          sendJson(res, 200, {
            status: "recorded",
            count: recordedCount,
          });
          return;
        }

        if (pathname === "/api/internal/matches/ingest") {
          if (method !== "POST") {
            sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST" });
            return;
          }

          const authServer = await authenticateInternalRequest(
            req,
            res,
            clientIp,
          );
          if (!authServer) {
            return;
          }

          let rawPayload: unknown;
          try {
            rawPayload = await readJsonBody(req);
          } catch (err: unknown) {
            if (err instanceof PayloadTooLargeError) {
              sendPayloadTooLarge(req, res, err.message);
              return;
            }
            if (err instanceof InvalidJsonError) {
              sendJson(res, 400, { error: err.message });
              return;
            }
            throw err;
          }

          const validation = matchLogSchema.safeParse(rawPayload);
          if (!validation.success) {
            sendJson(res, 400, {
              error: "Invalid match log payload.",
              issues: validation.error.issues.map((issue) => ({
                path: issue.path.join("."),
                message: issue.message,
              })),
            });
            return;
          }

          const parsedMatch = validation.data;
          if (parsedMatch.serverSlug !== authServer.slug) {
            logger.warn("internal_api_server_slug_mismatch", {
              authenticatedSlug: authServer.slug,
              payloadServerSlug: parsedMatch.serverSlug,
              matchUuid: parsedMatch.matchUuid,
            });
            sendJson(res, 403, {
              error: `Match serverSlug "${parsedMatch.serverSlug}" is not authorized for token belonging to "${authServer.slug}".`,
            });
            return;
          }

          const nowMs = nowFn();
          const maxAgeMs = deps.maxMatchAgeMs ?? MAX_MATCH_AGE_MS;
          const parsedEndedMs = Date.parse(parsedMatch.endedAt);
          if (
            Number.isFinite(parsedEndedMs) &&
            parsedEndedMs > nowMs + MAX_FUTURE_SKEW_MS
          ) {
            sendJson(res, 400, {
              error: "Match endedAt timestamp is too far in the future.",
            });
            return;
          }
          if (
            Number.isFinite(parsedEndedMs) &&
            Number.isFinite(maxAgeMs) &&
            maxAgeMs > 0 &&
            parsedEndedMs < nowMs - maxAgeMs
          ) {
            sendJson(res, 400, {
              error: "Match endedAt timestamp exceeds maximum accepted age.",
            });
            return;
          }

          const ingestResult = await runIngest(parsedMatch, {
            expectedServerSlug: authServer.slug,
            includeRankDeltas: true,
            logger,
          });

          if (ingestResult.status === "skipped_duplicate") {
            sendJson(res, 200, {
              status: "duplicate",
              matchUuid: ingestResult.matchUuid,
              matchId: ingestResult.matchId,
            });
            return;
          }

          if (
            ingestResult.status === "skipped_bot" ||
            ingestResult.status === "skipped_non_standard_timelimit"
          ) {
            const resolvedRegion = ingestResult.region ?? authServer.region;
            logger.info(
              ingestResult.status === "skipped_bot"
                ? "internal_api_match_skipped_bot"
                : "internal_api_match_skipped_non_standard_timelimit",
              {
                serverSlug: authServer.slug,
                matchUuid: ingestResult.matchUuid,
              },
            );
            sendJson(res, 200, {
              status: "ingested",
              skipped: true,
              matchUuid: ingestResult.matchUuid,
              matchId: null,
              region: resolvedRegion,
              regionLabel: getRegionLabel(resolvedRegion),
              map: ingestResult.mapName ?? parsedMatch.map.toLowerCase(),
              isRanked: false,
              unrankedReason: ingestResult.unrankedReason,
              winnerTeam: determineWinnerTeam(parsedMatch),
              forfeit: parsedMatch.forfeit,
              players: [],
              achievements: [],
              xp: [],
            });
            return;
          }

          const resolvedRegion = ingestResult.region ?? authServer.region;
          snapshotCache.invalidateRatings(resolvedRegion);
          invalidateRatingsSnapshotCache(resolvedRegion);

          if (
            ingestResult.hasUnsyncedSteamCountry &&
            deps.onUnsyncedSteamPlayers
          ) {
            try {
              deps.onUnsyncedSteamPlayers();
            } catch (triggerErr: unknown) {
              logger.error("internal_api_steam_country_trigger_error", {
                serverSlug: authServer.slug,
                matchId: ingestResult.matchId,
                error: serializeError(triggerErr),
              });
            }
          }

          logger.info("internal_api_match_ingested", {
            serverSlug: authServer.slug,
            matchUuid: ingestResult.matchUuid,
            matchId: ingestResult.matchId,
            isRanked: ingestResult.isRanked,
            unrankedReason: ingestResult.unrankedReason,
            ...(ingestResult.outOfOrderReplayed
              ? { outOfOrderReplayed: true }
              : {}),
          });

          const redacted = await redactIngest(
            ingestResult.rankDeltas ?? [],
            ingestResult.achievements ?? [],
            ingestResult.xpDeltas ?? [],
          );

          sendJson(res, 200, {
            status: "ingested",
            matchUuid: ingestResult.matchUuid,
            matchId: ingestResult.matchId,
            region: resolvedRegion,
            regionLabel: getRegionLabel(resolvedRegion),
            map: ingestResult.mapName ?? parsedMatch.map.toLowerCase(),
            isRanked: ingestResult.isRanked,
            unrankedReason: ingestResult.unrankedReason,
            winnerTeam: ingestResult.winnerTeam,
            forfeit: parsedMatch.forfeit,
            players: redacted.players,
            achievements: redacted.achievements,
            xp: redacted.xp ?? ingestResult.xpDeltas ?? [],
          });
          return;
        }
      }

      if (
        pathname === "/api/bot-internal/servers/provision" ||
        pathname === "/api/bot-internal/servers/reroll" ||
        pathname === "/api/bot-internal/competitions/provision" ||
        pathname === "/api/bot-internal/competitions/provision-dm" ||
        pathname === "/api/bot-internal/community-servers/probe"
      ) {
        if (method !== "POST") {
          sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST" });
          return;
        }

        const remoteIp = deps.getRemoteAddressFn
          ? deps.getRemoteAddressFn(req)
          : req.socket.remoteAddress;
        if (!isAllowedBotSourceIp(remoteIp)) {
          logger.warn("bot_internal_api_non_private_source", {
            pathname,
            remoteIp: remoteIp ?? null,
          });
          sendJson(res, 403, {
            error: "Forbidden: private network source required.",
          });
          return;
        }

        if (
          req.headers["x-forwarded-for"] !== undefined ||
          req.headers.forwarded !== undefined ||
          req.headers["cf-connecting-ip"] !== undefined
        ) {
          logger.warn("bot_internal_api_proxied_request", {
            pathname,
            remoteIp: remoteIp ?? null,
          });
          sendJson(res, 403, {
            error: "Forbidden: proxied requests are not allowed.",
          });
          return;
        }

        const botRateKey = `bot:${remoteIp ?? "unknown"}`;
        const botRate = generalLimiter.check(botRateKey, nowFn());
        if (!botRate.allowed) {
          logger.warn("bot_internal_api_rate_limited", {
            pathname,
            remoteIp: remoteIp ?? null,
            retryAfterSeconds: botRate.retryAfterSeconds,
          });
          sendJson(
            res,
            429,
            { error: "Too Many Requests" },
            { "Retry-After": String(botRate.retryAfterSeconds) },
          );
          return;
        }

        const botBlocked = authFailLimiter.isBlocked(botRateKey, nowFn());
        if (botBlocked.blocked) {
          logger.warn("bot_internal_api_auth_rate_limited", {
            pathname,
            remoteIp: remoteIp ?? null,
            retryAfterSeconds: botBlocked.retryAfterSeconds,
          });
          sendJson(
            res,
            429,
            { error: "Too Many Requests" },
            { "Retry-After": String(botBlocked.retryAfterSeconds) },
          );
          return;
        }

        const botAuth = verifyBotInternalToken(
          req.headers.authorization,
          deps.botInternalApiToken,
        );
        if (!botAuth.ok) {
          if (botAuth.status === 401) {
            authFailLimiter.record(botRateKey, nowFn());
          }
          sendJson(res, botAuth.status, { error: botAuth.error });
          return;
        }

        let rawPayload: unknown;
        try {
          rawPayload = await readJsonBody(req);
        } catch (err: unknown) {
          if (err instanceof PayloadTooLargeError) {
            sendPayloadTooLarge(req, res, err.message);
            return;
          }
          if (err instanceof InvalidJsonError) {
            sendJson(res, 400, { error: err.message });
            return;
          }
          throw err;
        }

        const botDeps: BotInternalDeps = {
          db: deps.db,
          rconEncKey: deps.rconEncKey,
          allowPublicRcon: deps.allowPublicRcon,
          logger,
          ...deps.botInternalDeps,
        };

        if (pathname === "/api/bot-internal/servers/provision") {
          const validation = botInternalProvisionSchema.safeParse(rawPayload);
          if (!validation.success) {
            sendJson(res, 400, {
              error: "Invalid server provision payload.",
              issues: validation.error.issues.map((issue) => ({
                path: issue.path.join("."),
                message: issue.message,
              })),
            });
            return;
          }

          const outcome = await provisionPickupServer(validation.data, botDeps);
          logger.info("bot_internal_server_provision", {
            pickupId: validation.data.pickupId,
            region: validation.data.region,
            mapSlug: validation.data.mapSlug,
            status: outcome.status,
            serverSlug:
              outcome.status === 200 ? outcome.body.server?.slug ?? null : null,
            mapSwitched:
              outcome.status === 200 ? outcome.body.mapSwitched : false,
          });
          sendJson(res, outcome.status, outcome.body);
          return;
        }

        if (pathname === "/api/bot-internal/competitions/provision") {
          const validation =
            botInternalCompetitionProvisionSchema.safeParse(rawPayload);
          if (!validation.success) {
            sendJson(res, 400, {
              error: "Invalid competition server provision payload.",
              issues: validation.error.issues.map((issue) => ({
                path: issue.path.join("."),
                message: issue.message,
              })),
            });
            return;
          }

          const outcome = await provisionCupMatchServer(
            validation.data,
            botDeps,
          );
          logger.info("bot_internal_competition_provision", {
            competitionId: validation.data.competitionId,
            cupMatchId: validation.data.cupMatchId,
            poolSlug: validation.data.poolSlug,
            regions: validation.data.regions,
            status: outcome.status,
            serverSlug:
              outcome.status === 200 ? outcome.body.server?.slug ?? null : null,
            mapSwitched:
              outcome.status === 200 ? outcome.body.mapSwitched : false,
            poolSwitched:
              outcome.status === 200
                ? outcome.body.poolSwitched ?? false
                : false,
          });
          sendJson(res, outcome.status, outcome.body);
          return;
        }

        if (pathname === "/api/bot-internal/competitions/provision-dm") {
          const validation =
            botInternalCeremonialDmProvisionSchema.safeParse(rawPayload);
          if (!validation.success) {
            sendJson(res, 400, {
              error: "Invalid ceremonial DM provision payload.",
              issues: validation.error.issues.map((issue) => ({
                path: issue.path.join("."),
                message: issue.message,
              })),
            });
            return;
          }

          const outcome = await provisionCeremonialDmServer(
            validation.data,
            botDeps,
          );
          logger.info("bot_internal_competition_provision_dm", {
            competitionId: validation.data.competitionId,
            mapSlug: validation.data.mapSlug,
            timeLimitMin: validation.data.timeLimitMin,
            regions: validation.data.regions,
            status: outcome.status,
            serverSlug:
              outcome.status === 200 ? outcome.body.server?.slug ?? null : null,
            mapSwitched:
              outcome.status === 200 ? outcome.body.mapSwitched : false,
          });
          sendJson(res, outcome.status, outcome.body);
          return;
        }

        if (pathname === "/api/bot-internal/community-servers/probe") {
          const validation =
            botInternalCommunityProbeSchema.safeParse(rawPayload);
          if (!validation.success) {
            sendJson(res, 400, {
              error: "Invalid community servers probe payload.",
              issues: validation.error.issues.map((issue) => ({
                path: issue.path.join("."),
                message: issue.message,
              })),
            });
            return;
          }

          const outcome = await probeCommunityServers(validation.data, botDeps);
          logger.info("bot_internal_community_servers_probe", {
            gametype: validation.data.gametype,
            status: outcome.status,
            serverCount:
              outcome.status === 200 ? outcome.body.servers.length : 0,
            onlineCount:
              outcome.status === 200
                ? outcome.body.servers.filter((s) => s.isOnline).length
                : 0,
          });
          sendJson(res, outcome.status, outcome.body);
          return;
        }

        const validation = botInternalRerollSchema.safeParse(rawPayload);
        if (!validation.success) {
          sendJson(res, 400, {
            error: "Invalid server reroll payload.",
            issues: validation.error.issues.map((issue) => ({
              path: issue.path.join("."),
              message: issue.message,
            })),
          });
          return;
        }

        const outcome = await rerollPickupServer(validation.data, botDeps);
        logger.info("bot_internal_server_reroll", {
          pickupId: validation.data.pickupId,
          serverId: validation.data.serverId,
          mapSlug: validation.data.mapSlug,
          status: outcome.status,
          mapSwitched: outcome.status === 200 ? outcome.body.mapSwitched : false,
        });
        sendJson(res, outcome.status, outcome.body);
        return;
      }

      sendJson(res, 404, { error: "Not Found" });
    } catch (err: unknown) {
      logger.error("internal_api_request_error", {
        method: req.method,
        url: req.url,
        error: serializeError(err),
      });
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Internal Server Error" });
      } else {
        res.end();
      }
    }
  });

  server.keepAliveTimeout = DEFAULT_INTERNAL_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout =
    deps.headersTimeoutMs ?? DEFAULT_INTERNAL_HEADERS_TIMEOUT_MS;
  server.requestTimeout =
    deps.requestTimeoutMs ?? DEFAULT_INTERNAL_REQUEST_TIMEOUT_MS;

  return server;
}

export async function startInternalApiServer(
  server: Server,
  host: string,
  port: number,
): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const addr = server.address();
  if (addr && typeof addr === "object") {
    return addr.port;
  }
  return port;
}

export async function stopInternalApiServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
    server.closeIdleConnections?.();
  });
}
