import type { APIRoute } from "astro";
import { and, eq } from "drizzle-orm";
import { matches, matchReviewFlags } from "@warfork-ranked/db";
import { getPlayerDb, withPlayerScope } from "../../lib/db.js";
import { getWebEnv } from "../../lib/env.js";
import { getActivePlayerBan } from "../../lib/playerProfileHelpers.js";
import {
  appendClearPlayerCookies,
  hasPlayerSessionCookie,
  resolvePlayerSession,
} from "../../lib/playerSession.js";

function privateJson(
  data: unknown,
  status = 200,
  extraHeaders?: Headers,
): Response {
  const headers = extraHeaders ? new Headers(extraHeaders) : new Headers();
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store, private");
  return new Response(JSON.stringify(data), { status, headers });
}

export const GET: APIRoute = async (context) => {
  const rawMatchId = context.url.searchParams.get("matchId")?.trim() ?? "";
  if (!/^\d{1,10}$/.test(rawMatchId)) {
    return privateJson({ error: "Invalid matchId" }, 400);
  }
  const matchId = Number.parseInt(rawMatchId, 10);
  if (!Number.isSafeInteger(matchId) || matchId <= 0) {
    return privateJson({ error: "Invalid matchId" }, 400);
  }

  const env = getWebEnv();
  if (!hasPlayerSessionCookie(context.request, env)) {
    return privateJson({
      signedIn: false,
      isBanned: false,
      canFlag: false,
      alreadyFlagged: false,
      flagStatus: null,
      csrfToken: null,
    });
  }

  const playerDb = getPlayerDb();
  const session = await resolvePlayerSession(playerDb, context.request, env);
  if (!session) {
    const headers = new Headers();
    appendClearPlayerCookies(headers, env);
    return privateJson(
      {
        signedIn: false,
        isBanned: false,
        canFlag: false,
        alreadyFlagged: false,
        flagStatus: null,
        csrfToken: null,
      },
      200,
      headers,
    );
  }

  const { activeBan, existingFlags, matchRows } = await withPlayerScope(
    playerDb,
    session.steamId,
    async (tx) => {
      const activeBan = await getActivePlayerBan(tx, session.steamId);
      const existingFlags = await tx
        .select({
          id: matchReviewFlags.id,
          status: matchReviewFlags.status,
        })
        .from(matchReviewFlags)
        .where(
          and(
            eq(matchReviewFlags.matchId, matchId),
            eq(matchReviewFlags.reporterSteamId, session.steamId),
          ),
        )
        .limit(1);
      const matchRows = await tx
        .select({
          id: matches.id,
          isHidden: matches.isHidden,
        })
        .from(matches)
        .where(eq(matches.id, matchId))
        .limit(1);

      return { activeBan, existingFlags, matchRows };
    },
  );

  const isBanned = activeBan !== null;
  const existing = existingFlags[0] ?? null;
  const matchRow = matchRows[0] ?? null;
  const alreadyFlagged = existing !== null;
  const canFlag =
    !isBanned &&
    !alreadyFlagged &&
    matchRow !== null &&
    matchRow.isHidden === false;

  return privateJson({
    signedIn: true,
    isBanned,
    canFlag,
    alreadyFlagged,
    flagStatus: existing?.status ?? null,
    csrfToken: canFlag ? session.csrfToken : null,
  });
};
