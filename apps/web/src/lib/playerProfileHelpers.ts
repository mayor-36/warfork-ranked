import { and, eq, isNull, or, sql } from "drizzle-orm";
import {
  playerBans,
  playerModeration,
  slurAllowlist,
  slurRules,
  type Database,
} from "@warfork-ranked/db";
import type { SlurMatchMode, SlurRuleLike } from "@warfork-ranked/shared";

export interface PlayerActiveBanStatus {
  expiresAt: Date | null;
}

/**
 * Checks whether a SteamID64 currently has an active ban.
 * Strictly selects only `expiresAt` — never private ban `reason` or `adminNote`.
 */
export async function getActivePlayerBan(
  db: Database,
  steamId: string,
): Promise<PlayerActiveBanStatus | null> {
  const rows = await db
    .select({ expiresAt: playerBans.expiresAt })
    .from(playerBans)
    .where(
      and(
        eq(playerBans.steamId, steamId),
        isNull(playerBans.revokedAt),
        or(isNull(playerBans.expiresAt), sql`${playerBans.expiresAt} > NOW()`),
      ),
    )
    .limit(1);

  return rows[0] ? { expiresAt: rows[0].expiresAt } : null;
}

/**
 * Returns true if staff moderation has enabled `obscure_name` for this player.
 */
export async function isPlayerNameObscured(
  db: Database,
  steamId: string,
): Promise<boolean> {
  const rows = await db
    .select({ obscureName: playerModeration.obscureName })
    .from(playerModeration)
    .where(eq(playerModeration.steamId, steamId))
    .limit(1);
  return rows[0]?.obscureName === true;
}

/**
 * Loads active slur rules and allowlist entries for validating player profile saves.
 */
export async function loadActiveSlurMatcher(db: Database): Promise<{
  rules: SlurRuleLike[];
  allowlist: string[];
}> {
  const [ruleRows, allowRows] = await Promise.all([
    db
      .select({
        id: slurRules.id,
        normalizedTerm: slurRules.normalizedTerm,
        matchMode: slurRules.matchMode,
      })
      .from(slurRules)
      .where(eq(slurRules.isActive, true)),
    db
      .select({ normalizedTerm: slurAllowlist.normalizedTerm })
      .from(slurAllowlist),
  ]);

  return {
    rules: ruleRows.map((r) => ({
      id: r.id,
      normalizedTerm: r.normalizedTerm,
      matchMode: r.matchMode === "word" ? ("word" as SlurMatchMode) : "substring",
    })),
    allowlist: allowRows.map((a) => a.normalizedTerm),
  };
}
