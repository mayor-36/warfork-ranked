import type { APIRoute } from "astro";
import {
  ALL_MAPS_SCOPE,
  ENABLED_REGIONS,
  isEnabledRegion,
  isValidSteamId64,
  normalizeMapSlug,
} from "@warfork-ranked/shared";
import { getDb } from "../../../../lib/db.js";
import { getWebEnv } from "../../../../lib/env.js";
import { MAX_API_OFFSET, parseIntParam } from "../../../../lib/format.js";
import { errorResponse, jsonResponse } from "../../../../lib/http.js";
import { getRegisteredMapsForGametype } from "../../../../lib/queries/maps.js";
import {
  getPlayerProfile,
  resolveCanonicalSteamId,
} from "../../../../lib/queries/players.js";

export const GET: APIRoute = async ({ params, url }) => {
  const steamId = params.steamId?.trim() ?? "";
  if (!isValidSteamId64(steamId)) {
    return errorResponse(
      "BAD_REQUEST",
      "Invalid SteamID64 format.",
      400,
    );
  }

  const rawRegion = url.searchParams.get("region")?.trim().toLowerCase() ?? "";
  if (rawRegion.length > 0 && !isEnabledRegion(rawRegion)) {
    return errorResponse(
      "BAD_REQUEST",
      `Unknown region. Valid regions: ${ENABLED_REGIONS.join(", ")}.`,
      400,
    );
  }

  try {
    const db = getDb();
    const rawMap = normalizeMapSlug(url.searchParams.get("map"));
    if (rawMap.length > 0 && rawMap !== ALL_MAPS_SCOPE) {
      const registeredMaps = await getRegisteredMapsForGametype(db, "duel");
      const validSlugs = registeredMaps.map((m) => m.slug);
      if (!validSlugs.includes(rawMap)) {
        return errorResponse(
          "BAD_REQUEST",
          `Unknown map. Valid maps: ${ALL_MAPS_SCOPE}, ${validSlugs.join(", ")}.`,
          400,
        );
      }
    }

    const matchLimit = parseIntParam(url.searchParams.get("limit"), 15, 1, 100);
    const matchOffset = parseIntParam(
      url.searchParams.get("offset"),
      0,
      0,
      MAX_API_OFFSET,
    );

    const canonicalSteamId =
      (await resolveCanonicalSteamId(db, steamId)) ?? steamId;

    const profile = await getPlayerProfile(db, canonicalSteamId, {
      gametype: "duel",
      region: rawRegion || undefined,
      map: rawMap || undefined,
      matchLimit,
      matchOffset,
    });

    if (!profile) {
      return errorResponse(
        "NOT_FOUND",
        `Player with SteamID64 "${steamId}" was not found.`,
        404,
      );
    }

    const siteOrigin = new URL(getWebEnv().publicSiteUrl).origin;
    return jsonResponse({
      ...profile,
      matches: {
        ...profile.matches,
        items: profile.matches.items.map(({ demoR2Key: _omitted, ...m }) => ({
          ...m,
          demoUrl:
            m.demoUrl && m.demoUrl.startsWith("/")
              ? `${siteOrigin}${m.demoUrl}`
              : m.demoUrl,
        })),
      },
    });
  } catch (err) {
    console.error("[api/v1/players/:steamId] Failed to query player:", err);
    return errorResponse("INTERNAL_ERROR", "Failed to fetch player profile.", 500);
  }
};
