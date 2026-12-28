import type { APIRoute } from "astro";
import { desc, eq, ilike, or } from "drizzle-orm";
import { isValidSteamId64 } from "@warfork-ranked/shared";
import { playerProfiles, players } from "@warfork-ranked/db";
import {
  authorizeCompetitionManage,
  runAsCompetitionManager,
} from "../../../../lib/competitions/manageAuth.js";
import { getDb } from "../../../../lib/db.js";
import { escapeLikePattern, sanitizeSearchQuery } from "../../../../lib/format.js";
import { loadPublicModerationContext } from "../../../../lib/queries/moderation.js";

function jsonNoStore(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store, private",
    },
  });
}

export const GET: APIRoute = async (context) => {
  const auth = await authorizeCompetitionManage(context);
  if (!auth.ok) {
    return jsonNoStore({ ok: false, error: auth.reason }, auth.status);
  }

  const q = sanitizeSearchQuery(context.url.searchParams.get("q"));
  if (q.length < 2) {
    return jsonNoStore({ items: [] }, 200);
  }

  const pattern = `%${escapeLikePattern(q)}%`;
  const rows = await runAsCompetitionManager(auth.access, async (tx) =>
    tx
      .select({
        steamId: players.steamId,
        latestName: players.latestName,
        latestNameRaw: players.latestNameRaw,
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
      .limit(15),
  );

  if (rows.length === 0) {
    return jsonNoStore({ items: [] }, 200);
  }

  if (auth.isStaff) {
    return jsonNoStore(
      {
        items: rows.map((r) => ({
          steamId: r.steamId,
          displayName: r.preferredNameClean || r.latestName || r.steamId,
          latestName: r.latestName,
          preferredNameClean: r.preferredNameClean ?? null,
        })),
      },
      200,
    );
  }

  const qLower = q.toLowerCase();
  const isExactSteamIdQuery = isValidSteamId64(q);
  const modCtx = await loadPublicModerationContext(
    getDb(),
    rows.map((r) => r.steamId),
  );

  const items: Array<{
    steamId: string;
    displayName: string;
    latestName: string;
    preferredNameClean: string | null;
  }> = [];

  for (const r of rows) {
    const isObscured = modCtx.isNameObscured(r.steamId);
    const isHidden = modCtx.isProfileHidden(r.steamId);
    // Exclude hide_profile banned accounts unless queried by exact 17-digit SteamID64 (S4-03)
    if (isHidden && !isExactSteamIdQuery) {
      continue;
    }
    if (isObscured && !isExactSteamIdQuery && !r.steamId.toLowerCase().includes(qLower)) {
      continue;
    }
    const resolved = modCtx.resolveIdentityName(
      r.steamId,
      r.latestNameRaw || r.latestName || r.steamId,
      r.latestName || r.steamId,
    );
    const resolvedLatest = modCtx.resolveName(
      r.steamId,
      r.latestNameRaw || r.latestName || r.steamId,
      r.latestName || r.steamId,
    );
    // Prevent leaking slur-redacted names via substring search matches
    if (
      (resolved.isSlurRedacted || resolvedLatest.isSlurRedacted) &&
      !r.steamId.toLowerCase().includes(qLower)
    ) {
      continue;
    }
    items.push({
      steamId: r.steamId,
      displayName: isHidden ? "[Redacted]" : resolved.nameClean,
      latestName: isHidden ? "[Redacted]" : resolvedLatest.nameClean,
      preferredNameClean:
        isObscured || isHidden ? null : (r.preferredNameClean ?? null),
    });
  }

  return jsonNoStore({ items }, 200);
};
