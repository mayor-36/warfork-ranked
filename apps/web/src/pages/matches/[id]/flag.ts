import type { APIRoute } from "astro";
import { and, eq, gt, sql } from "drizzle-orm";
import {
  matches,
  matchParticipants,
  matchReviewFlags,
} from "@warfork-ranked/db";
import {
  MATCH_REVIEW_DAILY_CAP,
  matchReviewFlagCreateSchema,
} from "@warfork-ranked/shared";
import { formString } from "../../../lib/admin/pageHelpers.js";
import { getPlayerDb, withPlayerScope } from "../../../lib/db.js";
import { getWebEnv } from "../../../lib/env.js";
import { getActivePlayerBan } from "../../../lib/playerProfileHelpers.js";
import {
  appendClearPlayerCookies,
  hasPlayerSessionCookie,
  resolvePlayerSession,
  verifyPlayerCsrfToken,
} from "../../../lib/playerSession.js";

function wantsJson(request: Request): boolean {
  const accept = request.headers.get("accept") ?? "";
  return accept.includes("application/json");
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function respondError(
  request: Request,
  matchId: number,
  status: number,
  message: string,
  extra?: Record<string, unknown>,
  extraHeaders?: Headers,
): Response {
  const headers = extraHeaders ? new Headers(extraHeaders) : new Headers();
  headers.set("Cache-Control", "no-store, private");
  if (wantsJson(request)) {
    headers.set("Content-Type", "application/json; charset=utf-8");
    return new Response(
      JSON.stringify({ ok: false, error: message, ...extra }),
      { status, headers },
    );
  }
  const returnHref = matchId > 0 ? `/matches/${matchId}` : "/matches";
  const returnLabel = matchId > 0 ? `Return to Match #${matchId}` : "Return to Matches";
  headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Match Report Error</title></head><body><h1>Unable to Submit Match Report</h1><p>${escapeHtml(message)}</p><p><a href="${returnHref}">${returnLabel}</a></p></body></html>`,
    { status, headers },
  );
}

export const POST: APIRoute = async (context) => {
  const rawId = context.params.id ?? "";
  if (!/^\d{1,10}$/.test(rawId)) {
    return respondError(context.request, 0, 400, "Invalid match ID.");
  }
  const matchId = Number.parseInt(rawId, 10);
  if (!Number.isSafeInteger(matchId) || matchId <= 0) {
    return respondError(context.request, 0, 400, "Invalid match ID.");
  }

  const env = getWebEnv();
  const hasCookie = hasPlayerSessionCookie(context.request, env);
  if (!hasCookie) {
    return respondError(
      context.request,
      matchId,
      401,
      "Sign in with Steam first.",
    );
  }

  const playerDb = getPlayerDb();
  const session = await resolvePlayerSession(playerDb, context.request, env);
  if (!session) {
    const headers = new Headers();
    appendClearPlayerCookies(headers, env);
    return respondError(
      context.request,
      matchId,
      401,
      "Sign in with Steam first.",
      undefined,
      headers,
    );
  }

  let formData: FormData;
  try {
    formData = await context.request.formData();
  } catch {
    return respondError(
      context.request,
      matchId,
      400,
      "Expected form-encoded body.",
    );
  }

  if (!verifyPlayerCsrfToken(session, formString(formData, "_csrf"))) {
    return respondError(
      context.request,
      matchId,
      403,
      "Invalid or missing CSRF token.",
    );
  }

  const [activeBan, matchRows] = await Promise.all([
    getActivePlayerBan(playerDb, session.steamId),
    playerDb
      .select({ id: matches.id, isHidden: matches.isHidden })
      .from(matches)
      .where(eq(matches.id, matchId))
      .limit(1),
  ]);

  if (activeBan) {
    return respondError(
      context.request,
      matchId,
      403,
      "Banned accounts cannot flag matches for review.",
    );
  }

  const matchRow = matchRows[0];
  if (!matchRow || matchRow.isHidden) {
    return respondError(context.request, matchId, 404, "Match not found.");
  }

  const parsed = matchReviewFlagCreateSchema.safeParse({
    reason: formString(formData, "reason"),
    details: formString(formData, "details") || null,
  });
  if (!parsed.success) {
    const msg = parsed.error.issues[0]?.message ?? "Invalid report input.";
    return respondError(context.request, matchId, 400, msg);
  }

  type FlagInsertOutcome =
    | { ok: true; flagId: number; status: string }
    | { ok: false; code: "duplicate"; flagStatus: string }
    | { ok: false; code: "daily_cap" };

  let outcome: FlagInsertOutcome;
  try {
    outcome = await withPlayerScope(
      playerDb,
      session.steamId,
      async (tx): Promise<FlagInsertOutcome> => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${`match_flag:${session.steamId}`}))`,
        );

        const existing = await tx
          .select({ id: matchReviewFlags.id, status: matchReviewFlags.status })
          .from(matchReviewFlags)
          .where(
            and(
              eq(matchReviewFlags.matchId, matchId),
              eq(matchReviewFlags.reporterSteamId, session.steamId),
            ),
          )
          .limit(1);

        if (existing[0]) {
          return {
            ok: false,
            code: "duplicate",
            flagStatus: existing[0].status,
          };
        }

        const recentCountRows = await tx
          .select({ total: sql<number>`count(*)::int` })
          .from(matchReviewFlags)
          .where(
            and(
              eq(matchReviewFlags.reporterSteamId, session.steamId),
              gt(matchReviewFlags.createdAt, sql`now() - interval '24 hours'`),
            ),
          );

        if ((recentCountRows[0]?.total ?? 0) >= MATCH_REVIEW_DAILY_CAP) {
          return { ok: false, code: "daily_cap" };
        }

        const participantRows = await tx
          .select({ id: matchParticipants.id })
          .from(matchParticipants)
          .where(
            and(
              eq(matchParticipants.matchId, matchId),
              eq(matchParticipants.steamId, session.steamId),
            ),
          )
          .limit(1);

        const isParticipant = participantRows.length > 0;

        const [inserted] = await tx
          .insert(matchReviewFlags)
          .values({
            matchId,
            reporterSteamId: session.steamId,
            isParticipant,
            reason: parsed.data.reason,
            details: parsed.data.details,
            status: "open",
          })
          .returning({ id: matchReviewFlags.id, status: matchReviewFlags.status });

        return {
          ok: true,
          flagId: inserted!.id,
          status: inserted!.status,
        };
      },
    );
  } catch (err: unknown) {
    const rec =
      typeof err === "object" && err !== null
        ? (err as { code?: unknown; cause?: { code?: unknown } })
        : null;
    const pgCode =
      typeof rec?.code === "string"
        ? rec.code
        : typeof rec?.cause?.code === "string"
          ? rec.cause.code
          : "";
    if (pgCode === "23505") {
      return respondError(
        context.request,
        matchId,
        409,
        "You have already flagged this match.",
        { alreadyFlagged: true, flagStatus: "open" },
      );
    }
    throw err;
  }

  if (!outcome.ok) {
    if (outcome.code === "duplicate") {
      return respondError(
        context.request,
        matchId,
        409,
        "You have already flagged this match.",
        { alreadyFlagged: true, flagStatus: outcome.flagStatus },
      );
    }
    return respondError(
      context.request,
      matchId,
      429,
      `Daily match report limit (${MATCH_REVIEW_DAILY_CAP} per 24 hours) reached. Please try again later.`,
    );
  }

  if (wantsJson(context.request)) {
    return new Response(
      JSON.stringify({
        ok: true,
        flagId: outcome.flagId,
        status: outcome.status,
      }),
      {
        status: 201,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store, private",
        },
      },
    );
  }

  return new Response(null, {
    status: 303,
    headers: {
      Location: `/matches/${matchId}`,
      "Cache-Control": "no-store, private",
    },
  });
};
