import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  ilike,
  inArray,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import {
  buildSteamAvatarUrl,
  buildTwitchUrl,
  buildYoutubeUrl,
  calculateLevelProgress,
  extractYoutubeSlurCheckText,
  isEnabledRegion,
  normalizeCountryCode,
  normalizeMapSlug,
  normalizeSteamAvatarHash,
  type EnabledRegionSlug,
  type XpAwardItem,
  type XpCategoryTotals,
} from "@warfork-ranked/shared";
import {
  competitions,
  matches,
  playerAliases,
  playerBans,
  playerProfiles,
  players,
  playerXp,
  xpEvents,
  type Database,
} from "@warfork-ranked/db";
import {
  escapeLikePattern,
  MIN_SEARCH_QUERY_LENGTH,
  sanitizeSearchQuery,
} from "../format.js";
import {
  loadPublicModerationContext,
  notActivelyBannedSql,
} from "./moderation.js";

export const MAX_XP_LEADERBOARD_SEARCH_CANDIDATES = 500;
export const XP_LEADERBOARD_CACHE_TTL_MS = 30_000;
export const MAX_XP_LEADERBOARD_CACHE_ENTRIES = 256;

interface XpLeaderboardCacheEntry {
  expiresAtMs: number;
  value: XpLeaderboardResult;
}

const xpLeaderboardCache = new Map<string, XpLeaderboardCacheEntry>();

export function clearXpLeaderboardCache(): void {
  xpLeaderboardCache.clear();
}

function getCachedXpLeaderboard(
  key: string,
  nowMs: number,
): XpLeaderboardResult | null {
  const entry = xpLeaderboardCache.get(key);
  if (!entry) {
    return null;
  }
  if (entry.expiresAtMs <= nowMs) {
    xpLeaderboardCache.delete(key);
    return null;
  }
  // Refresh LRU recency
  xpLeaderboardCache.delete(key);
  xpLeaderboardCache.set(key, entry);
  return entry.value;
}

function setCachedXpLeaderboard(
  key: string,
  value: XpLeaderboardResult,
  nowMs: number,
): void {
  if (xpLeaderboardCache.size >= MAX_XP_LEADERBOARD_CACHE_ENTRIES) {
    for (const [k, entry] of xpLeaderboardCache) {
      if (entry.expiresAtMs <= nowMs) {
        xpLeaderboardCache.delete(k);
      }
    }
    if (xpLeaderboardCache.size >= MAX_XP_LEADERBOARD_CACHE_ENTRIES) {
      const oldestKey = xpLeaderboardCache.keys().next().value;
      if (oldestKey !== undefined) {
        xpLeaderboardCache.delete(oldestKey);
      }
    }
  }
  xpLeaderboardCache.set(key, {
    expiresAtMs: nowMs + XP_LEADERBOARD_CACHE_TTL_MS,
    value,
  });
}

export interface XpLeaderboardQueryOptions {
  q?: string;
  limit?: number;
  offset?: number;
}

export interface XpLeaderboardEntry {
  rank: number;
  steamId: string;
  latestName: string;
  latestNameRaw: string;
  countryCode: string | null;
  steamAvatarHash: string | null;
  avatarUrl: string | null;
  twitchHandle: string | null;
  twitchUrl: string | null;
  youtubeUrl: string | null;
  defaultRegion: EnabledRegionSlug | null;
  level: number;
  totalXp: number;
  xpIntoLevel: number;
  xpToNextLevel: number;
  progressPct: number;
  matchesXpCount: number;
  lastXpAt: Date;
}

export interface XpLeaderboardResult {
  items: XpLeaderboardEntry[];
  total: number;
  q: string;
  limit: number;
  offset: number;
}

export interface PlayerXpRecentEvent {
  id: number;
  sourceType: "match" | "achievement" | "cup";
  eventKey: string;
  matchId: number | null;
  matchMapName: string | null;
  matchRegion: string | null;
  competitionId: number | null;
  competitionSlug: string | null;
  competitionTitle: string | null;
  achievementId: string | null;
  xpAmount: number;
  levelBefore: number;
  levelAfter: number;
  totalXpAfter: number;
  breakdown: XpAwardItem[];
  awardedAt: Date;
}

export interface PlayerXpProfile {
  level: number;
  totalXp: number;
  currentLevelXp: number;
  nextLevelXp: number;
  xpIntoLevel: number;
  xpToNextLevel: number;
  progressPct: number;
  globalRank: number | null;
  totalRankedPlayers: number;
  matchesXpCount: number;
  categoryTotals: XpCategoryTotals;
  recentEvents: PlayerXpRecentEvent[];
}

export interface MatchParticipantXpGain {
  totalXpGained: number;
  matchXpGained: number;
  achievementXpGained: number;
  levelBefore: number;
  levelAfter: number;
  leveledUp: boolean;
  breakdown: XpAwardItem[];
}

export async function getXpLeaderboard(
  db: Database,
  options: XpLeaderboardQueryOptions = {},
): Promise<XpLeaderboardResult> {
  const q = sanitizeSearchQuery(options.q);
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const offset = Math.min(10_000, Math.max(0, options.offset ?? 0));

  if (q.length > 0 && q.length < MIN_SEARCH_QUERY_LENGTH) {
    return {
      items: [],
      total: 0,
      q,
      limit,
      offset,
    };
  }

  const nowMs = Date.now();
  const cacheKey = JSON.stringify([q.toLowerCase(), limit, offset]);
  const cached = getCachedXpLeaderboard(cacheKey, nowMs);
  if (cached) {
    return cached;
  }

  const rankedSubquery = db
    .select({
      rank: sql<number>`row_number() over (order by ${playerXp.totalXp} desc, ${playerXp.lastXpAt} asc, ${playerXp.steamId} asc)::int`.as(
        "rank",
      ),
      steamId: playerXp.steamId,
      latestName: players.latestName,
      latestNameRaw: players.latestNameRaw,
      steamAvatarHash: players.steamAvatarHash,
      countryCode: sql<string | null>`CASE
        WHEN ${playerProfiles.countryCode} IS NOT NULL THEN ${playerProfiles.countryCode}
        WHEN coalesce(${playerProfiles.countryCodeOverridden}, false) THEN NULL
        ELSE ${players.countryCode}
      END`.as("country_code"),
      totalXp: playerXp.totalXp,
      level: playerXp.level,
      matchesXpCount: playerXp.matchesXpCount,
      lastXpAt: playerXp.lastXpAt,
    })
    .from(playerXp)
    .innerJoin(players, eq(playerXp.steamId, players.steamId))
    .leftJoin(playerProfiles, eq(playerXp.steamId, playerProfiles.steamId))
    .where(notActivelyBannedSql(playerXp.steamId))
    .as("ranked_xp_leaderboard");

  if (q.length > 0) {
    const searchModCtx = await loadPublicModerationContext(db, []);
    if (searchModCtx.isTextSlur(q)) {
      const emptyResult: XpLeaderboardResult = {
        items: [],
        total: 0,
        q,
        limit,
        offset,
      };
      setCachedXpLeaderboard(cacheKey, emptyResult, nowMs);
      return emptyResult;
    }

    const pattern = `%${escapeLikePattern(q)}%`;
    const obscuredOverrideMatchSql = sql`EXISTS (
      SELECT 1 FROM player_moderation pm
      WHERE pm.steam_id = ${rankedSubquery.steamId}
        AND pm.obscure_name = true
        AND COALESCE(NULLIF(btrim(pm.display_name_override), ''), '[Redacted]') ILIKE ${pattern}
    )`;
    const notObscuredSql = sql`NOT EXISTS (
      SELECT 1 FROM player_moderation pm
      WHERE pm.steam_id = ${rankedSubquery.steamId}
        AND pm.obscure_name = true
    )`;
    const preferredNameMatchSql = sql`EXISTS (
      SELECT 1 FROM player_profiles pp
      WHERE pp.steam_id = ${rankedSubquery.steamId}
        AND pp.preferred_name_clean ILIKE ${pattern}
    )`;
    const aliasMatchSql = sql`EXISTS (
      SELECT 1 FROM player_aliases pa
      WHERE pa.steam_id = ${rankedSubquery.steamId}
        AND pa.name ILIKE ${pattern}
    )`;

    const candidateRows = await db
      .select()
      .from(rankedSubquery)
      .where(
        or(
          ilike(rankedSubquery.steamId, pattern),
          obscuredOverrideMatchSql,
          and(
            notObscuredSql,
            or(
              ilike(rankedSubquery.latestName, pattern),
              preferredNameMatchSql,
              aliasMatchSql,
            ),
          ),
        ),
      )
      .orderBy(
        desc(rankedSubquery.totalXp),
        asc(rankedSubquery.lastXpAt),
        asc(rankedSubquery.steamId),
      )
      .limit(MAX_XP_LEADERBOARD_SEARCH_CANDIDATES);

    const steamIds = candidateRows.map((r) => r.steamId);
    const [modCtx, aliasRows] = await Promise.all([
      loadPublicModerationContext(db, steamIds),
      steamIds.length > 0
        ? db
            .select({
              steamId: playerAliases.steamId,
              name: playerAliases.name,
              nameRaw: playerAliases.nameRaw,
            })
            .from(playerAliases)
            .where(
              and(
                inArray(playerAliases.steamId, steamIds),
                ilike(playerAliases.name, pattern),
              ),
            )
        : Promise.resolve([]),
    ]);

    const aliasesBySteam = new Map<
      string,
      Array<{ name: string; nameRaw: string }>
    >();
    for (const a of aliasRows) {
      const list = aliasesBySteam.get(a.steamId) ?? [];
      list.push(a);
      aliasesBySteam.set(a.steamId, list);
    }

    const qLower = q.toLowerCase();
    const filtered: XpLeaderboardEntry[] = [];
    for (const row of candidateRows) {
      const matchesSteamId = row.steamId.toLowerCase().includes(qLower);
      const profile = modCtx.getProfile(row.steamId);
      const playerAliasList = aliasesBySteam.get(row.steamId) ?? [];

      const resolved = modCtx.resolveIdentityName(
        row.steamId,
        row.latestNameRaw,
        row.latestName,
      );
      const matchesDisplayName = resolved.nameClean
        .toLowerCase()
        .includes(qLower);

      const matchesIngestedLatest =
        !matchesSteamId &&
        !matchesDisplayName &&
        !resolved.isObscured &&
        row.latestName.toLowerCase().includes(qLower) &&
        !modCtx.isTextSlur(row.latestNameRaw) &&
        !modCtx.isTextSlur(row.latestName);

      let matchesVisibleAlias = false;
      if (
        !matchesSteamId &&
        !matchesDisplayName &&
        !matchesIngestedLatest &&
        !resolved.isObscured
      ) {
        for (const a of playerAliasList) {
          if (!a.name.toLowerCase().includes(qLower)) {
            continue;
          }
          if (modCtx.isTextSlur(a.nameRaw) || modCtx.isTextSlur(a.name)) {
            continue;
          }
          matchesVisibleAlias = true;
          break;
        }
      }

      if (
        matchesSteamId ||
        matchesDisplayName ||
        matchesIngestedLatest ||
        matchesVisibleAlias
      ) {
        const socialsSuppressed = modCtx.areSocialsSuppressed(row.steamId);
        const safeTwitchHandle =
          !socialsSuppressed &&
          profile?.twitchHandle &&
          !modCtx.isTextSlur(profile.twitchHandle)
            ? profile.twitchHandle
            : null;
        const safeYoutubeUrl =
          !socialsSuppressed &&
          profile?.youtubeUrl &&
          !modCtx.isTextSlur(extractYoutubeSlurCheckText(profile.youtubeUrl))
            ? buildYoutubeUrl(profile.youtubeUrl)
            : null;
        const profileDefaultRegion: EnabledRegionSlug | null =
          profile?.defaultRegion && isEnabledRegion(profile.defaultRegion)
            ? profile.defaultRegion
            : null;

        const safeAvatarHash = resolved.isObscured
          ? null
          : normalizeSteamAvatarHash(row.steamAvatarHash);
        const progress = calculateLevelProgress(Number(row.totalXp));

        filtered.push({
          rank: Number(row.rank),
          steamId: row.steamId,
          latestName: resolved.nameClean,
          latestNameRaw: resolved.nameRaw,
          countryCode: normalizeCountryCode(row.countryCode),
          steamAvatarHash: safeAvatarHash,
          avatarUrl: buildSteamAvatarUrl(safeAvatarHash, "md"),
          twitchHandle: safeTwitchHandle,
          twitchUrl: buildTwitchUrl(safeTwitchHandle),
          youtubeUrl: safeYoutubeUrl,
          defaultRegion: profileDefaultRegion,
          level: progress.level,
          totalXp: progress.totalXp,
          xpIntoLevel: progress.xpIntoLevel,
          xpToNextLevel: progress.xpToNextLevel,
          progressPct: progress.progressPct,
          matchesXpCount: Number(row.matchesXpCount),
          lastXpAt: row.lastXpAt,
        });
      }
    }

    const searchResult: XpLeaderboardResult = {
      items: filtered.slice(offset, offset + limit),
      total: filtered.length,
      q,
      limit,
      offset,
    };
    setCachedXpLeaderboard(cacheKey, searchResult, nowMs);
    return searchResult;
  }

  const [countRows, rows] = await Promise.all([
    db.select({ total: count() }).from(rankedSubquery),
    db
      .select()
      .from(rankedSubquery)
      .orderBy(
        desc(rankedSubquery.totalXp),
        asc(rankedSubquery.lastXpAt),
        asc(rankedSubquery.steamId),
      )
      .limit(limit)
      .offset(offset),
  ]);

  const total = Number(countRows[0]?.total ?? 0);
  const modCtx = await loadPublicModerationContext(
    db,
    rows.map((r) => r.steamId),
  );

  const items: XpLeaderboardEntry[] = rows.map((row) => {
    const resolved = modCtx.resolveIdentityName(
      row.steamId,
      row.latestNameRaw,
      row.latestName,
    );
    const profile = modCtx.getProfile(row.steamId);
    const socialsSuppressed = modCtx.areSocialsSuppressed(row.steamId);
    const safeTwitchHandle =
      !socialsSuppressed &&
      profile?.twitchHandle &&
      !modCtx.isTextSlur(profile.twitchHandle)
        ? profile.twitchHandle
        : null;
    const safeYoutubeUrl =
      !socialsSuppressed &&
      profile?.youtubeUrl &&
      !modCtx.isTextSlur(extractYoutubeSlurCheckText(profile.youtubeUrl))
        ? buildYoutubeUrl(profile.youtubeUrl)
        : null;
    const profileDefaultRegion: EnabledRegionSlug | null =
      profile?.defaultRegion && isEnabledRegion(profile.defaultRegion)
        ? profile.defaultRegion
        : null;

    const safeAvatarHash = resolved.isObscured
      ? null
      : normalizeSteamAvatarHash(row.steamAvatarHash);
    const progress = calculateLevelProgress(Number(row.totalXp));

    return {
      rank: Number(row.rank),
      steamId: row.steamId,
      latestName: resolved.nameClean,
      latestNameRaw: resolved.nameRaw,
      countryCode: normalizeCountryCode(row.countryCode),
      steamAvatarHash: safeAvatarHash,
      avatarUrl: buildSteamAvatarUrl(safeAvatarHash, "md"),
      twitchHandle: safeTwitchHandle,
      twitchUrl: buildTwitchUrl(safeTwitchHandle),
      youtubeUrl: safeYoutubeUrl,
      defaultRegion: profileDefaultRegion,
      level: progress.level,
      totalXp: progress.totalXp,
      xpIntoLevel: progress.xpIntoLevel,
      xpToNextLevel: progress.xpToNextLevel,
      progressPct: progress.progressPct,
      matchesXpCount: Number(row.matchesXpCount),
      lastXpAt: row.lastXpAt,
    };
  });

  const result: XpLeaderboardResult = {
    items,
    total,
    q,
    limit,
    offset,
  };
  setCachedXpLeaderboard(cacheKey, result, nowMs);
  return result;
}

export async function getPlayerXpProfile(
  db: Database,
  steamId: string,
  recentLimit = 10,
): Promise<PlayerXpProfile> {
  const trimmedSteamId = steamId.trim();
  const safeLimit = Math.min(50, Math.max(1, Math.floor(recentLimit)));

  const [xpRows, totalRankedRows, activeBanRows, eventRows] = await Promise.all(
    [
      db
        .select()
        .from(playerXp)
        .where(eq(playerXp.steamId, trimmedSteamId))
        .limit(1),
      db
        .select({ total: count() })
        .from(playerXp)
        .where(notActivelyBannedSql(playerXp.steamId)),
      db
        .select({ id: playerBans.id })
        .from(playerBans)
        .where(
          and(
            eq(playerBans.steamId, trimmedSteamId),
            isNull(playerBans.revokedAt),
            or(
              isNull(playerBans.expiresAt),
              sql`${playerBans.expiresAt} > NOW()`,
            ),
          ),
        )
        .limit(1),
      db
        .select({
          id: xpEvents.id,
          sourceType: xpEvents.sourceType,
          eventKey: xpEvents.eventKey,
          matchId: xpEvents.matchId,
          matchMapName: matches.mapName,
          matchRegion: matches.region,
          matchHidden: matches.isHidden,
          competitionId: xpEvents.competitionId,
          competitionSlug: competitions.slug,
          competitionTitle: competitions.title,
          competitionStatus: competitions.status,
          achievementId: xpEvents.achievementId,
          xpAmount: xpEvents.xpAmount,
          levelBefore: xpEvents.levelBefore,
          levelAfter: xpEvents.levelAfter,
          totalXpAfter: xpEvents.totalXpAfter,
          breakdownJson: xpEvents.breakdownJson,
          awardedAt: xpEvents.awardedAt,
        })
        .from(xpEvents)
        .leftJoin(matches, eq(xpEvents.matchId, matches.id))
        .leftJoin(competitions, eq(xpEvents.competitionId, competitions.id))
        .where(eq(xpEvents.steamId, trimmedSteamId))
        .orderBy(desc(xpEvents.awardedAt), desc(xpEvents.id))
        .limit(safeLimit),
    ],
  );

  const xpRow = xpRows[0] ?? null;
  const totalRankedPlayers = Number(totalRankedRows[0]?.total ?? 0);
  const isBanned = activeBanRows.length > 0;

  const recentEvents: PlayerXpRecentEvent[] = eventRows.map((row) => {
    const hideMatch = row.matchHidden === true;
    const hideComp = row.competitionStatus === "draft";
    return {
      id: row.id,
      sourceType:
        row.sourceType === "achievement" || row.sourceType === "cup"
          ? row.sourceType
          : "match",
      eventKey: row.eventKey,
      matchId: hideMatch ? null : row.matchId,
      matchMapName:
        hideMatch || !row.matchMapName ? null : normalizeMapSlug(row.matchMapName),
      matchRegion: hideMatch ? null : row.matchRegion,
      competitionId: hideComp ? null : row.competitionId,
      competitionSlug: hideComp ? null : row.competitionSlug,
      competitionTitle: hideComp ? null : row.competitionTitle,
      achievementId: row.achievementId,
      xpAmount: Number(row.xpAmount),
      levelBefore: Number(row.levelBefore),
      levelAfter: Number(row.levelAfter),
      totalXpAfter: Number(row.totalXpAfter),
      breakdown: Array.isArray(row.breakdownJson) ? row.breakdownJson : [],
      awardedAt: row.awardedAt,
    };
  });

  if (!xpRow) {
    const emptyProgress = calculateLevelProgress(0);
    return {
      ...emptyProgress,
      globalRank: null,
      totalRankedPlayers,
      matchesXpCount: 0,
      categoryTotals: {},
      recentEvents,
    };
  }

  let globalRank: number | null = null;
  if (!isBanned) {
    const aheadRows = await db
      .select({ ahead: count() })
      .from(playerXp)
      .where(
        and(
          notActivelyBannedSql(playerXp.steamId),
          or(
            gt(playerXp.totalXp, xpRow.totalXp),
            and(
              eq(playerXp.totalXp, xpRow.totalXp),
              lt(playerXp.lastXpAt, xpRow.lastXpAt),
            ),
            and(
              eq(playerXp.totalXp, xpRow.totalXp),
              eq(playerXp.lastXpAt, xpRow.lastXpAt),
              lt(playerXp.steamId, xpRow.steamId),
            ),
          ),
        ),
      );
    globalRank = Number(aheadRows[0]?.ahead ?? 0) + 1;
  }

  const progress = calculateLevelProgress(Number(xpRow.totalXp));

  return {
    ...progress,
    globalRank,
    totalRankedPlayers,
    matchesXpCount: Number(xpRow.matchesXpCount),
    categoryTotals:
      xpRow.categoryTotalsJson && typeof xpRow.categoryTotalsJson === "object"
        ? xpRow.categoryTotalsJson
        : {},
    recentEvents,
  };
}

export async function getMatchXpEvents(
  db: Database,
  matchId: number,
): Promise<Map<string, MatchParticipantXpGain>> {
  const result = new Map<string, MatchParticipantXpGain>();
  if (!Number.isInteger(matchId) || matchId <= 0) {
    return result;
  }

  const rows = await db
    .select({
      id: xpEvents.id,
      steamId: xpEvents.steamId,
      sourceType: xpEvents.sourceType,
      xpAmount: xpEvents.xpAmount,
      levelBefore: xpEvents.levelBefore,
      levelAfter: xpEvents.levelAfter,
      breakdownJson: xpEvents.breakdownJson,
    })
    .from(xpEvents)
    .where(eq(xpEvents.matchId, matchId))
    .orderBy(asc(xpEvents.id));

  for (const row of rows) {
    const amount = Number(row.xpAmount);
    const items = Array.isArray(row.breakdownJson) ? row.breakdownJson : [];
    const existing = result.get(row.steamId);
    if (!existing) {
      result.set(row.steamId, {
        totalXpGained: amount,
        matchXpGained: row.sourceType === "match" ? amount : 0,
        achievementXpGained: row.sourceType === "achievement" ? amount : 0,
        levelBefore: Number(row.levelBefore),
        levelAfter: Number(row.levelAfter),
        leveledUp: Number(row.levelAfter) > Number(row.levelBefore),
        breakdown: [...items],
      });
    } else {
      existing.totalXpGained += amount;
      if (row.sourceType === "match") {
        existing.matchXpGained += amount;
      } else if (row.sourceType === "achievement") {
        existing.achievementXpGained += amount;
      }
      existing.levelAfter = Number(row.levelAfter);
      existing.leveledUp = existing.levelAfter > existing.levelBefore;
      existing.breakdown.push(...items);
    }
  }

  return result;
}
