import type { APIRoute } from "astro";
import { competitionSlugSchema } from "@warfork-ranked/shared";
import { getDb } from "../../../../lib/db.js";
import { errorResponse, jsonResponse } from "../../../../lib/http.js";
import { getPublicCompetitionDetail } from "../../../../lib/queries/competitions.js";

export const GET: APIRoute = async ({ params }) => {
  const rawSlug = (params.slug ?? "").trim().toLowerCase();
  const parsedSlug = competitionSlugSchema.safeParse(rawSlug);
  if (!parsedSlug.success) {
    return errorResponse("NOT_FOUND", "Competition not found.", 404);
  }

  try {
    const detail = await getPublicCompetitionDetail(getDb(), parsedSlug.data);
    if (!detail) {
      return errorResponse("NOT_FOUND", "Competition not found.", 404);
    }

    return jsonResponse(detail, 200, {
      cacheControl: "public, max-age=5, stale-while-revalidate=10",
    });
  } catch (err) {
    console.error(
      `[api/v1/competitions/${parsedSlug.data}] Failed to query competition:`,
      err,
    );
    return errorResponse(
      "INTERNAL_ERROR",
      "Failed to fetch competition details.",
      500,
    );
  }
};
