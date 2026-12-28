import type { APIRoute } from "astro";
import { getDb } from "../../../../lib/db.js";
import {
  MAX_API_OFFSET,
  MIN_SEARCH_QUERY_LENGTH,
  parseIntParam,
  sanitizeSearchQuery,
} from "../../../../lib/format.js";
import { errorResponse, jsonResponse } from "../../../../lib/http.js";
import { getXpLeaderboard } from "../../../../lib/queries/xp.js";

export const GET: APIRoute = async ({ url }) => {
  try {
    const db = getDb();
    const params = url.searchParams;

    const q = sanitizeSearchQuery(params.get("q"));
    if (q.length > 0 && q.length < MIN_SEARCH_QUERY_LENGTH) {
      return errorResponse(
        "BAD_REQUEST",
        `Search query must be at least ${MIN_SEARCH_QUERY_LENGTH} characters.`,
        400,
      );
    }

    const limit = parseIntParam(params.get("limit"), 50, 1, 200);
    const offset = parseIntParam(params.get("offset"), 0, 0, MAX_API_OFFSET);

    const result = await getXpLeaderboard(db, {
      q,
      limit,
      offset,
    });

    return jsonResponse(result);
  } catch (err) {
    console.error("[api/v1/leaderboard/xp] Failed to query XP leaderboard:", err);
    return errorResponse(
      "INTERNAL_ERROR",
      "Failed to fetch XP leaderboard.",
      500,
    );
  }
};
