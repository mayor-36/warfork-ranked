import { and, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import {
  playerBans,
  playerModeration,
  playerProfiles,
  slurAllowlist,
  slurRules,
  type Database,
} from "@warfork-ranked/db";
import {
  containsSlur,
  normalizeCountryCode,
  resolvePublicPlayerName,
  type CountryCode,
  type PlayerModerationOverride,
  type ResolvedPublicPlayerName,
  type SlurMatchMode,
  type SlurRuleLike,
} from "@warfork-ranked/shared";

export interface PublicActiveBanInfo {
  hideProfile: boolean;
  expiresAt: Date | null;
}

export interface PublicPlayerProfileInfo {
  countryCode: CountryCode | null;
  countryCodeOverridden: boolean;
  preferredNameRaw: string | null;
  preferredNameClean: string | null;
  twitchHandle: string | null;
  youtubeUrl: string | null;
  defaultRegion: string | null;
}

export interface PublicModerationContext {
  slurRules: SlurRuleLike[];
  slurAllowlist: string[];
  /** Match-time faithful name resolution (obscure + slur only; no preferred name override). */
  resolveName(
    steamId: string | null | undefined,
    rawName: string,
    cleanName?: string,
  ): ResolvedPublicPlayerName;
  /** Player-identity name resolution (obscure > clean preferred name > ingested name + slur). */
  resolveIdentityName(
    steamId: string | null | undefined,
    rawName: string,
    cleanName?: string,
  ): ResolvedPublicPlayerName;
  getProfile(steamId: string | null | undefined): PublicPlayerProfileInfo | null;
  isNameObscured(steamId: string | null | undefined): boolean;
  areSocialsSuppressed(steamId: string | null | undefined): boolean;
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

const MAX_SLUR_CACHE_ENTRIES = 10_000;
let cachedSlurSignature = "";
const slurCheckLruCache = new Map<string, boolean>();

function computeSlurRulesSignature(
  rules: readonly SlurRuleLike[],
  allowlist: readonly string[],
): string {
  const rulePart = rules
    .map((r) => `${r.id}:${r.matchMode}:${r.normalizedTerm}`)
    .sort()
    .join("|");
  const allowPart = [...allowlist].sort().join("|");
  return `${rulePart}\0${allowPart}`;
}

function cachedContainsSlur(
  signature: string,
  text: string,
  rules: readonly SlurRuleLike[],
  allowlist: readonly string[],
): boolean {
  if (signature !== cachedSlurSignature) {
    slurCheckLruCache.clear();
    cachedSlurSignature = signature;
  }

  const existing = slurCheckLruCache.get(text);
  if (existing !== undefined) {
    // Refresh LRU recency
    slurCheckLruCache.delete(text);
    slurCheckLruCache.set(text, existing);
    return existing;
  }

  const matched = containsSlur(text, rules, allowlist);
  if (slurCheckLruCache.size >= MAX_SLUR_CACHE_ENTRIES) {
    const oldestKey = slurCheckLruCache.keys().next().value;
    if (oldestKey !== undefined) {
      slurCheckLruCache.delete(oldestKey);
    }
  }
  slurCheckLruCache.set(text, matched);
  return matched;
}

import { TtlCache } from "../ttlCache.js";

const SLUR_RULES_CACHE_TTL_MS = 15_000;
type SlurRulesCacheEntry = {
  ruleRows: Array<{ id: number; normalizedTerm: string; matchMode: string }>;
  allowRows: Array<{ normalizedTerm: string }>;
};
const slurRulesCacheByDb = new WeakMap<object, TtlCache<SlurRulesCacheEntry>>();

export function clearModerationRulesCache(db?: Database): void {
  if (db) {
    slurRulesCacheByDb.delete(db);
  }
}

async function loadCachedSlurRulesAndAllowlist(db: Database) {
  let cache = slurRulesCacheByDb.get(db);
  if (!cache) {
    cache = new TtlCache<SlurRulesCacheEntry>({
      ttlMs: SLUR_RULES_CACHE_TTL_MS,
      maxEntries: 2,
    });
    slurRulesCacheByDb.set(db, cache);
  }
  const cached = cache.get("active");
  if (cached) {
    return cached;
  }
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
      .select({
        normalizedTerm: slurAllowlist.normalizedTerm,
      })
      .from(slurAllowlist),
  ]);
  const entry = { ruleRows, allowRows };
  cache.set("active", entry);
  return entry;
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

  const [{ ruleRows, allowRows }, modRows, banRows, profileRows] = await Promise.all([
    loadCachedSlurRulesAndAllowlist(db),
    uniqueSteamIds.length > 0
      ? db
          .select({
            steamId: playerModeration.steamId,
            obscureName: playerModeration.obscureName,
            lockSocials: playerModeration.lockSocials,
            lockProfile: playerModeration.lockProfile,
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
    uniqueSteamIds.length > 0
      ? db
          .select({
            steamId: playerProfiles.steamId,
            countryCode: playerProfiles.countryCode,
            countryCodeOverridden: playerProfiles.countryCodeOverridden,
            preferredNameRaw: playerProfiles.preferredNameRaw,
            preferredNameClean: playerProfiles.preferredNameClean,
            twitchHandle: playerProfiles.twitchHandle,
            youtubeUrl: playerProfiles.youtubeUrl,
            defaultRegion: playerProfiles.defaultRegion,
          })
          .from(playerProfiles)
          .where(inArray(playerProfiles.steamId, uniqueSteamIds))
      : Promise.resolve([]),
  ]);

  const rules: SlurRuleLike[] = ruleRows.map((r) => ({
    id: r.id,
    normalizedTerm: r.normalizedTerm,
    matchMode: r.matchMode === "word" ? ("word" as SlurMatchMode) : "substring",
  }));
  const allowlist = allowRows.map((a) => a.normalizedTerm);
  const slurSignature = computeSlurRulesSignature(rules, allowlist);

  const modBySteam = new Map<
    string,
    PlayerModerationOverride & { lockSocials: boolean; lockProfile: boolean }
  >();
  for (const row of modRows) {
    modBySteam.set(row.steamId, {
      obscureName: row.obscureName,
      lockSocials: row.lockSocials,
      lockProfile: row.lockProfile,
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

  const profileBySteam = new Map<string, PublicPlayerProfileInfo>();
  for (const row of profileRows) {
    profileBySteam.set(row.steamId, {
      countryCode: normalizeCountryCode(row.countryCode),
      countryCodeOverridden: Boolean(row.countryCodeOverridden),
      preferredNameRaw: row.preferredNameRaw,
      preferredNameClean: row.preferredNameClean,
      twitchHandle: row.twitchHandle,
      youtubeUrl: row.youtubeUrl,
      defaultRegion: row.defaultRegion,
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
    resolveIdentityName(steamId, rawName, cleanName) {
      const mod = steamId ? (modBySteam.get(steamId) ?? null) : null;
      const profile = steamId ? (profileBySteam.get(steamId) ?? null) : null;
      return resolvePublicPlayerName({
        rawName,
        cleanName,
        preferredNameRaw: profile?.preferredNameRaw ?? null,
        preferredNameClean: profile?.preferredNameClean ?? null,
        moderation: mod,
        slurRules: rules,
        slurAllowlist: allowlist,
      });
    },
    getProfile(steamId) {
      if (!steamId) return null;
      return profileBySteam.get(steamId) ?? null;
    },
    isNameObscured(steamId) {
      if (!steamId) return false;
      return modBySteam.get(steamId)?.obscureName === true;
    },
    areSocialsSuppressed(steamId) {
      if (!steamId) return false;
      const mod = modBySteam.get(steamId);
      if (!mod) return false;
      return mod.obscureName || mod.lockSocials || mod.lockProfile;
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
      return cachedContainsSlur(slurSignature, text, rules, allowlist);
    },
  };
}

export async function getActivePlayerBan(
  db: Database,
  steamId: string,
): Promise<PublicActiveBanInfo | null> {
  const trimmed = steamId.trim();
  if (!trimmed) return null;
  const rows = await db
    .select({
      hideProfile: playerBans.hideProfile,
      expiresAt: playerBans.expiresAt,
    })
    .from(playerBans)
    .where(
      and(
        eq(playerBans.steamId, trimmed),
        isNull(playerBans.revokedAt),
        or(isNull(playerBans.expiresAt), sql`${playerBans.expiresAt} > NOW()`),
      ),
    )
    .limit(1);
  const row = rows[0];
  return row
    ? { hideProfile: row.hideProfile, expiresAt: row.expiresAt }
    : null;
}
