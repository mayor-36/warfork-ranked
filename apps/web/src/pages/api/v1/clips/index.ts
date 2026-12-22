import type { APIRoute } from "astro";
import { getDb } from "../../../../lib/db.js";
import {
  MAX_PAGE,
  parseIntParam,
  sanitizeSearchQuery,
} from "../../../../lib/format.js";
import { errorResponse, jsonResponse } from "../../../../lib/http.js";
import { listPublicClips } from "../../../../lib/queries/clips.js";

export const GET: APIRoute = async ({ url }) => {
  try {
    const params = url.searchParams;
    const limit = parseIntParam(params.get("limit"), 24, 1, 50);
    const page = parseIntParam(params.get("page"), 1, 1, MAX_PAGE);
    const result = await listPublicClips(getDb(), {
      page,
      pageSize: limit,
      map: sanitizeSearchQuery(params.get("map")) || undefined,
      player: sanitizeSearchQuery(params.get("player")) || undefined,
      weapon: sanitizeSearchQuery(params.get("weapon")) || undefined,
      region: sanitizeSearchQuery(params.get("region")) || undefined,
    });

    return jsonResponse({
      total: result.total,
      page,
      limit,
      items: result.items.map((c) => ({
        id: c.id,
        matchId: c.matchId,
        povSteamId: c.povSteamId,
        povName: c.povNameClean,
        mapName: c.mapName,
        region: c.region,
        primaryWeapon: c.primaryWeapon,
        killCount: c.killCount,
        durationSec: c.durationSec,
        previewStatus: c.previewStatus,
        previewUrl: c.previewUrl,
        thumbnailUrl: c.thumbnailUrl,
        createdAt: c.createdAt,
      })),
    });
  } catch (err) {
    console.error("[api/v1/clips] Failed to query clips:", err);
    return errorResponse("INTERNAL_ERROR", "Failed to fetch clips.", 500);
  }
};
