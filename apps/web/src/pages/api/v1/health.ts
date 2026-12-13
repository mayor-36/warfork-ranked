import type { APIRoute } from "astro";
import { checkDatabaseHealth } from "../../../lib/db.js";
import { jsonResponse } from "../../../lib/http.js";

export const GET: APIRoute = async () => {
  const timestamp = new Date().toISOString();
  const isHealthy = await checkDatabaseHealth();

  if (!isHealthy) {
    return jsonResponse(
      {
        status: "error",
        database: "disconnected",
        timestamp,
        error: {
          code: "DATABASE_UNAVAILABLE",
          message: "Unable to execute health check query against PostgreSQL.",
        },
      },
      503,
    );
  }

  return jsonResponse(
    {
      status: "ok",
      database: "connected",
      timestamp,
    },
    200,
    { cacheControl: "no-store" },
  );
};
