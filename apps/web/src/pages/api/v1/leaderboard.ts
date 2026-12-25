import type { APIRoute } from "astro";
import {
  ALL_MAPS_SCOPE,
  DEFAULT_REGION,
  ENABLED_REGIONS,
  isEnabledRegion,
  normalizeMapSlug,
} from "@warfork-ranked/shared";
import { getDb } from "../../../lib/db.js";
import {
  ALLOWED_GAMETYPES,
  isAllowedGametype,
  MAX_API_OFFSET,
  MIN_SEARCH_QUERY_LENGTH,
  parseIntParam,
  sanitizeSearchQuery,
} from "../../../lib/format.js";
import { errorResponse, jsonResponse } from "../../../lib/http.js";
import { getLeaderboard } from "../../../lib/queries/leaderboard.js";
import { getRegisteredMapsForGametype } from "../../../lib/queries/maps.js";

export const GET: APIRoute = async ({ url }) => {
  try {
    const db = getDb();
    const params = url.searchParams;
    const gametype = params.get("gametype")?.trim().toLowerCase() || "duel";
    if (!isAllowedGametype(gametype)) {
      return errorResponse(
        "BAD_REQUEST",
        `Unknown gametype. Valid gametypes: ${ALLOWED_GAMETYPES.join(", ")}.`,
        400,
      );
    }
    const rawRegion = params.get("region")?.trim().toLowerCase() ?? "";
    if (rawRegion.length > 0 && !isEnabledRegion(rawRegion)) {
      return errorResponse(
        "BAD_REQUEST",
        `Unknown region. Valid regions: ${ENABLED_REGIONS.join(", ")}.`,
        400,
      );
    }
    const region = rawRegion.length > 0 ? rawRegion : DEFAULT_REGION;

    const rawMap = normalizeMapSlug(params.get("map"));
    if (rawMap.length > 0 && rawMap !== ALL_MAPS_SCOPE) {
      const registeredMaps = await getRegisteredMapsForGametype(db, gametype);
      const validSlugs = registeredMaps.map((m) => m.slug);
      if (!validSlugs.includes(rawMap)) {
        return errorResponse(
          "BAD_REQUEST",
          `Unknown map. Valid maps: ${ALL_MAPS_SCOPE}, ${validSlugs.join(", ")}.`,
          400,
        );
      }
    }
    const map = rawMap.length > 0 ? rawMap : ALL_MAPS_SCOPE;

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

    const result = await getLeaderboard(db, {
      gametype,
      region,
      map,
      q,
      limit,
      offset,
    });

    return jsonResponse(result);
  } catch (err) {
    console.error("[api/v1/leaderboard] Failed to query leaderboard:", err);
    return errorResponse("INTERNAL_ERROR", "Failed to fetch leaderboard.", 500);
  }
};
