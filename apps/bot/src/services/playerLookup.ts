import { and, desc, eq, exists, ilike, inArray, or, sql } from "drizzle-orm";
import {
  discordLinks,
  playerAliases,
  playerModeration,
  playerProfiles,
  players,
  type Database,
} from "@warfork-ranked/db";
import { sanitizeEchoInput, STEAM_ID_64_REGEX } from "@warfork-ranked/shared";
import {
  getActiveBannedSteamIds,
  isSteamIdProfileHidden,
  loadSlurContext,
  resolveBotPlayerNames,
} from "./playerContext.js";

const DISCORD_MENTION_REGEX = /^<@!?(\d{17,20})>$/;
const GENERIC_NOT_FOUND_ERROR = "No matching Warfork Ranked player was found.";

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export type ResolvePlayerTargetResult =
  | {
      ok: true;
      steamId: string;
      source: "self" | "mention" | "steam_id" | "search";
    }
  | {
      ok: false;
      code:
        | "not_linked"
        | "mention_not_linked"
        | "not_found"
        | "query_too_short";
      error: string;
    };

/**
 * Resolves a player argument (omitted -> invoking Discord user, Discord mention,
 * SteamID64, or privacy-safe name/alias search) into a canonical SteamID64.
 *
 * Privacy guarantees:
 * - Never matches original names or aliases for players with `obscure_name = true`
 * - Never matches slur-redacted names
 * - Excludes actively banned players from name search results
 */
export async function resolvePlayerTarget(
  db: Database,
  rawQuery: string | null | undefined,
  invokingDiscordUserId?: string | null,
): Promise<ResolvePlayerTargetResult> {
  const trimmed = rawQuery?.trim() ?? "";

  // 1. Omitted -> resolve invoking user's linked SteamID
  if (trimmed.length === 0) {
    if (!invokingDiscordUserId) {
      return {
        ok: false,
        code: "not_linked",
        error: "Provide a player name or SteamID64, or link your account with `/link`.",
      };
    }
    const linkRows = await db
      .select({ steamId: discordLinks.steamId })
      .from(discordLinks)
      .where(eq(discordLinks.discordUserId, invokingDiscordUserId))
      .limit(1);
    const link = linkRows[0];
    if (!link) {
      return {
        ok: false,
        code: "not_linked",
        error:
          "You have not linked a Warfork Ranked Steam account yet. Provide a player name/SteamID64, or run `/link` first.",
      };
    }
    if (await isSteamIdProfileHidden(db, link.steamId)) {
      return {
        ok: false,
        code: "not_found",
        error: GENERIC_NOT_FOUND_ERROR,
      };
    }
    return { ok: true, steamId: link.steamId, source: "self" };
  }

  // 2. Discord mention `<@123...>`
  const mentionMatch = DISCORD_MENTION_REGEX.exec(trimmed);
  if (mentionMatch?.[1]) {
    const linkRows = await db
      .select({ steamId: discordLinks.steamId })
      .from(discordLinks)
      .where(eq(discordLinks.discordUserId, mentionMatch[1]))
      .limit(1);
    const link = linkRows[0];
    if (!link) {
      return {
        ok: false,
        code: "mention_not_linked",
        error: "That Discord user has not linked their Warfork Ranked Steam account.",
      };
    }
    if (await isSteamIdProfileHidden(db, link.steamId)) {
      return {
        ok: false,
        code: "not_found",
        error: GENERIC_NOT_FOUND_ERROR,
      };
    }
    return { ok: true, steamId: link.steamId, source: "mention" };
  }

  // 3. Direct SteamID64
  if (STEAM_ID_64_REGEX.test(trimmed)) {
    if (await isSteamIdProfileHidden(db, trimmed)) {
      return {
        ok: false,
        code: "not_found",
        error: GENERIC_NOT_FOUND_ERROR,
      };
    }
    return { ok: true, steamId: trimmed, source: "steam_id" };
  }

  // 4. Privacy-safe name / alias search
  if (trimmed.length < 2) {
    return {
      ok: false,
      code: "query_too_short",
      error: "Please enter at least 2 characters when searching by player name.",
    };
  }

  const pattern = `%${escapeLikePattern(trimmed)}%`;
  const notObscuredSql = sql`NOT EXISTS (
    SELECT 1 FROM player_moderation pm
    WHERE pm.steam_id = ${players.steamId}
      AND pm.obscure_name = true
  )`;
  const obscuredOverrideMatchSql = sql`EXISTS (
    SELECT 1 FROM player_moderation pm
    WHERE pm.steam_id = ${players.steamId}
      AND pm.obscure_name = true
      AND COALESCE(NULLIF(btrim(pm.display_name_override), ''), '[Redacted]') ILIKE ${pattern}
  )`;

  const notBannedSql = sql`NOT EXISTS (
    SELECT 1
    FROM player_bans pb
    WHERE pb.steam_id = ${players.steamId}
      AND pb.revoked_at IS NULL
      AND (pb.expires_at IS NULL OR pb.expires_at > NOW())
  )`;

  const candidates = await db
    .select({
      steamId: players.steamId,
      latestName: players.latestName,
      latestNameRaw: players.latestNameRaw,
      lastSeenAt: players.lastSeenAt,
      preferredNameRaw: playerProfiles.preferredNameRaw,
      preferredNameClean: playerProfiles.preferredNameClean,
    })
    .from(players)
    .leftJoin(playerProfiles, eq(players.steamId, playerProfiles.steamId))
    .where(
      and(
        notBannedSql,
        or(
          obscuredOverrideMatchSql,
          and(
            notObscuredSql,
            or(
              ilike(players.latestName, pattern),
              ilike(playerProfiles.preferredNameClean, pattern),
              exists(
                db
                  .select({ one: sql`1` })
                  .from(playerAliases)
                  .where(
                    and(
                      eq(playerAliases.steamId, players.steamId),
                      ilike(playerAliases.name, pattern),
                    ),
                  ),
              ),
            ),
          ),
        ),
      ),
    )
    .orderBy(desc(players.lastSeenAt))
    .limit(25);

  if (candidates.length === 0) {
    return {
      ok: false,
      code: "not_found",
      error: `No Warfork Ranked player found matching "${sanitizeEchoInput(trimmed, 40)}".`,
    };
  }

  const candidateIds = candidates.map((c) => c.steamId);
  const [slurCtx, modRows, aliasRows, bannedSet] = await Promise.all([
    loadSlurContext(db),
    db
      .select({
        steamId: playerModeration.steamId,
        obscureName: playerModeration.obscureName,
        displayNameOverride: playerModeration.displayNameOverride,
      })
      .from(playerModeration)
      .where(inArray(playerModeration.steamId, candidateIds)),
    db
      .select({
        steamId: playerAliases.steamId,
        name: playerAliases.name,
        nameRaw: playerAliases.nameRaw,
      })
      .from(playerAliases)
      .where(inArray(playerAliases.steamId, candidateIds)),
    getActiveBannedSteamIds(db, candidateIds),
  ]);

  const modMap = new Map(modRows.map((m) => [m.steamId, m]));
  const aliasesBySteam = new Map<string, Array<{ name: string; nameRaw: string }>>();
  for (const a of aliasRows) {
    const list = aliasesBySteam.get(a.steamId) ?? [];
    list.push(a);
    aliasesBySteam.set(a.steamId, list);
  }

  const queryLower = trimmed.toLowerCase();
  const scored: Array<{
    steamId: string;
    rank: number;
    lastSeenMs: number;
  }> = [];

  for (const cand of candidates) {
    if (bannedSet.has(cand.steamId)) {
      continue;
    }

    const mod = modMap.get(cand.steamId) ?? null;
    const resolved = resolveBotPlayerNames({
      player: {
        latestName: cand.latestName,
        latestNameRaw: cand.latestNameRaw,
      },
      profile: {
        preferredNameRaw: cand.preferredNameRaw,
        preferredNameClean: cand.preferredNameClean,
      },
      moderation: mod,
      slurRules: slurCtx.rules,
      slurAllowlist: slurCtx.allowlist,
    });

    const resolvedLower = resolved.displayName.toLowerCase();
    let matchScore = 99;
    if (resolvedLower === queryLower) {
      matchScore = 0;
    } else if (resolvedLower.startsWith(queryLower)) {
      matchScore = 1;
    } else if (resolvedLower.includes(queryLower)) {
      matchScore = 2;
    } else if (!mod?.obscureName) {
      // Check non-slur-redacted aliases only when not obscured
      const aliases = aliasesBySteam.get(cand.steamId) ?? [];
      for (const alias of aliases) {
        const aliasResolved = resolveBotPlayerNames({
          player: { latestName: alias.name, latestNameRaw: alias.nameRaw },
          moderation: null,
          slurRules: slurCtx.rules,
          slurAllowlist: slurCtx.allowlist,
        });
        const aliasLower = aliasResolved.displayName.toLowerCase();
        if (aliasLower === queryLower) {
          matchScore = Math.min(matchScore, 3);
        } else if (aliasLower.includes(queryLower)) {
          matchScore = Math.min(matchScore, 4);
        }
      }
    }

    if (matchScore < 99) {
      scored.push({
        steamId: cand.steamId,
        rank: matchScore,
        lastSeenMs: cand.lastSeenAt.getTime(),
      });
    }
  }

  if (scored.length === 0) {
    return {
      ok: false,
      code: "not_found",
      error: `No Warfork Ranked player found matching "${sanitizeEchoInput(trimmed, 40)}".`,
    };
  }

  scored.sort((a, b) => a.rank - b.rank || b.lastSeenMs - a.lastSeenMs);
  return { ok: true, steamId: scored[0]!.steamId, source: "search" };
}
