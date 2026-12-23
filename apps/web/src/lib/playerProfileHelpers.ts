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

export interface PlayerModerationLocks {
  obscureName: boolean;
  lockSocials: boolean;
  lockProfile: boolean;
}

type SelectableDb = Pick<Database, "select">;

/**
 * Checks whether a SteamID64 currently has an active ban.
 * Strictly selects only `expiresAt` — never private ban `reason` or `adminNote`.
 */
export async function getActivePlayerBan(
  db: SelectableDb,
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
 * Loads staff moderation locks (`obscure_name`, `lock_socials`, `lock_profile`)
 * for a player's `/profile` page and `POST /profile` enforcement.
 */
export async function getPlayerModerationLocks(
  db: SelectableDb,
  steamId: string,
): Promise<PlayerModerationLocks> {
  const rows = await db
    .select({
      obscureName: playerModeration.obscureName,
      lockSocials: playerModeration.lockSocials,
      lockProfile: playerModeration.lockProfile,
    })
    .from(playerModeration)
    .where(eq(playerModeration.steamId, steamId))
    .limit(1);
  return {
    obscureName: rows[0]?.obscureName === true,
    lockSocials: rows[0]?.lockSocials === true,
    lockProfile: rows[0]?.lockProfile === true,
  };
}

/**
 * Returns true if staff moderation has enabled `obscure_name` for this player.
 */
export async function isPlayerNameObscured(
  db: SelectableDb,
  steamId: string,
): Promise<boolean> {
  const locks = await getPlayerModerationLocks(db, steamId);
  return locks.obscureName;
}

/**
 * Loads active slur rules and allowlist entries for validating player profile saves.
 */
export async function loadActiveSlurMatcher(db: SelectableDb): Promise<{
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
