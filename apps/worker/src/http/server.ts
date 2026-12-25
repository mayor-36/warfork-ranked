import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  botInternalProvisionSchema,
  botInternalRerollSchema,
  getRegionLabel,
  internalModerationEventsBatchSchema,
  matchLogSchema,
  type InternalModerationEvent,
} from "@warfork-ranked/shared";
import type { Database } from "@warfork-ranked/db";
import type { UnlockedMatchAchievement } from "../ingest/achievements.js";
import {
  getClipPermissionsSnapshot,
  type ClipPermissionsSnapshot,
} from "../clips/permissions.js";
import {
  getModerationSnapshot,
  recordModerationEvents,
  redactMatchIngestNames,
  type ModerationSnapshot,
} from "../ingest/moderation.js";
import {
  determineWinnerTeam,
  ingestMatch,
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
  provisionPickupServer,
  rerollPickupServer,
  verifyBotInternalToken,
  type BotInternalDeps,
} from "./botInternal.js";

export const MAX_INTERNAL_BODY_BYTES = 256 * 1024;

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
  getModerationSnapshotFn?: () => Promise<ModerationSnapshot>;
  getClipPermissionsSnapshotFn?: () => Promise<ClipPermissionsSnapshot>;
  recordModerationEventsFn?: (
    serverId: number,
    events: readonly InternalModerationEvent[],
  ) => Promise<number>;
  redactMatchIngestNamesFn?: (
    players: readonly PlayerMatchRatingDelta[],
    achievements: readonly UnlockedMatchAchievement[],
  ) => Promise<{
    players: PlayerMatchRatingDelta[];
    achievements: UnlockedMatchAchievement[];
  }>;
  botInternalApiToken?: string;
  rconEncKey?: string;
  allowPublicRcon?: boolean;
  getRemoteAddressFn?: (req: IncomingMessage) => string | undefined;
  botInternalDeps?: Partial<BotInternalDeps>;
  now?: () => number;
  maxMatchAgeMs?: number;
  logger?: Logger;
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

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const contentLengthHeader = req.headers["content-length"];
  if (typeof contentLengthHeader === "string") {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > MAX_INTERNAL_BODY_BYTES) {
      req.resume();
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

  const saveModEvents =
    deps.recordModerationEventsFn ??
    ((serverId: number, events: readonly InternalModerationEvent[]) => {
      if (!deps.db) {
        throw new Error("Database connection is required for moderation events.");
      }
      return recordModerationEvents(deps.db, serverId, events);
    });

  const redactIngest =
    deps.redactMatchIngestNamesFn ??
    (async (
      players: readonly PlayerMatchRatingDelta[],
      achievements: readonly UnlockedMatchAchievement[],
    ) => {
      if (!deps.db) {
        return {
          players: [...players],
          achievements: [...achievements],
        };
      }
      return redactMatchIngestNames(deps.db, players, achievements);
    });

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const pathname = url.pathname;
      const method = (req.method ?? "GET").toUpperCase();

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

        const token = extractBearerToken(req.headers.authorization);
        const auth = await authenticateServerToken(token, lookupServer);
        if (!auth.ok) {
          sendJson(res, auth.status, { error: auth.error });
          return;
        }

        const gametype = url.searchParams.get("gametype")?.trim() || undefined;
        const seasonId = url.searchParams.get("season")?.trim() || undefined;

        const snapshot = await getSnapshot({
          region: auth.server.region,
          gametype,
          seasonId,
        });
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

      if (pathname === "/api/internal/moderation") {
        if (method !== "GET") {
          sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET" });
          return;
        }

        const token = extractBearerToken(req.headers.authorization);
        const auth = await authenticateServerToken(token, lookupServer);
        if (!auth.ok) {
          sendJson(res, auth.status, { error: auth.error });
          return;
        }

        const snapshot = await getModSnapshot();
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

      if (pathname === "/api/internal/clips/permissions") {
        if (method !== "GET") {
          sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET" });
          return;
        }

        const token = extractBearerToken(req.headers.authorization);
        const auth = await authenticateServerToken(token, lookupServer);
        if (!auth.ok) {
          sendJson(res, auth.status, { error: auth.error });
          return;
        }

        const snapshot = await getClipPermsSnapshot();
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

      if (pathname === "/api/internal/moderation/events") {
        if (method !== "POST") {
          sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST" });
          return;
        }

        const token = extractBearerToken(req.headers.authorization);
        const auth = await authenticateServerToken(token, lookupServer);
        if (!auth.ok) {
          sendJson(res, auth.status, { error: auth.error });
          return;
        }

        let rawPayload: unknown;
        try {
          rawPayload = await readJsonBody(req);
        } catch (err: unknown) {
          if (err instanceof PayloadTooLargeError) {
            sendJson(res, 413, { error: err.message });
            return;
          }
          if (err instanceof InvalidJsonError) {
            sendJson(res, 400, { error: err.message });
            return;
          }
          throw err;
        }

        const validation = internalModerationEventsBatchSchema.safeParse(rawPayload);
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
          auth.server.id,
          validation.data.events,
        );
        logger.info("internal_api_moderation_events_recorded", {
          serverSlug: auth.server.slug,
          serverId: auth.server.id,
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

        const token = extractBearerToken(req.headers.authorization);
        const auth = await authenticateServerToken(token, lookupServer);
        if (!auth.ok) {
          sendJson(res, auth.status, { error: auth.error });
          return;
        }

        let rawPayload: unknown;
        try {
          rawPayload = await readJsonBody(req);
        } catch (err: unknown) {
          if (err instanceof PayloadTooLargeError) {
            sendJson(res, 413, { error: err.message });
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
        if (parsedMatch.serverSlug !== auth.server.slug) {
          logger.warn("internal_api_server_slug_mismatch", {
            authenticatedSlug: auth.server.slug,
            payloadServerSlug: parsedMatch.serverSlug,
            matchUuid: parsedMatch.matchUuid,
          });
          sendJson(res, 403, {
            error: `Match serverSlug "${parsedMatch.serverSlug}" is not authorized for token belonging to "${auth.server.slug}".`,
          });
          return;
        }

        const nowMs = (deps.now ?? Date.now)();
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
          expectedServerSlug: auth.server.slug,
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

        if (ingestResult.status === "skipped_bot") {
          const resolvedRegion = ingestResult.region ?? auth.server.region;
          logger.info("internal_api_match_skipped_bot", {
            serverSlug: auth.server.slug,
            matchUuid: ingestResult.matchUuid,
          });
          sendJson(res, 200, {
            status: "ingested",
            skipped: true,
            matchUuid: ingestResult.matchUuid,
            matchId: null,
            region: resolvedRegion,
            regionLabel: getRegionLabel(resolvedRegion),
            map: ingestResult.mapName ?? parsedMatch.map.toLowerCase(),
            isRanked: false,
            unrankedReason: "bot_present",
            winnerTeam: determineWinnerTeam(parsedMatch),
            forfeit: parsedMatch.forfeit,
            players: [],
            achievements: [],
          });
          return;
        }

        const resolvedRegion = ingestResult.region ?? auth.server.region;
        logger.info("internal_api_match_ingested", {
          serverSlug: auth.server.slug,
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
        });
        return;
      }

      if (
        pathname === "/api/bot-internal/servers/provision" ||
        pathname === "/api/bot-internal/servers/reroll"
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

        const botAuth = verifyBotInternalToken(
          req.headers.authorization,
          deps.botInternalApiToken,
        );
        if (!botAuth.ok) {
          sendJson(res, botAuth.status, { error: botAuth.error });
          return;
        }

        let rawPayload: unknown;
        try {
          rawPayload = await readJsonBody(req);
        } catch (err: unknown) {
          if (err instanceof PayloadTooLargeError) {
            sendJson(res, 413, { error: err.message });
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
  });
}
