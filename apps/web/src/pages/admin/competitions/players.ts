import type { APIRoute } from "astro";
import { desc, eq, ilike, inArray, or } from "drizzle-orm";
import {
  competitionHostPermissions,
  playerProfiles,
  players,
} from "@warfork-ranked/db";
import { requireAdminAuth } from "../../../lib/admin/session.js";
import { escapeLikePattern, sanitizeSearchQuery } from "../../../lib/format.js";

export const GET: APIRoute = async (context) => {
  const auth = await requireAdminAuth(context, "competitions:manage");
  if (!auth.ok) {
    return new Response(JSON.stringify({ error: auth.reason }), {
      status: auth.status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store, private",
      },
    });
  }

  const q = sanitizeSearchQuery(context.url.searchParams.get("q"));
  if (q.length < 2) {
    return new Response(JSON.stringify({ items: [] }), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store, private",
      },
    });
  }

  const pattern = `%${escapeLikePattern(q)}%`;
  const rows = await auth.db
    .select({
      steamId: players.steamId,
      latestName: players.latestName,
      preferredNameClean: playerProfiles.preferredNameClean,
      lastSeenAt: players.lastSeenAt,
    })
    .from(players)
    .leftJoin(playerProfiles, eq(players.steamId, playerProfiles.steamId))
    .where(
      or(
        ilike(players.latestName, pattern),
        ilike(players.steamId, pattern),
        ilike(playerProfiles.preferredNameClean, pattern),
      ),
    )
    .orderBy(desc(players.lastSeenAt))
    .limit(15);

  const steamIds = rows.map((r) => r.steamId);
  const perms =
    steamIds.length > 0
      ? await auth.db
          .select({
            steamId: competitionHostPermissions.steamId,
            isActive: competitionHostPermissions.isActive,
            maxActiveCompetitions: competitionHostPermissions.maxActiveCompetitions,
          })
          .from(competitionHostPermissions)
          .where(inArray(competitionHostPermissions.steamId, steamIds))
      : [];

  const permBySteam = new Map(perms.map((p) => [p.steamId, p]));

  return new Response(
    JSON.stringify({
      items: rows.map((r) => {
        const perm = permBySteam.get(r.steamId);
        return {
          steamId: r.steamId,
          latestName: r.latestName,
          preferredNameClean: r.preferredNameClean ?? null,
          isHost: Boolean(perm?.isActive),
          maxActiveCompetitions: perm?.maxActiveCompetitions ?? null,
        };
      }),
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store, private",
      },
    },
  );
};
