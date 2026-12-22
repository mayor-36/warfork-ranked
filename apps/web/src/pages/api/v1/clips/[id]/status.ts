import type { APIRoute } from "astro";
import { getDb } from "../../../../../lib/db.js";
import { errorResponse, jsonResponse } from "../../../../../lib/http.js";
import {
  getClipDetail,
  getClipJobStatus,
  isClipPubliclyVisible,
} from "../../../../../lib/queries/clips.js";

export const GET: APIRoute = async ({ params }) => {
  const rawId = params.id ?? "";
  if (!/^\d{1,10}$/.test(rawId)) {
    return errorResponse("NOT_FOUND", "Clip not found.", 404);
  }
  try {
    const db = getDb();
    const clip = await getClipDetail(db, Number.parseInt(rawId, 10));
    if (!clip || !isClipPubliclyVisible(clip)) {
      return errorResponse("NOT_FOUND", "Clip not found.", 404);
    }
    const activeJobs = await getClipJobStatus(db, clip.id);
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
