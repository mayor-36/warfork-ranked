import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  adminUsers,
  discordLinks,
  matches,
  matchParticipants,
  playerBans,
  playerModeration,
  playerProfiles,
  playerRatings,
  players,
  slurAllowlist,
  slurRules,
  steamPlayerSummaries,
  type Database,
  type GameMap,
} from "@warfork-ranked/db";
import {
  ENABLED_REGIONS,
  escapeDiscordMarkdown,
  formatRatingBadge,
  hasPermission,
  normalizeRegionSlug,
  resolveEffectiveRole,
  resolvePublicPlayerName,
  sanitizeRconAnnouncementName,
  type AdminPermission,
  type AdminRole,
  type RegionSlug,
  type SlurRuleLike,
} from "@warfork-ranked/shared";
import type { BotEnv } from "../env.js";

const SLUR_CACHE_TTL_MS = 60_000;

export const BANNED_PLAYER_NOTICE =
  "Your Warfork Ranked account is currently banned and cannot join pickup queues.";

interface CachedSlurContext {
  rules: SlurRuleLike[];
  allowlist: string[];
  loadedAt: number;
}

let cachedSlurContext: CachedSlurContext | null = null;

export function clearSlurContextCache(): void {
  cachedSlurContext = null;
}

export async function loadSlurContext(
  db: Database,
  nowMs = Date.now(),
): Promise<{ rules: SlurRuleLike[]; allowlist: string[] }> {
  if (
    cachedSlurContext &&
    nowMs - cachedSlurContext.loadedAt < SLUR_CACHE_TTL_MS
  ) {
    return {
      rules: cachedSlurContext.rules,
      allowlist: cachedSlurContext.allowlist,
    };
  }

  const [ruleRows, allowRows] = await Promise.all([
    db
      .select({
        id: slurRules.id,
        term: slurRules.term,
        normalizedTerm: slurRules.normalizedTerm,
        matchMode: slurRules.matchMode,
        category: slurRules.category,
        isActive: slurRules.isActive,
      })
      .from(slurRules)
      .where(eq(slurRules.isActive, true)),
    db
      .select({ normalizedTerm: slurAllowlist.normalizedTerm })
      .from(slurAllowlist),
  ]);

  const rules: SlurRuleLike[] = ruleRows.map((row) => ({
    id: row.id,
    term: row.term,
    normalizedTerm: row.normalizedTerm,
    matchMode: row.matchMode === "word" ? "word" : "substring",
    category: row.category,
    isActive: row.isActive,
  }));
  const allowlist = allowRows.map((row) => row.normalizedTerm);

  cachedSlurContext = { rules, allowlist, loadedAt: nowMs };
  return { rules, allowlist };
}

export async function isSteamIdBanned(
  db: Pick<Database, "select">,
  steamId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const rows = await db
    .select({ id: playerBans.id })
    .from(playerBans)
    .where(
      and(
        eq(playerBans.steamId, steamId),
        isNull(playerBans.revokedAt),
        or(
          isNull(playerBans.expiresAt),
          sql`${playerBans.expiresAt} > ${now}`,
        ),
      ),
    )
    .limit(1);

  return rows.length > 0;
}

export async function getActiveBannedSteamIds(
  db: Pick<Database, "select">,
  steamIds: readonly string[],
  now: Date = new Date(),
): Promise<Set<string>> {
  const uniqueIds = Array.from(new Set(steamIds.filter(Boolean)));
  if (uniqueIds.length === 0) {
    return new Set();
  }
  const rows = await db
    .select({ steamId: playerBans.steamId })
    .from(playerBans)
    .where(
      and(
        inArray(playerBans.steamId, uniqueIds),
        isNull(playerBans.revokedAt),
        or(
          isNull(playerBans.expiresAt),
          sql`${playerBans.expiresAt} > ${now}`,
        ),
      ),
    );
  return new Set(rows.map((r) => r.steamId));
}

export async function getHiddenProfileSteamIds(
  db: Pick<Database, "select">,
  steamIds: readonly string[],
  now: Date = new Date(),
): Promise<Set<string>> {
  const uniqueIds = Array.from(new Set(steamIds.filter(Boolean)));
  if (uniqueIds.length === 0) {
    return new Set();
  }
  const rows = await db
    .select({ steamId: playerBans.steamId })
    .from(playerBans)
    .where(
      and(
        inArray(playerBans.steamId, uniqueIds),
        eq(playerBans.hideProfile, true),
        isNull(playerBans.revokedAt),
        or(
          isNull(playerBans.expiresAt),
          sql`${playerBans.expiresAt} > ${now}`,
        ),
      ),
    );
  return new Set(rows.map((r) => r.steamId));
}

export async function isSteamIdProfileHidden(
  db: Pick<Database, "select">,
  steamId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const hidden = await getHiddenProfileSteamIds(db, [steamId], now);
  return hidden.has(steamId);
}

export interface ResolvedPlayerContext {
  steamId: string;
  displayName: string;
  escapedDisplayName: string;
  rconName: string;
  defaultRegion: string | null;
  regionalRating: number | null;
  isProvisional: boolean | null;
  regionalBadge: string;
  mapRating: number | null;
  mapIsProvisional: boolean | null;
  mapBadge: string | null;
}

/**
 * Pure helper resolving a single player's public display name, markdown-safe
 * name, and RCON announcement name (including 0-match unplayed fallback).
 */
export function resolveBotPlayerNames(params: {
  player?: { latestNameRaw: string; latestName: string } | null;
  profile?: {
    preferredNameRaw: string | null;
    preferredNameClean: string | null;
  } | null;
  moderation?: {
    obscureName: boolean;
    displayNameOverride: string | null;
  } | null;
  steamPersonaName?: string | null;
  discordUsername?: string | null;
  slurRules: readonly SlurRuleLike[];
  slurAllowlist: readonly string[];
}): { displayName: string; escapedDisplayName: string; rconName: string } {
  const fallbackRaw =
    params.player?.latestNameRaw ??
    (params.steamPersonaName?.trim() ||
      params.discordUsername?.trim() ||
      "Player");
  const fallbackClean =
    params.player?.latestName ??
    (params.steamPersonaName?.trim() ||
      params.discordUsername?.trim() ||
      "Player");

  const resolved = resolvePublicPlayerName({
    rawName: fallbackRaw,
    cleanName: fallbackClean,
    preferredNameRaw: params.profile?.preferredNameRaw ?? null,
    preferredNameClean: params.profile?.preferredNameClean ?? null,
    moderation: params.moderation ?? null,
    slurRules: params.slurRules,
    slurAllowlist: params.slurAllowlist,
  });

  return {
    displayName: resolved.nameClean,
    escapedDisplayName: escapeDiscordMarkdown(resolved.nameClean),
    rconName: sanitizeRconAnnouncementName(resolved.nameClean),
  };
}

/**
 * Captures the appropriate Discord display name for an unranked pickup while
 * preventing guild-specific nicknames from leaking across global-scope channels.
 */
export function captureDiscordDisplayName(params: {
  scopeLabel: "global" | "private";
  username: string;
  globalName?: string | null;
  memberDisplayName?: string | null;
}): string {
  if (params.scopeLabel === "private") {
    return (
      params.memberDisplayName?.trim() ||
      params.globalName?.trim() ||
      params.username.trim() ||
      "Player"
    );
  }
  return params.globalName?.trim() || params.username.trim() || "Player";
}

export function sanitizeDiscordDisplayNameSync(
  rawName: string | null | undefined,
  slurCtx: {
    rules: readonly SlurRuleLike[];
    allowlist: readonly string[];
  },
): { displayName: string; escapedDisplayName: string } {
  const trimmed = rawName?.trim() || "Player";
  const resolved = resolvePublicPlayerName({
    rawName: trimmed,
    cleanName: trimmed,
    preferredNameRaw: null,
    preferredNameClean: null,
    moderation: null,
    slurRules: slurCtx.rules,
    slurAllowlist: slurCtx.allowlist,
  });
  return {
    displayName: resolved.nameClean,
    escapedDisplayName: escapeDiscordMarkdown(resolved.nameClean),
  };
}

export async function resolveSanitizedDiscordDisplayName(
  db: Database,
  rawName: string | null | undefined,
): Promise<{ displayName: string; escapedDisplayName: string }> {
  const slurCtx = await loadSlurContext(db);
  return sanitizeDiscordDisplayNameSync(rawName, slurCtx);
}

export async function resolvePlayerContexts(
  db: Database,
  steamIds: readonly string[],
  options: {
    region?: string;
    mapSlug?: string | null;
    discordUsernames?: ReadonlyMap<string, string | null>;
  } = {},
): Promise<Map<string, ResolvedPlayerContext>> {
  const uniqueIds = Array.from(new Set(steamIds.filter(Boolean)));
  const result = new Map<string, ResolvedPlayerContext>();
  if (uniqueIds.length === 0) {
    return result;
  }

  const mapFilterValues = options.mapSlug ? ["all", options.mapSlug] : ["all"];

  const [slurCtx, playerRows, summaryRows, profileRows, modRows, ratingRows] =
    await Promise.all([
      loadSlurContext(db),
      db
        .select({
          steamId: players.steamId,
          latestName: players.latestName,
          latestNameRaw: players.latestNameRaw,
        })
        .from(players)
        .where(inArray(players.steamId, uniqueIds)),
      db
        .select({
          steamId: steamPlayerSummaries.steamId,
          personaName: steamPlayerSummaries.personaName,
        })
        .from(steamPlayerSummaries)
        .where(inArray(steamPlayerSummaries.steamId, uniqueIds)),
      db
        .select({
          steamId: playerProfiles.steamId,
          preferredNameRaw: playerProfiles.preferredNameRaw,
          preferredNameClean: playerProfiles.preferredNameClean,
          defaultRegion: playerProfiles.defaultRegion,
        })
        .from(playerProfiles)
        .where(inArray(playerProfiles.steamId, uniqueIds)),
      db
        .select({
          steamId: playerModeration.steamId,
          obscureName: playerModeration.obscureName,
          displayNameOverride: playerModeration.displayNameOverride,
        })
        .from(playerModeration)
        .where(inArray(playerModeration.steamId, uniqueIds)),
      options.region
        ? db
            .select({
              steamId: playerRatings.steamId,
              mapName: playerRatings.mapName,
              displayRating: playerRatings.displayRating,
              isProvisional: playerRatings.isProvisional,
            })
            .from(playerRatings)
            .where(
              and(
                inArray(playerRatings.steamId, uniqueIds),
                eq(playerRatings.gametype, "duel"),
                eq(playerRatings.seasonId, "all-time"),
                eq(playerRatings.region, options.region),
                inArray(playerRatings.mapName, mapFilterValues),
              ),
            )
        : Promise.resolve([]),
    ]);

  const playerMap = new Map(playerRows.map((row) => [row.steamId, row]));
  const summaryMap = new Map(summaryRows.map((row) => [row.steamId, row]));
  const profileMap = new Map(profileRows.map((row) => [row.steamId, row]));
  const modMap = new Map(modRows.map((row) => [row.steamId, row]));

  const regionalRatingMap = new Map<
    string,
    { displayRating: number; isProvisional: boolean }
  >();
  const mapRatingMap = new Map<
    string,
    { displayRating: number; isProvisional: boolean }
  >();

  for (const row of ratingRows) {
    if (row.mapName === "all") {
      regionalRatingMap.set(row.steamId, {
        displayRating: row.displayRating,
        isProvisional: row.isProvisional,
      });
    } else if (options.mapSlug && row.mapName === options.mapSlug) {
      mapRatingMap.set(row.steamId, {
        displayRating: row.displayRating,
        isProvisional: row.isProvisional,
      });
    }
  }

  for (const steamId of uniqueIds) {
    const pRow = playerMap.get(steamId) ?? null;
    const sumRow = summaryMap.get(steamId) ?? null;
    const profRow = profileMap.get(steamId) ?? null;
    const mRow = modMap.get(steamId) ?? null;

    const names = resolveBotPlayerNames({
      player: pRow,
      profile: profRow,
      moderation: mRow,
      steamPersonaName: sumRow?.personaName ?? null,
      discordUsername: options.discordUsernames?.get(steamId) ?? null,
      slurRules: slurCtx.rules,
      slurAllowlist: slurCtx.allowlist,
    });

    const reg = regionalRatingMap.get(steamId);
    const mapR = mapRatingMap.get(steamId);

    result.set(steamId, {
      steamId,
      displayName: names.displayName,
      escapedDisplayName: names.escapedDisplayName,
      rconName: names.rconName,
      defaultRegion: profRow?.defaultRegion ?? null,
      regionalRating: reg?.displayRating ?? null,
      isProvisional: reg?.isProvisional ?? null,
      regionalBadge: formatRatingBadge(
        reg?.displayRating ?? null,
        reg?.isProvisional ?? null,
      ),
      mapRating: mapR?.displayRating ?? null,
      mapIsProvisional: mapR?.isProvisional ?? null,
      mapBadge: mapR
        ? formatRatingBadge(mapR.displayRating, mapR.isProvisional)
        : null,
    });
  }

  return result;
}

export type StaffAuthResult =
  | { ok: true; steamId: string; role: AdminRole }
  | { ok: false; error: string };

export async function resolveDiscordStaffActor(
  db: Database,
  discordUserId: string,
  ownerSteamIds: ReadonlySet<string>,
  requiredPermission: AdminPermission,
  now: Date = new Date(),
): Promise<StaffAuthResult> {
  const linkRows = await db
    .select({ steamId: discordLinks.steamId })
    .from(discordLinks)
    .where(eq(discordLinks.discordUserId, discordUserId))
    .limit(1);

  const link = linkRows[0];
  if (!link) {
    return {
      ok: false,
      error:
        "You must link your Warfork Ranked Steam account with `/link` before using staff commands.",
    };
  }

  if (await isSteamIdBanned(db, link.steamId, now)) {
    return {
      ok: false,
      error: "Your Warfork Ranked account is currently banned.",
    };
  }

  const adminRows = await db
    .select({
      role: adminUsers.role,
      isActive: adminUsers.isActive,
    })
    .from(adminUsers)
    .where(eq(adminUsers.steamId, link.steamId))
    .limit(1);

  const role = resolveEffectiveRole(link.steamId, adminRows[0], ownerSteamIds);
  if (!role || !hasPermission(role, requiredPermission)) {
    return {
      ok: false,
      error: `Missing required Warfork Ranked staff permission (\`${requiredPermission}\`).`,
    };
  }

  return { ok: true, steamId: link.steamId, role };
}

export function resolveMapThumbnailUrl(
  mapRow: Pick<GameMap, "slug" | "thumbnailR2Key">,
  env: Pick<BotEnv, "publicSiteUrl" | "r2PublicBaseUrl">,
): string {
  if (mapRow.thumbnailR2Key && env.r2PublicBaseUrl) {
    const cleanKey = mapRow.thumbnailR2Key.replace(/^\/+/, "");
    return `${env.r2PublicBaseUrl}/${cleanKey}`;
  }
  return `${env.publicSiteUrl}/maps/${mapRow.slug}.webp`;
}

/**
 * Returns enabled regions where `steamId` has played non-hidden, non-bot Duel
 * matches, ordered by match count DESC, most recent match DESC, region ASC.
 */
export async function resolvePlayerMostPlayedRegions(
  db: Pick<Database, "select">,
  steamId: string,
  enabledRegions: readonly RegionSlug[] = ENABLED_REGIONS,
): Promise<RegionSlug[]> {
  if (enabledRegions.length === 0) {
    return [];
  }

  const rows = await db
    .select({
      region: matches.region,
    })
    .from(matchParticipants)
    .innerJoin(matches, eq(matchParticipants.matchId, matches.id))
    .where(
      and(
        eq(matchParticipants.steamId, steamId),
        eq(matchParticipants.isBot, false),
        eq(matches.gametype, "duel"),
        eq(matches.isHidden, false),
        inArray(matches.region, [...enabledRegions]),
        sql`(${matches.unrankedReason} IS DISTINCT FROM 'bot_present' AND NOT EXISTS (SELECT 1 FROM match_participants bot_mp WHERE bot_mp.match_id = ${matches.id} AND bot_mp.is_bot = true))`,
      ),
    )
    .groupBy(matches.region)
    .orderBy(
      desc(sql`count(distinct ${matches.id})`),
      desc(sql`max(${matches.endedAt})`),
      asc(matches.region),
    );

  const out: RegionSlug[] = [];
  const seen = new Set<RegionSlug>();
  for (const row of rows) {
    const normalized = normalizeRegionSlug(row.region);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export interface PlayerRegionPreferences {
  playerDefaultRegion: RegionSlug | null;
  playerMostPlayedRegions: RegionSlug[];
}

/**
 * Resolves a player's profile `default_region` and (only when that default is
 * unset or unusable in the current channel) their most-played Duel regions.
 */
export async function resolvePlayerRegionPreferences(
  db: Pick<Database, "select">,
  steamId: string,
  options: {
    allowedRegions?: readonly string[] | null;
    enabledRegions?: readonly RegionSlug[];
  } = {},
): Promise<PlayerRegionPreferences> {
  const enabledList = options.enabledRegions ?? ENABLED_REGIONS;
  const enabledSet = new Set<RegionSlug>(enabledList);

  let allowedSet: Set<RegionSlug> | null = null;
  if (options.allowedRegions && options.allowedRegions.length > 0) {
    allowedSet = new Set<RegionSlug>();
    for (const rawAllowed of options.allowedRegions) {
      const normalized = normalizeRegionSlug(rawAllowed);
      if (normalized) {
        allowedSet.add(normalized);
      }
    }
  }

  const profileRows = await db
    .select({ defaultRegion: playerProfiles.defaultRegion })
    .from(playerProfiles)
    .where(eq(playerProfiles.steamId, steamId))
    .limit(1);

  const playerDefaultRegion = normalizeRegionSlug(
    profileRows[0]?.defaultRegion ?? null,
  );

  if (
    playerDefaultRegion &&
    enabledSet.has(playerDefaultRegion) &&
    (!allowedSet || allowedSet.has(playerDefaultRegion))
  ) {
    return {
      playerDefaultRegion,
      playerMostPlayedRegions: [],
    };
  }

  const playerMostPlayedRegions = await resolvePlayerMostPlayedRegions(
    db,
    steamId,
    enabledList,
  );

  return {
    playerDefaultRegion,
    playerMostPlayedRegions,
  };
}
