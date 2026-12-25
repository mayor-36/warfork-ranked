import type { APIRoute } from "astro";
import { ENABLED_REGIONS, isEnabledRegion } from "@warfork-ranked/shared";
import { getDb } from "../../../lib/db.js";
import { getWebEnv } from "../../../lib/env.js";
import {
  ALLOWED_GAMETYPES,
  isAllowedGametype,
  MAX_API_OFFSET,
  MIN_SEARCH_QUERY_LENGTH,
  parseBooleanParam,
  parseIntParam,
  sanitizeSearchQuery,
} from "../../../lib/format.js";
import { errorResponse, jsonResponse } from "../../../lib/http.js";
import { getMatches } from "../../../lib/queries/matches.js";

export const GET: APIRoute = async ({ url }) => {
  try {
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
    const map = sanitizeSearchQuery(params.get("map"));
    const player = sanitizeSearchQuery(params.get("player"));
    if (player.length > 0 && player.length < MIN_SEARCH_QUERY_LENGTH) {
      return errorResponse(
        "BAD_REQUEST",
        `Player search query must be at least ${MIN_SEARCH_QUERY_LENGTH} characters.`,
        400,
      );
    }
    const rankedOnly = parseBooleanParam(params.get("rankedOnly"), false);
    const limit = parseIntParam(params.get("limit"), 25, 1, 100);
    const offset = parseIntParam(params.get("offset"), 0, 0, MAX_API_OFFSET);

    const env = getWebEnv();
    const result = await getMatches(getDb(), {
      gametype,
      region: rawRegion || undefined,
      map,
      player,
      rankedOnly,
      limit,
      offset,
    });

    const siteOrigin = new URL(env.publicSiteUrl).origin;
    return jsonResponse({
      ...result,
      items: result.items.map(({ demoR2Key: _omitted, ...item }) => ({
        ...item,
        demoUrl:
          item.demoUrl && item.demoUrl.startsWith("/")
            ? `${siteOrigin}${item.demoUrl}`
            : item.demoUrl,
      })),
    });
  } catch (err) {
    console.error("[api/v1/matches] Failed to query matches:", err);
    return errorResponse("INTERNAL_ERROR", "Failed to fetch matches.", 500);
  }
};
