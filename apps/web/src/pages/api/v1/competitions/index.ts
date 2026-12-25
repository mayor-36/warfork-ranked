import type { APIRoute } from "astro";
import { getDb } from "../../../../lib/db.js";
import {
  MAX_PAGE,
  parseIntParam,
  sanitizeSearchQuery,
} from "../../../../lib/format.js";
import { errorResponse, jsonResponse } from "../../../../lib/http.js";
import { listPublicCompetitions } from "../../../../lib/queries/competitions.js";

export const GET: APIRoute = async ({ url }) => {
  try {
    const params = url.searchParams;
    const limit = parseIntParam(params.get("limit"), 20, 1, 50);
    const page = parseIntParam(params.get("page"), 1, 1, MAX_PAGE);
    const type = sanitizeSearchQuery(params.get("type"), 32) || undefined;
    const status = sanitizeSearchQuery(params.get("status"), 32) || undefined;
    const superRegion =
      sanitizeSearchQuery(
        params.get("superRegion") ??
          params.get("super_region") ??
          params.get("region"),
        32,
      ) || undefined;

    const result = await listPublicCompetitions(getDb(), {
      type,
      status,
      superRegion,
      page,
      limit,
    });

    return jsonResponse(result);
  } catch (err) {
    console.error("[api/v1/competitions] Failed to query competitions:", err);
    return errorResponse(
      "INTERNAL_ERROR",
      "Failed to fetch competitions.",
      500,
    );
  }
};
