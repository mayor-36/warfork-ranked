import type { APIRoute } from "astro";
import { and, asc, eq } from "drizzle-orm";
import { matches, matchParticipants } from "@warfork-ranked/db";
import { normalizeMapSlug } from "@warfork-ranked/shared";
import { getDb } from "../../../lib/db.js";
import {
  resolvePublicDemoMetadata,
  type DemoPrivacyParticipant,
} from "../../../lib/demoPrivacy.js";
import { buildR2PublicUrl, getWebEnv } from "../../../lib/env.js";
import { notBotMatchCondition } from "../../../lib/queries/matches.js";
import { loadPublicModerationContext } from "../../../lib/queries/moderation.js";

function sanitizeDispositionFilename(filename: string): string {
  const cleaned = filename
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/["\\;\r\n/]/g, "_")
    .trim();
  return cleaned.length > 0 ? cleaned : "demo.wfdz22";
}

export const UPSTREAM_HEADERS_TIMEOUT_MS = 15_000;

export const GET: APIRoute = async ({ params, request }) => {
  const isHead = request.method.toUpperCase() === "HEAD";
  const rawId = params.id ?? "";
  if (!/^\d+$/.test(rawId)) {
    return new Response(isHead ? null : "Not Found", { status: 404 });
  }
  const matchId = Number.parseInt(rawId, 10);
  if (!Number.isSafeInteger(matchId) || matchId <= 0) {
    return new Response(isHead ? null : "Not Found", { status: 404 });
  }

  const db = getDb();
  const rows = await db
    .select({
      id: matches.id,
      matchUuid: matches.matchUuid,
      gametype: matches.gametype,
      mapName: matches.mapName,
      startedAt: matches.startedAt,
      demoFilename: matches.demoFilename,
      demoR2Key: matches.demoR2Key,
    })
    .from(matches)
    .where(
      and(
        eq(matches.id, matchId),
        eq(matches.isHidden, false),
        notBotMatchCondition(),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (!row || !row.demoR2Key) {
    return new Response(isHead ? null : "Not Found", { status: 404 });
  }

  const env = getWebEnv();
  const upstreamUrl = buildR2PublicUrl(row.demoR2Key, env);
  if (!upstreamUrl) {
    return new Response(isHead ? null : "Not Found", { status: 404 });
  }

  const participantRows = await db
    .select({
      steamId: matchParticipants.steamId,
      nameRaw: matchParticipants.nameRaw,
      nameClean: matchParticipants.nameClean,
    })
    .from(matchParticipants)
    .where(eq(matchParticipants.matchId, row.id))
    .orderBy(asc(matchParticipants.teamIndex), asc(matchParticipants.id));

  const modCtx = await loadPublicModerationContext(
    db,
    participantRows.map((p) => p.steamId),
  );

  const privacyParticipants: DemoPrivacyParticipant[] = participantRows.map(
    (p) => {
      const resolved = modCtx.resolveName(p.steamId, p.nameRaw, p.nameClean);
      return {
        nameClean: resolved.nameClean,
        isObscured: resolved.isObscured,
        isSlurRedacted: resolved.isSlurRedacted,
        profileHidden: modCtx.isProfileHidden(p.steamId),
      };
    },
  );

  const demoMeta = resolvePublicDemoMetadata({
    matchId: row.id,
    matchUuid: row.matchUuid,
    startedAt: row.startedAt,
    gametype: row.gametype,
    mapName: normalizeMapSlug(row.mapName),
    rawDemoFilename: row.demoFilename,
    rawDemoR2Key: row.demoR2Key,
    participants: privacyParticipants,
    isTextSlur: (t) => modCtx.isTextSlur(t),
    env,
  });

  if (demoMeta.isDownloadSuppressed || !demoMeta.hasDemoDownload) {
    return new Response(isHead ? null : "Not Found", { status: 404 });
  }

  // Unmoderated matches redirect directly to R2 so Node SSR never proxies normal demo traffic.
  if (!demoMeta.isSanitized && demoMeta.demoUrl) {
    return new Response(null, {
      status: 302,
      headers: {
        Location: demoMeta.demoUrl,
        "Cache-Control": "public, max-age=300",
      },
    });
  }

  const downloadFilename = sanitizeDispositionFilename(
    demoMeta.demoFilename ?? `match_${row.id}.wfdz22`,
  );

  const upstreamController = new AbortController();
  const onClientAbort = (): void => {
    upstreamController.abort(new Error("Client disconnected"));
  };
  if (request.signal.aborted) {
    return new Response(null, { status: 499 });
  }
  request.signal.addEventListener("abort", onClientAbort, { once: true });

  const headerTimer = setTimeout(() => {
    upstreamController.abort(new Error("Upstream headers timeout"));
  }, UPSTREAM_HEADERS_TIMEOUT_MS);

  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl, {
      method: isHead ? "HEAD" : "GET",
      signal: upstreamController.signal,
    });
  } catch {
    clearTimeout(headerTimer);
    request.signal.removeEventListener("abort", onClientAbort);
    return new Response(
      isHead ? null : "Upstream demo storage unavailable.",
      { status: 502 },
    );
  }
  // Clear timeout once headers arrive so slow demo body streams are never truncated.
  clearTimeout(headerTimer);

  if (!upstream.ok || (!isHead && !upstream.body)) {
    request.signal.removeEventListener("abort", onClientAbort);
    await upstream.body?.cancel().catch(() => {});
    return new Response(
      isHead
        ? null
        : upstream.status === 404
          ? "Not Found"
          : "Upstream demo fetch failed.",
      { status: upstream.status === 404 ? 404 : 502 },
    );
  }

  const headers = new Headers({
    "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename="${downloadFilename}"`,
    "Cache-Control": "public, max-age=300",
    "X-Content-Type-Options": "nosniff",
  });
  const contentLength = upstream.headers.get("content-length");
  if (contentLength && /^\d+$/.test(contentLength)) {
    headers.set("Content-Length", contentLength);
  }

  if (isHead) {
    request.signal.removeEventListener("abort", onClientAbort);
    await upstream.body?.cancel().catch(() => {});
    return new Response(null, {
      status: 200,
      headers,
    });
  }

  return new Response(upstream.body, {
    status: 200,
    headers,
  });
};

export const HEAD: APIRoute = GET;
