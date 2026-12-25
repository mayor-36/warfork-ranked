import type { APIRoute } from "astro";
import { resolveClipViewer } from "../../../../../lib/clips/actionAuth.js";
import { getDb, getPlayerDb } from "../../../../../lib/db.js";
import { getWebEnv } from "../../../../../lib/env.js";
import { errorResponse, jsonResponse } from "../../../../../lib/http.js";
import {
  hasPlayerSessionCookie,
  resolvePlayerSession,
} from "../../../../../lib/playerSession.js";
import {
  getClipDetail,
  getClipJobStatus,
  isClipVisibleToViewer,
} from "../../../../../lib/queries/clips.js";

export const GET: APIRoute = async ({ params, request }) => {
  const rawId = params.id ?? "";
  if (!/^\d{1,10}$/.test(rawId)) {
    return errorResponse("NOT_FOUND", "Clip not found.", 404);
  }
  try {
    const db = getDb();
    const clip = await getClipDetail(db, Number.parseInt(rawId, 10));
    if (!clip) {
      return errorResponse("NOT_FOUND", "Clip not found.", 404);
    }

    const env = getWebEnv();
    const requestOrigin = request.headers.get("origin");
    const siteOrigin = new URL(env.publicSiteUrl).origin;
    const isCrossOrigin =
      requestOrigin !== null && requestOrigin !== siteOrigin;

    let viewer = null;
    if (!isCrossOrigin && hasPlayerSessionCookie(request, env)) {
      const player = await resolvePlayerSession(getPlayerDb(), request, env);
      viewer = await resolveClipViewer(request, env, player);
    }

    if (!isClipVisibleToViewer(clip, viewer)) {
      return errorResponse("NOT_FOUND", "Clip not found.", 404);
    }

    const activeJobs = await getClipJobStatus(db, clip.id, viewer);
    return jsonResponse(
      {
        clipId: clip.id,
        previewStatus: clip.previewStatus,
        previewUrl: clip.previewUrl,
        takeNumber: clip.takeNumber,
        activeJobs,
      },
      200,
      { cacheControl: "no-store" },
    );
  } catch (err) {
    console.error("[api/v1/clips/status] Failed:", err);
    return errorResponse("INTERNAL_ERROR", "Failed to fetch clip status.", 500);
  }
};
