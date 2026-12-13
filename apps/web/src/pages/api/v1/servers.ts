import type { APIRoute } from "astro";
import { getDb } from "../../../lib/db.js";
import { errorResponse, jsonResponse } from "../../../lib/http.js";
import { getActiveServersWithSnapshots } from "../../../lib/queries/servers.js";

export const GET: APIRoute = async () => {
  try {
    const servers = await getActiveServersWithSnapshots(getDb());
    return jsonResponse({ servers });
  } catch (err) {
    console.error("[api/v1/servers] Failed to query servers:", err);
    return errorResponse("INTERNAL_ERROR", "Failed to fetch live servers.", 500);
  }
};
