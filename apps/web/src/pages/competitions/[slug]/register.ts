import type { APIRoute } from "astro";
import { and, count, eq, inArray, ne, sql } from "drizzle-orm";
import {
  competitions,
  cupRegistrations,
  cupSettings,
  playerAccountLinks,
} from "@warfork-ranked/db";
import { formString } from "../../../lib/admin/pageHelpers.js";
import {
  competitionActionErrorResponse,
  competitionActionSuccessResponse,
  requireCompetitionPlayerAction,
} from "../../../lib/competitions/actionAuth.js";
import { withPlayerScope } from "../../../lib/db.js";
import { getActivePlayerBan } from "../../../lib/playerProfileHelpers.js";

type RegisterOutcome =
  | { ok: true; code: "registered" | "waitlisted" | "withdrawn" | "already_registered"; status: string }
  | {
      ok: false;
      httpStatus: number;
      code:
        | "not_found"
        | "banned"
        | "account_merged"
        | "closed"
        | "bracket_locked"
        | "disqualified"
        | "not_registered"
        | "invalid_action";
    };

export const POST: APIRoute = async (context) => {
  const auth = await requireCompetitionPlayerAction(context);
  if (!auth.ok) {
    return auth.response;
  }

  const { slug, player, playerDb, formData } = auth.ctx;
  const rawAction = formString(formData, "action").toLowerCase();
  const action = rawAction === "" ? "register" : rawAction;
  const returnTo = formString(formData, "returnTo") || null;

  if (action !== "register" && action !== "withdraw") {
    return competitionActionErrorResponse(
      context.request,
      slug,
      400,
      "invalid_action",
      undefined,
      returnTo,
    );
  }

  let outcome: RegisterOutcome;
  try {
    outcome = await withPlayerScope(
      playerDb,
      player.steamId,
      async (tx): Promise<RegisterOutcome> => {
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

        const settingsRows = await tx
          .select({
            maxPlayers: cupSettings.maxPlayers,
            bracketGeneratedAt: cupSettings.bracketGeneratedAt,
          })
          .from(cupSettings)
          .where(eq(cupSettings.competitionId, comp.id))
          .limit(1);
        const settings = settingsRows[0];
        if (!settings) {
          return { ok: false, httpStatus: 404, code: "not_found" };
        }

        const existingRows = await tx
          .select({
            id: cupRegistrations.id,
            status: cupRegistrations.status,
            wasWaitlisted: cupRegistrations.wasWaitlisted,
          })
          .from(cupRegistrations)
          .where(
            and(
              eq(cupRegistrations.competitionId, comp.id),
              eq(cupRegistrations.steamId, player.steamId),
            ),
          )
          .limit(1);
        const existing = existingRows[0] ?? null;
        const now = new Date();

        if (action === "withdraw") {
          if (settings.bracketGeneratedAt !== null) {
            return { ok: false, httpStatus: 409, code: "bracket_locked" };
          }
          if (
            comp.status !== "registration" &&
            comp.status !== "check_in" &&
            comp.status !== "check_in_closed"
          ) {
            return { ok: false, httpStatus: 409, code: "closed" };
          }
          if (!existing) {
            return { ok: false, httpStatus: 404, code: "not_registered" };
          }
          if (existing.status === "disqualified") {
            return { ok: false, httpStatus: 403, code: "disqualified" };
          }
          if (
            existing.status !== "registered" &&
            existing.status !== "waitlisted" &&
            existing.status !== "checked_in"
          ) {
            return { ok: false, httpStatus: 409, code: "not_registered" };
          }

          await tx
            .update(cupRegistrations)
            .set({
              status: "withdrawn",
              seed: null,
              checkedInAt: null,
              updatedAt: now,
            })
            .where(eq(cupRegistrations.id, existing.id));

          return { ok: true, code: "withdrawn", status: "withdrawn" };
        }

        // action === "register"
        const activeBan = await getActivePlayerBan(tx, player.steamId);
        if (activeBan) {
          return { ok: false, httpStatus: 403, code: "banned" };
        }

        const mergedLinks = await tx
          .select({ primarySteamId: playerAccountLinks.primarySteamId })
          .from(playerAccountLinks)
          .where(eq(playerAccountLinks.altSteamId, player.steamId))
          .limit(1);
        if (mergedLinks.length > 0) {
          return { ok: false, httpStatus: 403, code: "account_merged" };
        }

        if (settings.bracketGeneratedAt !== null) {
          return { ok: false, httpStatus: 409, code: "bracket_locked" };
        }
        if (comp.status !== "registration" && comp.status !== "check_in") {
          return { ok: false, httpStatus: 409, code: "closed" };
        }

        if (existing) {
          if (existing.status === "disqualified") {
            return { ok: false, httpStatus: 403, code: "disqualified" };
          }
          if (
            existing.status === "registered" ||
            existing.status === "waitlisted" ||
            existing.status === "checked_in"
          ) {
            return {
              ok: true,
              code: "already_registered",
              status: existing.status,
            };
          }
        }

        const mainCountRows = await tx
          .select({ total: count() })
          .from(cupRegistrations)
          .where(
            and(
              eq(cupRegistrations.competitionId, comp.id),
              eq(cupRegistrations.wasWaitlisted, false),
              inArray(cupRegistrations.status, ["registered", "checked_in"]),
            ),
          );
        const mainCount = Number(mainCountRows[0]?.total ?? 0);
        const isWaitlisted = mainCount >= settings.maxPlayers;
        const targetStatus = isWaitlisted ? "waitlisted" : "registered";

        if (existing) {
          await tx
            .update(cupRegistrations)
            .set({
              status: targetStatus,
              wasWaitlisted: isWaitlisted,
              seed: null,
              seedOrdinalSnapshot: null,
              seedRatingSnapshot: null,
              seedRegionSnapshot: null,
              registeredAt: now,
              checkedInAt: null,
              updatedAt: now,
            })
            .where(eq(cupRegistrations.id, existing.id));
        } else {
          await tx.insert(cupRegistrations).values({
            competitionId: comp.id,
            steamId: player.steamId,
            status: targetStatus,
            wasWaitlisted: isWaitlisted,
            registeredAt: now,
            updatedAt: now,
          });
        }

        return {
          ok: true,
          code: isWaitlisted ? "waitlisted" : "registered",
          status: targetStatus,
        };
      },
    );
  } catch (err) {
    console.error(`[competitions/${slug}/register] Failed:`, err);
    return competitionActionErrorResponse(
      context.request,
      slug,
      500,
      "server_error",
      undefined,
      returnTo,
    );
  }

  if (!outcome.ok) {
    return competitionActionErrorResponse(
      context.request,
      slug,
      outcome.httpStatus,
      outcome.code,
      undefined,
      returnTo,
    );
  }

  return competitionActionSuccessResponse(
    context.request,
    slug,
    outcome.code,
    { status: outcome.status },
    returnTo,
  );
};
