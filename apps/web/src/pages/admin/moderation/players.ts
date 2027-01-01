import type { APIRoute } from "astro";
import { and, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import {
  playerBans,
  playerModeration,
  playerProfiles,
  players,
} from "@warfork-ranked/db";
import { requireAdminAuth } from "../../../lib/admin/session.js";
import { escapeLikePattern, sanitizeSearchQuery } from "../../../lib/format.js";

export const GET: APIRoute = async (context) => {
  const auth = await requireAdminAuth(context, "players:moderate");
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
  const [activeBans, modRows] =
    steamIds.length > 0
      ? await Promise.all([
          auth.db
            .select({ steamId: playerBans.steamId })
            .from(playerBans)
            .where(
              and(
                inArray(playerBans.steamId, steamIds),
                isNull(playerBans.revokedAt),
                or(
                  isNull(playerBans.expiresAt),
                  sql`${playerBans.expiresAt} > NOW()`,
                ),
              ),
            ),
          auth.db
            .select({
              steamId: playerModeration.steamId,
              obscureName: playerModeration.obscureName,
            })
            .from(playerModeration)
            .where(inArray(playerModeration.steamId, steamIds)),
        ])
      : [[], []];

  const bannedSet = new Set(activeBans.map((b) => b.steamId));
  const obscuredSet = new Set(
    modRows.filter((m) => m.obscureName).map((m) => m.steamId),
  );

  return new Response(
    JSON.stringify({
      items: rows.map((r) => ({
        steamId: r.steamId,
        latestName: r.latestName,
        preferredNameClean: r.preferredNameClean ?? null,
        displayName: r.preferredNameClean || r.latestName,
        isBanned: bannedSet.has(r.steamId),
        obscureName: obscuredSet.has(r.steamId),
      })),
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
