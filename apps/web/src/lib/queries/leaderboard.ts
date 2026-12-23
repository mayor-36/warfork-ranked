import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import {
  ALL_MAPS_SCOPE,
  buildTwitchUrl,
  DEFAULT_REGION,
  extractYoutubeSlurCheckText,
  getProvisionalMatchThreshold,
  isEnabledRegion,
  normalizeCountryCode,
  normalizeMapSlug,
  REDACTED_NAME,
  type EnabledRegionSlug,
} from "@warfork-ranked/shared";
import {
  playerAliases,
  playerProfiles,
  playerRatings,
  players,
  type Database,
} from "@warfork-ranked/db";
import { sanitizeSearchQuery } from "../format.js";
import {
  loadPublicModerationContext,
  notActivelyBannedSql,
} from "./moderation.js";

export const DEFAULT_GAMETYPE = "duel";
export const DEFAULT_SEASON_ID = "all-time";

export interface LeaderboardQueryOptions {
  gametype?: string;
  seasonId?: string;
  region?: string;
  map?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface LeaderboardEntry {
  rank: number;
  steamId: string;
  latestName: string;
  latestNameRaw: string;
  countryCode: string | null;
  twitchHandle: string | null;
  twitchUrl: string | null;
  youtubeUrl: string | null;
  defaultRegion: EnabledRegionSlug | null;
  region: string;
  map: string;
  displayRating: number;
  peakDisplayRating: number;
  mu: number;
  sigma: number;
  ordinal: number;
  matchesPlayed: number;
  wins: number;
  losses: number;
  draws: number;
  winRate: number;
  isProvisional: boolean;
  lastMatchAt: Date;
}

export interface LeaderboardResult {
  items: LeaderboardEntry[];
  total: number;
  gametype: string;
  seasonId: string;
  region: EnabledRegionSlug;
  map: string;
  provisionalThreshold: number;
  q: string;
  limit: number;
  offset: number;
}

export async function getLeaderboard(
  db: Database,
  options: LeaderboardQueryOptions = {},
): Promise<LeaderboardResult> {
  const gametype = options.gametype?.trim().toLowerCase() || DEFAULT_GAMETYPE;
  const seasonId = options.seasonId?.trim() || DEFAULT_SEASON_ID;
  const rawRegion = options.region?.trim().toLowerCase();
  if (rawRegion && !isEnabledRegion(rawRegion)) {
    throw new Error(`Invalid region "${options.region}"`);
  }
  const region: EnabledRegionSlug =
    rawRegion && isEnabledRegion(rawRegion) ? rawRegion : DEFAULT_REGION;
  const mapScope = normalizeMapSlug(options.map) || ALL_MAPS_SCOPE;
  const provisionalThreshold = getProvisionalMatchThreshold(mapScope);
  const q = sanitizeSearchQuery(options.q);
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const offset = Math.min(10_000, Math.max(0, options.offset ?? 0));

  const baseConditions = [
    eq(playerRatings.gametype, gametype),
    eq(playerRatings.seasonId, seasonId),
    eq(playerRatings.region, region),
    eq(playerRatings.mapName, mapScope),
    notActivelyBannedSql(playerRatings.steamId),
  ];

  const rankedSubquery = db
    .select({
      rank: sql<number>`row_number() over (order by ${playerRatings.displayRating} desc, ${playerRatings.wins} desc, ${playerRatings.steamId} asc)::int`.as(
        "rank",
      ),
      steamId: playerRatings.steamId,
      latestName: players.latestName,
      latestNameRaw: players.latestNameRaw,
      countryCode: sql<string | null>`coalesce(${playerProfiles.countryCode}, ${players.countryCode})`.as(
        "country_code",
      ),
      region: playerRatings.region,
      map: playerRatings.mapName,
      displayRating: playerRatings.displayRating,
      peakDisplayRating: playerRatings.peakDisplayRating,
      mu: playerRatings.mu,
      sigma: playerRatings.sigma,
      ordinal: playerRatings.ordinal,
      matchesPlayed: playerRatings.matchesPlayed,
      wins: playerRatings.wins,
      losses: playerRatings.losses,
      draws: playerRatings.draws,
      isProvisional: playerRatings.isProvisional,
      lastMatchAt: playerRatings.lastMatchAt,
    })
    .from(playerRatings)
    .innerJoin(players, eq(playerRatings.steamId, players.steamId))
    .leftJoin(playerProfiles, eq(playerRatings.steamId, playerProfiles.steamId))
    .where(and(...baseConditions))
    .as("ranked_leaderboard");

  if (q.length > 0) {
    // Search privacy: never match against obscured original names/aliases or slur-redacted names/aliases.
    const allRows = await db
      .select()
      .from(rankedSubquery)
      .orderBy(asc(rankedSubquery.rank));

    const steamIds = allRows.map((r) => r.steamId);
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
            .where(inArray(playerAliases.steamId, steamIds))
        : Promise.resolve([]),
    ]);

    const aliasesBySteam = new Map<string, Array<{ name: string; nameRaw: string }>>();
    for (const a of aliasRows) {
      const list = aliasesBySteam.get(a.steamId) ?? [];
      list.push(a);
      aliasesBySteam.set(a.steamId, list);
    }

    const qLower = q.toLowerCase();
    const qCouldMatchRedacted = REDACTED_NAME.toLowerCase().includes(qLower);
    const filtered: LeaderboardEntry[] = [];
    for (const row of allRows) {
      const matchesSteamId = row.steamId.toLowerCase().includes(qLower);
      const profile = modCtx.getProfile(row.steamId);
      const isObscured = modCtx.isNameObscured(row.steamId);
      const playerAliasList = aliasesBySteam.get(row.steamId) ?? [];

      // Cheap pre-filter before running expensive NFKD/homoglyph slur checks on non-matching rows
      const rawCandidateHit =
        matchesSteamId ||
        isObscured ||
        qCouldMatchRedacted ||
        (profile?.preferredNameClean?.toLowerCase().includes(qLower) ?? false) ||
        row.latestName.toLowerCase().includes(qLower) ||
        playerAliasList.some((a) => a.name.toLowerCase().includes(qLower));

      if (!rawCandidateHit) {
        continue;
      }

      const resolved = modCtx.resolveIdentityName(
        row.steamId,
        row.latestNameRaw,
        row.latestName,
      );
      const matchesDisplayName = resolved.nameClean.toLowerCase().includes(qLower);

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
            ? profile.youtubeUrl
            : null;
        const profileDefaultRegion: EnabledRegionSlug | null =
          profile?.defaultRegion && isEnabledRegion(profile.defaultRegion)
            ? profile.defaultRegion
            : null;

        filtered.push({
          rank: Number(row.rank),
          steamId: row.steamId,
          latestName: resolved.nameClean,
          latestNameRaw: resolved.nameRaw,
          countryCode: normalizeCountryCode(row.countryCode),
          twitchHandle: safeTwitchHandle,
          twitchUrl: buildTwitchUrl(safeTwitchHandle),
          youtubeUrl: safeYoutubeUrl,
          defaultRegion: profileDefaultRegion,
          region: row.region,
          map: row.map,
          displayRating: row.displayRating,
          peakDisplayRating: row.peakDisplayRating,
          mu: row.mu,
          sigma: row.sigma,
          ordinal: row.ordinal,
          matchesPlayed: row.matchesPlayed,
          wins: row.wins,
          losses: row.losses,
          draws: row.draws,
          winRate: row.matchesPlayed > 0 ? row.wins / row.matchesPlayed : 0,
          isProvisional: row.isProvisional,
          lastMatchAt: row.lastMatchAt,
        });
      }
    }

    return {
      items: filtered.slice(offset, offset + limit),
      total: filtered.length,
      gametype,
      seasonId,
      region,
      map: mapScope,
      provisionalThreshold,
      q,
      limit,
      offset,
    };
  }

  const [countRows, rows] = await Promise.all([
    db.select({ total: count() }).from(rankedSubquery),
    db
      .select()
      .from(rankedSubquery)
      .orderBy(asc(rankedSubquery.rank))
      .limit(limit)
      .offset(offset),
  ]);

  const total = Number(countRows[0]?.total ?? 0);
  const modCtx = await loadPublicModerationContext(
    db,
    rows.map((r) => r.steamId),
  );

  const items: LeaderboardEntry[] = rows.map((row) => {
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
        ? profile.youtubeUrl
        : null;
    const profileDefaultRegion: EnabledRegionSlug | null =
      profile?.defaultRegion && isEnabledRegion(profile.defaultRegion)
        ? profile.defaultRegion
        : null;

    return {
      rank: Number(row.rank),
      steamId: row.steamId,
      latestName: resolved.nameClean,
      latestNameRaw: resolved.nameRaw,
      countryCode: normalizeCountryCode(row.countryCode),
      twitchHandle: safeTwitchHandle,
      twitchUrl: buildTwitchUrl(safeTwitchHandle),
      youtubeUrl: safeYoutubeUrl,
      defaultRegion: profileDefaultRegion,
      region: row.region,
      map: row.map,
      displayRating: row.displayRating,
      peakDisplayRating: row.peakDisplayRating,
      mu: row.mu,
      sigma: row.sigma,
      ordinal: row.ordinal,
      matchesPlayed: row.matchesPlayed,
      wins: row.wins,
      losses: row.losses,
      draws: row.draws,
      winRate: row.matchesPlayed > 0 ? row.wins / row.matchesPlayed : 0,
      isProvisional: row.isProvisional,
      lastMatchAt: row.lastMatchAt,
    };
  });

  return {
    items,
    total,
    gametype,
    seasonId,
    region,
    map: mapScope,
    provisionalThreshold,
    q,
    limit,
    offset,
  };
}
