import type { APIRoute } from "astro";
import { and, eq, ne, sql } from "drizzle-orm";
import {
  competitions,
  cupRegistrations,
  cupSettings,
} from "@warfork-ranked/db";
import {
  competitionActionErrorResponse,
  competitionActionSuccessResponse,
  requireCompetitionPlayerAction,
} from "../../../lib/competitions/actionAuth.js";
import { withPlayerScope } from "../../../lib/db.js";
import { getActivePlayerBan } from "../../../lib/playerProfileHelpers.js";

type CheckInOutcome =
  | { ok: true; code: "checked_in" | "already_checked_in"; status: string }
  | {
      ok: false;
      httpStatus: number;
      code:
        | "not_found"
        | "banned"
        | "check_in_closed"
        | "bracket_locked"
        | "not_registered"
        | "disqualified";
    };

export const POST: APIRoute = async (context) => {
  const auth = await requireCompetitionPlayerAction(context);
  if (!auth.ok) {
    return auth.response;
  }

  const { slug, player, playerDb } = auth.ctx;

  let outcome: CheckInOutcome;
  try {
    outcome = await withPlayerScope(
      playerDb,
      player.steamId,
      async (tx): Promise<CheckInOutcome> => {
        const compRows = await tx
          .select({
            id: competitions.id,
            type: competitions.type,
            status: competitions.status,
          })
          .from(competitions)
          .where(and(eq(competitions.slug, slug), ne(competitions.status, "draft")))
          .limit(1);

        const comp = compRows[0];
        if (!comp || comp.type !== "cup") {
          return { ok: false, httpStatus: 404, code: "not_found" };
        }

        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${`cup_reg:${comp.id}`}))`,
        );

        const activeBan = await getActivePlayerBan(tx, player.steamId);
        if (activeBan) {
          return { ok: false, httpStatus: 403, code: "banned" };
        }

        const settingsRows = await tx
          .select({ bracketGeneratedAt: cupSettings.bracketGeneratedAt })
          .from(cupSettings)
          .where(eq(cupSettings.competitionId, comp.id))
          .limit(1);
        const settings = settingsRows[0];
        if (!settings) {
          return { ok: false, httpStatus: 404, code: "not_found" };
        }

        if (settings.bracketGeneratedAt !== null) {
          return { ok: false, httpStatus: 409, code: "bracket_locked" };
        }
        if (comp.status !== "check_in") {
          return { ok: false, httpStatus: 409, code: "check_in_closed" };
        }

        const existingRows = await tx
          .select({
            id: cupRegistrations.id,
            status: cupRegistrations.status,
          })
          .from(cupRegistrations)
          .where(
            and(
              eq(cupRegistrations.competitionId, comp.id),
              eq(cupRegistrations.steamId, player.steamId),
            ),
          )
          .limit(1);
        const existing = existingRows[0];
        if (!existing) {
          return { ok: false, httpStatus: 409, code: "not_registered" };
        }
        if (existing.status === "disqualified") {
          return { ok: false, httpStatus: 403, code: "disqualified" };
        }
        if (existing.status === "checked_in") {
          return { ok: true, code: "already_checked_in", status: "checked_in" };
        }
        if (
          existing.status !== "registered" &&
          existing.status !== "waitlisted"
        ) {
          return { ok: false, httpStatus: 409, code: "not_registered" };
        }

        const now = new Date();
        await tx
          .update(cupRegistrations)
          .set({
            status: "checked_in",
            checkedInAt: now,
            updatedAt: now,
          })
          .where(eq(cupRegistrations.id, existing.id));

        return { ok: true, code: "checked_in", status: "checked_in" };
      },
    );
  } catch (err) {
    console.error(`[competitions/${slug}/checkin] Failed:`, err);
    return competitionActionErrorResponse(
      context.request,
      slug,
      500,
      "server_error",
    );
  }

  if (!outcome.ok) {
    return competitionActionErrorResponse(
      context.request,
      slug,
      outcome.httpStatus,
      outcome.code,
    );
  }

  return competitionActionSuccessResponse(context.request, slug, outcome.code, {
    status: outcome.status,
  });
};
