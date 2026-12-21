import { and, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import {
  playerBans,
  playerModeration,
  slurAllowlist,
  slurRules,
  type Database,
} from "@warfork-ranked/db";
import {
  containsSlur,
  resolvePublicPlayerName,
  type PlayerModerationOverride,
  type ResolvedPublicPlayerName,
  type SlurMatchMode,
  type SlurRuleLike,
} from "@warfork-ranked/shared";

export interface PublicActiveBanInfo {
  hideProfile: boolean;
  expiresAt: Date | null;
}

export interface PublicModerationContext {
  slurRules: SlurRuleLike[];
  slurAllowlist: string[];
  resolveName(
    steamId: string | null | undefined,
    rawName: string,
    cleanName?: string,
  ): ResolvedPublicPlayerName;
  isNameObscured(steamId: string | null | undefined): boolean;
  isProfileHidden(steamId: string | null | undefined): boolean;
  getActiveBan(steamId: string | null | undefined): PublicActiveBanInfo | null;
  isTextSlur(text: string): boolean;
}

/**
 * SQL predicate excluding any SteamID with an active ban row
 * (`revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())`).
 */
export function notActivelyBannedSql(steamIdCol: unknown): SQL {
  return sql`NOT EXISTS (
    SELECT 1
    FROM player_bans pb
    WHERE pb.steam_id = ${steamIdCol}
      AND pb.revoked_at IS NULL
      AND (pb.expires_at IS NULL OR pb.expires_at > NOW())
  )`;
}

/**
 * SQL predicate excluding any SteamID with an active `hide_profile = true` ban.
 */
export function notHiddenProfileSql(steamIdCol: unknown): SQL {
  return sql`NOT EXISTS (
    SELECT 1
    FROM player_bans pb
    WHERE pb.steam_id = ${steamIdCol}
      AND pb.hide_profile = true
      AND pb.revoked_at IS NULL
      AND (pb.expires_at IS NULL OR pb.expires_at > NOW())
  )`;
}

/**
 * Loads active slur rules, allowlist entries, and strictly public-safe
 * moderation/ban metadata for the given SteamIDs. Never selects private
 * ban reasons, admin notes, or moderation events.
 */
export async function loadPublicModerationContext(
  db: Database,
  steamIds: readonly (string | null | undefined)[] = [],
): Promise<PublicModerationContext> {
  const uniqueSteamIds = [
    ...new Set(
      steamIds.filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      ),
    ),
  ];

  const [ruleRows, allowRows, modRows, banRows] = await Promise.all([
    db
      .select({
        id: slurRules.id,
        normalizedTerm: slurRules.normalizedTerm,
        matchMode: slurRules.matchMode,
      })
      .from(slurRules)
      .where(eq(slurRules.isActive, true)),
    db
      .select({
        normalizedTerm: slurAllowlist.normalizedTerm,
      })
      .from(slurAllowlist),
    uniqueSteamIds.length > 0
      ? db
          .select({
            steamId: playerModeration.steamId,
            obscureName: playerModeration.obscureName,
            displayNameOverride: playerModeration.displayNameOverride,
          })
          .from(playerModeration)
          .where(inArray(playerModeration.steamId, uniqueSteamIds))
      : Promise.resolve([]),
    uniqueSteamIds.length > 0
      ? db
          .select({
            steamId: playerBans.steamId,
            hideProfile: playerBans.hideProfile,
            expiresAt: playerBans.expiresAt,
          })
          .from(playerBans)
          .where(
            and(
              inArray(playerBans.steamId, uniqueSteamIds),
              isNull(playerBans.revokedAt),
              or(
                isNull(playerBans.expiresAt),
                sql`${playerBans.expiresAt} > NOW()`,
              ),
            ),
          )
      : Promise.resolve([]),
  ]);

  const rules: SlurRuleLike[] = ruleRows.map((r) => ({
    id: r.id,
    normalizedTerm: r.normalizedTerm,
    matchMode: r.matchMode === "word" ? ("word" as SlurMatchMode) : "substring",
  }));
  const allowlist = allowRows.map((a) => a.normalizedTerm);

  const modBySteam = new Map<string, PlayerModerationOverride>();
  for (const row of modRows) {
    modBySteam.set(row.steamId, {
      obscureName: row.obscureName,
      displayNameOverride: row.displayNameOverride,
    });
  }

  const banBySteam = new Map<string, PublicActiveBanInfo>();
  for (const row of banRows) {
    banBySteam.set(row.steamId, {
      hideProfile: row.hideProfile,
      expiresAt: row.expiresAt,
    });
  }

  return {
    slurRules: rules,
    slurAllowlist: allowlist,
    resolveName(steamId, rawName, cleanName) {
      const mod = steamId ? (modBySteam.get(steamId) ?? null) : null;
      return resolvePublicPlayerName({
        rawName,
        cleanName,
        moderation: mod,
        slurRules: rules,
        slurAllowlist: allowlist,
      });
    },
    isNameObscured(steamId) {
      if (!steamId) return false;
      return modBySteam.get(steamId)?.obscureName === true;
    },
    isProfileHidden(steamId) {
      if (!steamId) return false;
      return banBySteam.get(steamId)?.hideProfile === true;
    },
    getActiveBan(steamId) {
      if (!steamId) return null;
      return banBySteam.get(steamId) ?? null;
    },
    isTextSlur(text) {
      return containsSlur(text, rules, allowlist);
    },
  };
}
