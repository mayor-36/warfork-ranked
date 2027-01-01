import { and, asc, count, desc, eq, ilike, inArray, ne, sql, type SQL } from "drizzle-orm";
import {
  matches,
  matchParticipants,
  playerAccountLinks,
  playerAliases,
  playerProfiles,
  playerRatings,
  players,
  ratingHistory,
  type Database,
} from "@warfork-ranked/db";
import {
  ALL_MAPS_SCOPE,
  buildSteamAvatarUrl,
  buildTwitchUrl,
  buildYoutubeUrl,
  calculateAccuracy,
  DEFAULT_REGION,
  extractYoutubeSlurCheckText,
  getProvisionalMatchThreshold,
  isEnabledRegion,
  isValidSteamId64,
  normalizeMapSlug,
  normalizeSteamAvatarHash,
  resolveEffectiveCountryCode,
  WEAPONS_ORDERED,
  type EnabledRegionSlug,
  type WeaponKey,
} from "@warfork-ranked/shared";
import { alias } from "drizzle-orm/pg-core";
import {
  resolvePublicDemoMetadata,
  type DemoPrivacyParticipant,
} from "../demoPrivacy.js";
import { escapeLikePattern, sanitizeSearchQuery } from "../format.js";
import { DEFAULT_GAMETYPE, DEFAULT_SEASON_ID } from "./leaderboard.js";
import {
  getRegisteredMapsForGametype,
  type RegisteredMapOption,
} from "./maps.js";
import { notBotMatchCondition } from "./matches.js";
import {
  getPlayerAchievements,
  type PlayerAchievementsSummary,
} from "./achievements.js";
import { loadPublicModerationContext } from "./moderation.js";
import { getPlayerXpProfile, type PlayerXpProfile } from "./xp.js";

export interface PlayerRegionalRating {
  region: string;
  gametype: string;
  seasonId: string;
  mu: number;
  sigma: number;
  ordinal: number;
  displayRating: number;
  peakDisplayRating: number;
  matchesPlayed: number;
  wins: number;
  losses: number;
  draws: number;
  winRate: number;
  isProvisional: boolean;
  lastMatchAt: Date;
}

export interface PlayerMapRating extends PlayerRegionalRating {
  mapName: string;
}

export interface PlayerRatingPoint {
  id: number;
  matchId: number;
  region: string;
  mapName: string;
  displayBefore: number;
  displayAfter: number;
  displayDelta: number;
  muAfter: number;
  sigmaAfter: number;
  recordedAt: Date;
}

export interface PlayerMapStat {
  mapName: string;
  matchesPlayed: number;
  wins: number;
  losses: number;
  draws: number;
  winRate: number;
  isRegistered: boolean;
  rating: PlayerMapRating | null;
}

export interface PlayerWeaponAggregate {
  key: WeaponKey;
  shortLabel: string;
  name: string;
  shots: number;
  hits: number;
  damage: number;
  accuracy: number;
}

export interface PlayerMatchHistoryItem {
  matchId: number;
  region: string;
  mapName: string;
  endedAt: Date;
  durationSeconds: number;
  overtimeSeconds: number;
  forfeit: boolean;
  isRanked: boolean;
  unrankedReason: string | null;
  demoFilename: string | null;
  demoR2Key: string | null;
  demoUrl: string | null;
  outcome: "win" | "loss" | "draw";
  playerScore: number;
  opponentScore: number | null;
  opponent: {
    steamId: string | null;
    nameClean: string;
    nameRaw: string;
    isBot: boolean;
    profileHidden: boolean;
  } | null;
  ratingDelta: {
    region: string;
    displayBefore: number;
    displayAfter: number;
    displayDelta: number;
  } | null;
}

export interface PlayerProfile {
  player: {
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
    firstSeenAt: Date;
    lastSeenAt: Date;
  };
  isBanned: boolean;
  banExpiresAt: string | null;
  activeRegion: string;
  activeMap: string;
  provisionalThreshold: number;
  activeRating: PlayerRegionalRating | null;
  regionalRatings: PlayerRegionalRating[];
  mapRatings: PlayerMapRating[];
  registeredMaps: RegisteredMapOption[];
  ratingHistory: PlayerRatingPoint[];
  mapStats: PlayerMapStat[];
  weaponStats: PlayerWeaponAggregate[];
  achievements: PlayerAchievementsSummary;
  xp: PlayerXpProfile;
  aliases: {
    name: string;
    nameRaw: string;
    firstUsedAt: Date;
    lastUsedAt: Date;
  }[];
  linkedAccounts: {
    steamId: string;
    lastName: string | null;
    linkedAt: Date;
  }[];
  matches: {
    items: PlayerMatchHistoryItem[];
    total: number;
    limit: number;
    offset: number;
  };
}

export interface PlayerProfileOptions {
  gametype?: string;
  seasonId?: string;
  region?: string;
  map?: string;
  matchLimit?: number;
  matchOffset?: number;
}

/**
 * Resolves a merged alt/smurf SteamID64 to its canonical primary SteamID64.
 * Returns `null` if the SteamID is not linked as an alt.
 */
export async function resolveCanonicalSteamId(
  db: Database,
  steamId: string,
): Promise<string | null> {
  const trimmed = steamId.trim();
  if (!isValidSteamId64(trimmed)) {
    return null;
  }

  const rows = await db
    .select({ primarySteamId: playerAccountLinks.primarySteamId })
    .from(playerAccountLinks)
    .where(eq(playerAccountLinks.altSteamId, trimmed))
    .limit(1);

  return rows[0]?.primarySteamId ?? null;
}

export async function getPlayerProfile(
  db: Database,
  steamId: string,
  options: PlayerProfileOptions = {},
): Promise<PlayerProfile | null> {
  const trimmedSteamId = steamId.trim();
  if (!isValidSteamId64(trimmedSteamId)) {
    return null;
  }

  const gametype = options.gametype?.trim().toLowerCase() || DEFAULT_GAMETYPE;
  const seasonId = options.seasonId?.trim() || DEFAULT_SEASON_ID;
  const requestedRegion = options.region?.trim().toLowerCase() ?? "";
  const requestedMap = normalizeMapSlug(options.map);
  const matchLimit = Math.min(100, Math.max(1, options.matchLimit ?? 15));
  const matchOffset = Math.min(10_000, Math.max(0, options.matchOffset ?? 0));

  const [playerRows, selfModCtx] = await Promise.all([
    db
      .select()
      .from(players)
      .where(eq(players.steamId, trimmedSteamId))
      .limit(1),
    loadPublicModerationContext(db, [trimmedSteamId]),
  ]);

  const playerRow = playerRows[0];
  if (!playerRow) {
    return null;
  }

  const activeBan = selfModCtx.getActiveBan(trimmedSteamId);
  if (activeBan?.hideProfile) {
    return null;
  }

  const weaponSelect: Record<string, SQL<number>> = {};
  for (const w of WEAPONS_ORDERED) {
    const k = w.key;
    weaponSelect[`${k}_shots`] = sql<number>`coalesce(sum(case when (${matchParticipants.weaponsJson}->${k}->>'shots') ~ '^[0-9]+$' then (${matchParticipants.weaponsJson}->${k}->>'shots')::bigint else 0 end), 0)::double precision`;
    weaponSelect[`${k}_hits`] = sql<number>`coalesce(sum(case when (${matchParticipants.weaponsJson}->${k}->>'hits') ~ '^[0-9]+$' then (${matchParticipants.weaponsJson}->${k}->>'hits')::bigint else 0 end), 0)::double precision`;
    weaponSelect[`${k}_damage`] = sql<number>`coalesce(sum(case when (${matchParticipants.weaponsJson}->${k}->>'damage') ~ '^[0-9]+$' then (${matchParticipants.weaponsJson}->${k}->>'damage')::bigint else 0 end), 0)::double precision`;
  }

  const [ratingRows, registeredMaps, aliasRows, linkedAccountRows, weaponAggRows] =
    await Promise.all([
      db
        .select()
        .from(playerRatings)
        .where(
          and(
            eq(playerRatings.steamId, trimmedSteamId),
            eq(playerRatings.gametype, gametype),
            eq(playerRatings.seasonId, seasonId),
            eq(playerRatings.mapName, ALL_MAPS_SCOPE),
          ),
        )
        .orderBy(
          desc(playerRatings.matchesPlayed),
          desc(playerRatings.lastMatchAt),
          asc(playerRatings.region),
        ),
      getRegisteredMapsForGametype(db, gametype),
      db
        .select({
          name: playerAliases.name,
          nameRaw: playerAliases.nameRaw,
          firstUsedAt: playerAliases.firstUsedAt,
          lastUsedAt: playerAliases.lastUsedAt,
        })
        .from(playerAliases)
        .where(eq(playerAliases.steamId, trimmedSteamId))
        .orderBy(desc(playerAliases.lastUsedAt))
        .limit(50),
      db
        .select({
          altSteamId: playerAccountLinks.altSteamId,
          altLastName: playerAccountLinks.altLastName,
          linkedAt: playerAccountLinks.linkedAt,
        })
        .from(playerAccountLinks)
        .where(eq(playerAccountLinks.primarySteamId, trimmedSteamId))
        .orderBy(desc(playerAccountLinks.linkedAt))
        .limit(50),
      db
        .select(weaponSelect)
        .from(matchParticipants)
        .innerJoin(matches, eq(matchParticipants.matchId, matches.id))
        .where(
          and(
            eq(matchParticipants.steamId, trimmedSteamId),
            eq(matches.gametype, gametype),
            eq(matches.isHidden, false),
            notBotMatchCondition(),
          ),
        ),
    ]);

  const regionalRatings: PlayerRegionalRating[] = ratingRows.map((row) => ({
    region: row.region,
    gametype: row.gametype,
    seasonId: row.seasonId,
    mu: row.mu,
    sigma: row.sigma,
    ordinal: row.ordinal,
    displayRating: row.displayRating,
    peakDisplayRating: row.peakDisplayRating,
    matchesPlayed: row.matchesPlayed,
    wins: row.wins,
    losses: row.losses,
    draws: row.draws,
    winRate: row.matchesPlayed > 0 ? row.wins / row.matchesPlayed : 0,
    isProvisional: row.isProvisional,
    lastMatchAt: row.lastMatchAt,
  }));

  const selfProfile = selfModCtx.getProfile(trimmedSteamId);
  const profileDefaultRegion: EnabledRegionSlug | null =
    selfProfile?.defaultRegion && isEnabledRegion(selfProfile.defaultRegion)
      ? selfProfile.defaultRegion
      : null;

  const activeRegion: string =
    requestedRegion.length > 0 && isEnabledRegion(requestedRegion)
      ? requestedRegion
      : (profileDefaultRegion ?? regionalRatings[0]?.region ?? DEFAULT_REGION);

  const registeredMapSet = new Set(registeredMaps.map((m) => m.slug));
  const activeMap: string =
    requestedMap.length > 0 && registeredMapSet.has(requestedMap)
      ? requestedMap
      : ALL_MAPS_SCOPE;
  const provisionalThreshold = getProvisionalMatchThreshold(activeMap);

  const matchHistoryWhere =
    activeMap === ALL_MAPS_SCOPE
      ? and(
          eq(matchParticipants.steamId, trimmedSteamId),
          eq(matches.gametype, gametype),
          eq(matches.region, activeRegion),
          eq(matches.isHidden, false),
          notBotMatchCondition(),
        )
      : and(
          eq(matchParticipants.steamId, trimmedSteamId),
          eq(matches.gametype, gametype),
          eq(matches.region, activeRegion),
          eq(matches.mapName, activeMap),
          eq(matches.isHidden, false),
          notBotMatchCondition(),
        );

  const [
    mapRatingRows,
    mapAggRows,
    historyRowsDesc,
    totalMatchRows,
    pageParticipations,
    achievements,
    xp,
  ] = await Promise.all([
    db
      .select()
      .from(playerRatings)
      .where(
        and(
          eq(playerRatings.steamId, trimmedSteamId),
          eq(playerRatings.gametype, gametype),
          eq(playerRatings.seasonId, seasonId),
          eq(playerRatings.region, activeRegion),
          ne(playerRatings.mapName, ALL_MAPS_SCOPE),
        ),
      )
      .orderBy(
        desc(playerRatings.matchesPlayed),
        desc(playerRatings.displayRating),
        asc(playerRatings.mapName),
      ),
    db
      .select({
        mapName: matches.mapName,
        matchesPlayed: count(),
        wins: sql<number>`coalesce(sum(case when ${matches.winnerTeam} = ${matchParticipants.teamIndex} then 1 else 0 end), 0)::int`,
        losses: sql<number>`coalesce(sum(case when ${matches.winnerTeam} is not null and ${matches.winnerTeam} <> ${matchParticipants.teamIndex} then 1 else 0 end), 0)::int`,
        draws: sql<number>`coalesce(sum(case when ${matches.winnerTeam} is null then 1 else 0 end), 0)::int`,
      })
      .from(matchParticipants)
      .innerJoin(matches, eq(matchParticipants.matchId, matches.id))
      .where(
        and(
          eq(matchParticipants.steamId, trimmedSteamId),
          eq(matches.gametype, gametype),
          eq(matches.region, activeRegion),
          eq(matches.isRanked, true),
          eq(matches.isHidden, false),
          notBotMatchCondition(),
        ),
      )
      .groupBy(matches.mapName),
      db
        .select({
          id: ratingHistory.id,
          matchId: ratingHistory.matchId,
          region: ratingHistory.region,
          mapName: matches.mapName,
          displayBefore: ratingHistory.displayBefore,
          displayAfter: ratingHistory.displayAfter,
          displayDelta: ratingHistory.displayDelta,
          muAfter: ratingHistory.muAfter,
          sigmaAfter: ratingHistory.sigmaAfter,
          recordedAt: ratingHistory.recordedAt,
        })
        .from(ratingHistory)
        .innerJoin(matches, eq(ratingHistory.matchId, matches.id))
        .where(
          and(
            eq(ratingHistory.steamId, trimmedSteamId),
            eq(ratingHistory.gametype, gametype),
            eq(ratingHistory.seasonId, seasonId),
            eq(ratingHistory.region, activeRegion),
            eq(ratingHistory.mapName, activeMap),
            eq(matches.isHidden, false),
          ),
        )
        .orderBy(desc(ratingHistory.recordedAt), desc(ratingHistory.id))
        .limit(500),
      db
        .select({ total: count() })
        .from(matchParticipants)
        .innerJoin(matches, eq(matchParticipants.matchId, matches.id))
        .where(matchHistoryWhere),
      db
        .select({
          matchId: matches.id,
          matchUuid: matches.matchUuid,
          region: matches.region,
          gametype: matches.gametype,
          mapName: matches.mapName,
          startedAt: matches.startedAt,
          endedAt: matches.endedAt,
          durationSeconds: matches.durationSeconds,
          overtimeSeconds: matches.overtimeSeconds,
          forfeit: matches.forfeit,
          winnerTeam: matches.winnerTeam,
          isRanked: matches.isRanked,
          unrankedReason: matches.unrankedReason,
          demoFilename: matches.demoFilename,
          demoR2Key: matches.demoR2Key,
          teamIndex: matchParticipants.teamIndex,
          nameRaw: matchParticipants.nameRaw,
          nameClean: matchParticipants.nameClean,
          score: matchParticipants.score,
        })
        .from(matchParticipants)
        .innerJoin(matches, eq(matchParticipants.matchId, matches.id))
        .where(matchHistoryWhere)
        .orderBy(desc(matches.endedAt), desc(matches.id))
        .limit(matchLimit)
        .offset(matchOffset),
      getPlayerAchievements(db, trimmedSteamId),
      getPlayerXpProfile(db, trimmedSteamId, 10),
    ]);

  const historyRows = [...historyRowsDesc].reverse();

  const mapRatings: PlayerMapRating[] = mapRatingRows
    .map((row) => ({
      mapName: normalizeMapSlug(row.mapName),
      region: row.region,
      gametype: row.gametype,
      seasonId: row.seasonId,
      mu: row.mu,
      sigma: row.sigma,
      ordinal: row.ordinal,
      displayRating: row.displayRating,
      peakDisplayRating: row.peakDisplayRating,
      matchesPlayed: row.matchesPlayed,
      wins: row.wins,
      losses: row.losses,
      draws: row.draws,
      winRate: row.matchesPlayed > 0 ? row.wins / row.matchesPlayed : 0,
      isProvisional: row.isProvisional,
      lastMatchAt: row.lastMatchAt,
    }))
    .filter((r) => registeredMapSet.has(r.mapName));

  const mapRatingBySlug = new Map<string, PlayerMapRating>();
  for (const mr of mapRatings) {
    mapRatingBySlug.set(mr.mapName, mr);
  }

  const activeRating =
    activeMap === ALL_MAPS_SCOPE
      ? (regionalRatings.find((r) => r.region === activeRegion) ?? null)
      : (mapRatingBySlug.get(activeMap) ?? null);

  // Aggregate per-map stats from SQL GROUP BY
  const mapMap = new Map<
    string,
    { matchesPlayed: number; wins: number; losses: number; draws: number }
  >();
  for (const row of mapAggRows) {
    const normalizedRowMap = normalizeMapSlug(row.mapName);
    const prev = mapMap.get(normalizedRowMap) ?? {
      matchesPlayed: 0,
      wins: 0,
      losses: 0,
      draws: 0,
    };
    prev.matchesPlayed += Number(row.matchesPlayed);
    prev.wins += Number(row.wins);
    prev.losses += Number(row.losses);
    prev.draws += Number(row.draws);
    mapMap.set(normalizedRowMap, prev);
  }

  for (const mr of mapRatings) {
    if (!mapMap.has(mr.mapName)) {
      mapMap.set(mr.mapName, {
        matchesPlayed: mr.matchesPlayed,
        wins: mr.wins,
        losses: mr.losses,
        draws: mr.draws,
      });
    }
  }

  const mapStats: PlayerMapStat[] = [...mapMap.entries()]
    .map(([mapName, stats]) => ({
      mapName,
      matchesPlayed: stats.matchesPlayed,
      wins: stats.wins,
      losses: stats.losses,
      draws: stats.draws,
      winRate: stats.matchesPlayed > 0 ? stats.wins / stats.matchesPlayed : 0,
      isRegistered: registeredMapSet.has(mapName),
      rating: mapRatingBySlug.get(mapName) ?? null,
    }))
    .sort(
      (a, b) =>
        b.matchesPlayed - a.matchesPlayed ||
        a.mapName.localeCompare(b.mapName, undefined, { numeric: true }),
    );

  const weaponAggRow = (weaponAggRows[0] ?? {}) as Record<string, number>;
  const weaponStats: PlayerWeaponAggregate[] = WEAPONS_ORDERED.map((w) => {
    const shots = Number(weaponAggRow[`${w.key}_shots`] ?? 0);
    const hits = Number(weaponAggRow[`${w.key}_hits`] ?? 0);
    const damage = Number(weaponAggRow[`${w.key}_damage`] ?? 0);
    return {
      key: w.key,
      shortLabel: w.shortLabel,
      name: w.name,
      shots,
      hits,
      damage,
      accuracy: calculateAccuracy(hits, shots),
    };
  });

  const totalMatches = Number(totalMatchRows[0]?.total ?? 0);
  const pageMatchIds = pageParticipations.map((p) => p.matchId);

  const historyConditions = [
    eq(ratingHistory.steamId, trimmedSteamId),
    eq(ratingHistory.gametype, gametype),
    eq(ratingHistory.seasonId, seasonId),
    eq(ratingHistory.region, activeRegion),
    eq(ratingHistory.mapName, activeMap),
    inArray(ratingHistory.matchId, pageMatchIds),
  ];

  const [opponentRows, pageHistoryRows] =
    pageMatchIds.length > 0
      ? await Promise.all([
          db
            .select({
              matchId: matchParticipants.matchId,
              steamId: matchParticipants.steamId,
              teamIndex: matchParticipants.teamIndex,
              nameClean: matchParticipants.nameClean,
              nameRaw: matchParticipants.nameRaw,
              isBot: matchParticipants.isBot,
              score: matchParticipants.score,
            })
            .from(matchParticipants)
            .where(inArray(matchParticipants.matchId, pageMatchIds))
            .orderBy(asc(matchParticipants.teamIndex), asc(matchParticipants.id)),
          db
            .select({
              matchId: ratingHistory.matchId,
              region: ratingHistory.region,
              displayBefore: ratingHistory.displayBefore,
              displayAfter: ratingHistory.displayAfter,
              displayDelta: ratingHistory.displayDelta,
            })
            .from(ratingHistory)
            .where(and(...historyConditions)),
        ])
      : [[], []];

  const historyByMatchId = new Map<
    number,
    {
      region: string;
      displayBefore: number;
      displayAfter: number;
      displayDelta: number;
    }
  >();
  for (const h of pageHistoryRows) {
    historyByMatchId.set(h.matchId, {
      region: h.region,
      displayBefore: h.displayBefore,
      displayAfter: h.displayAfter,
      displayDelta: h.displayDelta,
    });
  }

  const participantsByMatchId = new Map<number, typeof opponentRows>();
  for (const p of opponentRows) {
    const list = participantsByMatchId.get(p.matchId) ?? [];
    list.push(p);
    participantsByMatchId.set(p.matchId, list);
  }

  const opponentSteamIds = opponentRows
    .map((p) => p.steamId)
    .filter((id): id is string => id !== null && id !== trimmedSteamId);
  const oppModCtx =
    opponentSteamIds.length > 0
      ? await loadPublicModerationContext(db, opponentSteamIds)
      : selfModCtx;

  const matchItems: PlayerMatchHistoryItem[] = pageParticipations.map((row) => {
    const allInMatch = participantsByMatchId.get(row.matchId) ?? [];
    const opp =
      allInMatch.find((p) => p.teamIndex !== row.teamIndex) ?? null;

    const outcome: "win" | "loss" | "draw" =
      row.winnerTeam === null
        ? "draw"
        : row.winnerTeam === row.teamIndex
          ? "win"
          : "loss";

    const selfMatchResolved = selfModCtx.resolveName(
      playerRow.steamId,
      row.nameRaw,
      row.nameClean,
    );
    const oppResolved = opp
      ? oppModCtx.resolveName(opp.steamId, opp.nameRaw, opp.nameClean)
      : null;
    const oppProfileHidden = opp ? oppModCtx.isProfileHidden(opp.steamId) : false;

    const normalizedMap = normalizeMapSlug(row.mapName);
    const privacyParticipants: DemoPrivacyParticipant[] = [
      {
        nameClean: selfMatchResolved.nameClean,
        isObscured: selfMatchResolved.isObscured,
        isSlurRedacted: selfMatchResolved.isSlurRedacted,
        profileHidden: selfModCtx.isProfileHidden(playerRow.steamId),
      },
    ];
    if (opp && oppResolved) {
      privacyParticipants.push({
        nameClean: oppResolved.nameClean,
        isObscured: oppResolved.isObscured,
        isSlurRedacted: oppResolved.isSlurRedacted,
        profileHidden: oppProfileHidden,
      });
    }

    const demoMeta = resolvePublicDemoMetadata({
      matchId: row.matchId,
      matchUuid: row.matchUuid,
      startedAt: row.startedAt,
      gametype: row.gametype,
      mapName: normalizedMap,
      rawDemoFilename: row.demoFilename,
      rawDemoR2Key: row.demoR2Key,
      participants: privacyParticipants,
      isTextSlur: (t) => selfModCtx.isTextSlur(t),
    });

    return {
      matchId: row.matchId,
      region: row.region,
      mapName: normalizedMap,
      endedAt: row.endedAt,
      durationSeconds: row.durationSeconds,
      overtimeSeconds: row.overtimeSeconds,
      forfeit: row.forfeit,
      isRanked: row.isRanked,
      unrankedReason: row.unrankedReason,
      demoFilename: demoMeta.demoFilename,
      demoR2Key: demoMeta.isSanitized ? null : row.demoR2Key,
      demoUrl: demoMeta.demoUrl,
      outcome,
      playerScore: row.score,
      opponentScore: opp?.score ?? null,
      opponent:
        opp && oppResolved
          ? {
              steamId: oppProfileHidden ? null : opp.steamId,
              nameClean: oppResolved.nameClean,
              nameRaw: oppResolved.nameRaw,
              isBot: opp.isBot,
              profileHidden: oppProfileHidden,
            }
          : null,
      ratingDelta: historyByMatchId.get(row.matchId) ?? null,
    };
  });

  const resolvedSelf = selfModCtx.resolveIdentityName(
    playerRow.steamId,
    playerRow.latestNameRaw,
    playerRow.latestName,
  );

  const socialsSuppressed = selfModCtx.areSocialsSuppressed(trimmedSteamId);
  const safeTwitchHandle =
    !socialsSuppressed &&
    selfProfile?.twitchHandle &&
    !selfModCtx.isTextSlur(selfProfile.twitchHandle)
      ? selfProfile.twitchHandle
      : null;
  const safeYoutubeUrl =
    !socialsSuppressed &&
    selfProfile?.youtubeUrl &&
    !selfModCtx.isTextSlur(extractYoutubeSlurCheckText(selfProfile.youtubeUrl))
      ? buildYoutubeUrl(selfProfile.youtubeUrl)
      : null;

  const sanitizedAliases = resolvedSelf.isObscured
    ? []
    : aliasRows.map((a) => {
        const r = selfModCtx.resolveName(null, a.nameRaw, a.name);
        return {
          name: r.nameClean,
          nameRaw: r.nameRaw,
          firstUsedAt: a.firstUsedAt,
          lastUsedAt: a.lastUsedAt,
        };
      });

  const sanitizedLinkedAccounts = linkedAccountRows.map((link) => {
    const rawName = link.altLastName?.trim() || null;
    const safeName =
      resolvedSelf.isObscured || !rawName
        ? null
        : selfModCtx.resolveName(null, rawName, rawName).nameClean;
    return {
      steamId: link.altSteamId,
      lastName: safeName,
      linkedAt: link.linkedAt,
    };
  });

  const safeSelfAvatarHash = resolvedSelf.isObscured
    ? null
    : normalizeSteamAvatarHash(playerRow.steamAvatarHash);

  return {
    player: {
      steamId: playerRow.steamId,
      latestName: resolvedSelf.nameClean,
      latestNameRaw: resolvedSelf.nameRaw,
      countryCode: resolveEffectiveCountryCode(
        selfProfile?.countryCode,
        selfProfile?.countryCodeOverridden,
        playerRow.countryCode,
      ),
      steamAvatarHash: safeSelfAvatarHash,
      avatarUrl: buildSteamAvatarUrl(safeSelfAvatarHash, "lg"),
      twitchHandle: safeTwitchHandle,
      twitchUrl: buildTwitchUrl(safeTwitchHandle),
      youtubeUrl: safeYoutubeUrl,
      defaultRegion: profileDefaultRegion,
      firstSeenAt: playerRow.firstSeenAt,
      lastSeenAt: playerRow.lastSeenAt,
    },
    isBanned: activeBan !== null,
    banExpiresAt: activeBan?.expiresAt ? activeBan.expiresAt.toISOString() : null,
    activeRegion,
    activeMap,
    provisionalThreshold,
    activeRating,
    regionalRatings,
    mapRatings,
    registeredMaps,
    ratingHistory: historyRows.map((h) => ({
      ...h,
      mapName: normalizeMapSlug(h.mapName),
    })),
    mapStats,
    weaponStats,
    achievements,
    xp,
    aliases: sanitizedAliases,
    linkedAccounts: sanitizedLinkedAccounts,
    matches: {
      items: matchItems,
      total: totalMatches,
      limit: matchLimit,
      offset: matchOffset,
    },
  };
}

export interface PlayerFrequentOpponent {
  steamId: string;
  nameClean: string;
  nameRaw: string;
  matches: number;
}

export interface PlayerH2HMapBreakdown {
  mapName: string;
  matches: number;
  wins: number;
  losses: number;
  draws: number;
}

export interface PlayerH2HMatchItem {
  matchId: number;
  region: string;
  mapName: string;
  endedAt: Date;
  durationSeconds: number;
  forfeit: boolean;
  isRanked: boolean;
  outcome: "win" | "loss" | "draw";
  playerScore: number;
  opponentScore: number;
  demoUrl: string | null;
  playerRatingDelta: number | null;
}

export interface PlayerHeadToHead {
  opponent: {
    steamId: string;
    nameClean: string;
    nameRaw: string;
    countryCode: string | null;
    steamAvatarHash: string | null;
  };
  region: string;
  wins: number;
  losses: number;
  draws: number;
  totalMatches: number;
  rankedMatches: number;
  totalPlayerScore: number;
  totalOpponentScore: number;
  playerRating: number | null;
  opponentRating: number | null;
  ratingDelta: number | null;
  byMap: PlayerH2HMapBreakdown[];
  matches: PlayerH2HMatchItem[];
}

export async function getPlayerFrequentOpponents(
  db: Database,
  steamId: string,
  limit = 12,
): Promise<PlayerFrequentOpponent[]> {
  const trimmed = steamId.trim();
  if (!isValidSteamId64(trimmed)) {
    return [];
  }

  const mpSelf = alias(matchParticipants, "mp_self");
  const mpOpp = alias(matchParticipants, "mp_opp");

  const rows = await db
    .select({
      steamId: mpOpp.steamId,
      matchesCount: count(),
    })
    .from(mpSelf)
    .innerJoin(mpOpp, eq(mpSelf.matchId, mpOpp.matchId))
    .innerJoin(matches, eq(mpSelf.matchId, matches.id))
    .where(
      and(
        eq(mpSelf.steamId, trimmed),
        sql`${mpOpp.steamId} IS NOT NULL`,
        sql`${mpOpp.steamId} <> ${trimmed}`,
        sql`${mpSelf.teamIndex} <> ${mpOpp.teamIndex}`,
        eq(mpOpp.isBot, false),
        eq(matches.gametype, DEFAULT_GAMETYPE),
        eq(matches.isHidden, false),
        notBotMatchCondition(),
      ),
    )
    .groupBy(mpOpp.steamId)
    .orderBy(desc(count()))
    .limit(Math.min(30, Math.max(1, limit * 2)));

  const oppIds = rows
    .map((r) => r.steamId)
    .filter((id): id is string => id !== null && isValidSteamId64(id));

  if (oppIds.length === 0) {
    return [];
  }

  const [playerRows, modCtx] = await Promise.all([
    db
      .select({
        steamId: players.steamId,
        latestName: players.latestName,
        latestNameRaw: players.latestNameRaw,
      })
      .from(players)
      .where(inArray(players.steamId, oppIds)),
    loadPublicModerationContext(db, oppIds),
  ]);

  const playerMap = new Map(playerRows.map((p) => [p.steamId, p] as const));
  const result: PlayerFrequentOpponent[] = [];

  for (const row of rows) {
    const oppId = row.steamId;
    if (!oppId || modCtx.isProfileHidden(oppId)) {
      continue;
    }
    const p = playerMap.get(oppId);
    if (!p) {
      continue;
    }
    const resolved = modCtx.resolveIdentityName(
      oppId,
      p.latestNameRaw,
      p.latestName,
    );
    result.push({
      steamId: oppId,
      nameClean: resolved.nameClean,
      nameRaw: resolved.nameRaw,
      matches: Number(row.matchesCount),
    });
    if (result.length >= limit) {
      break;
    }
  }

  return result;
}

export async function getPlayerHeadToHead(
  db: Database,
  steamId: string,
  opponentQuery: string,
  options: { gametype?: string; seasonId?: string; region?: string } = {},
): Promise<PlayerHeadToHead | null> {
  const playerSteamId = steamId.trim();
  const rawOpponent = sanitizeSearchQuery(opponentQuery, 64);
  if (!isValidSteamId64(playerSteamId) || !rawOpponent) {
    return null;
  }

  const gametype = options.gametype?.trim().toLowerCase() || DEFAULT_GAMETYPE;
  const seasonId = options.seasonId?.trim() || DEFAULT_SEASON_ID;
  const activeRegion =
    options.region && isEnabledRegion(options.region.trim().toLowerCase())
      ? options.region.trim().toLowerCase()
      : DEFAULT_REGION;

  let opponentSteamId: string | null = null;
  if (isValidSteamId64(rawOpponent)) {
    opponentSteamId =
      (await resolveCanonicalSteamId(db, rawOpponent)) ?? rawOpponent;
  } else if (rawOpponent.length >= 2) {
    const searchModCtx = await loadPublicModerationContext(db, []);
    if (!searchModCtx.isTextSlur(rawOpponent)) {
      const pattern = `${escapeLikePattern(rawOpponent)}%`;
      const [byProfile, byLatest] = await Promise.all([
        db
          .select({
            steamId: playerProfiles.steamId,
            preferredNameRaw: playerProfiles.preferredNameRaw,
            preferredNameClean: playerProfiles.preferredNameClean,
          })
          .from(playerProfiles)
          .where(ilike(playerProfiles.preferredNameClean, pattern))
          .limit(10),
        db
          .select({
            steamId: players.steamId,
            latestName: players.latestName,
            latestNameRaw: players.latestNameRaw,
          })
          .from(players)
          .where(ilike(players.latestName, pattern))
          .limit(10),
      ]);

      const exactMatches: string[] = [];
      const lower = rawOpponent.toLowerCase();
      for (const row of byProfile) {
        if (
          row.steamId !== playerSteamId &&
          row.preferredNameClean?.toLowerCase() === lower &&
          row.preferredNameRaw &&
          !searchModCtx.isTextSlur(row.preferredNameRaw)
        ) {
          exactMatches.push(row.steamId);
        }
      }
      for (const row of byLatest) {
        if (
          row.steamId !== playerSteamId &&
          row.latestName.toLowerCase() === lower &&
          !searchModCtx.isTextSlur(row.latestNameRaw)
        ) {
          exactMatches.push(row.steamId);
        }
      }

      const candidates =
        exactMatches.length > 0
          ? exactMatches
          : [
              ...byProfile
                .filter((r) => r.steamId !== playerSteamId)
                .map((r) => r.steamId),
              ...byLatest
                .filter((r) => r.steamId !== playerSteamId)
                .map((r) => r.steamId),
            ];
      if (candidates.length > 0) {
        const candCtx = await loadPublicModerationContext(db, candidates);
        const safeCand = candidates.find((id) => {
          if (candCtx.isProfileHidden(id)) return false;
          const resolved = candCtx.resolveIdentityName(id, "", "");
          return !resolved.isObscured;
        });
        opponentSteamId = safeCand ?? null;
      }
    }
  }

  if (!opponentSteamId || opponentSteamId === playerSteamId) {
    return null;
  }

  const [oppRows, modCtx, ratingRows] = await Promise.all([
    db
      .select({
        steamId: players.steamId,
        latestName: players.latestName,
        latestNameRaw: players.latestNameRaw,
        countryCode: players.countryCode,
        steamAvatarHash: players.steamAvatarHash,
      })
      .from(players)
      .where(eq(players.steamId, opponentSteamId))
      .limit(1),
    loadPublicModerationContext(db, [playerSteamId, opponentSteamId]),
    db
      .select({
        steamId: playerRatings.steamId,
        displayRating: playerRatings.displayRating,
      })
      .from(playerRatings)
      .where(
        and(
          inArray(playerRatings.steamId, [playerSteamId, opponentSteamId]),
          eq(playerRatings.gametype, gametype),
          eq(playerRatings.seasonId, seasonId),
          eq(playerRatings.region, activeRegion),
          eq(playerRatings.mapName, ALL_MAPS_SCOPE),
        ),
      ),
  ]);

  const oppRow = oppRows[0];
  if (!oppRow || modCtx.isProfileHidden(opponentSteamId)) {
    return null;
  }

  const mp1 = alias(matchParticipants, "mp_p1");
  const mp2 = alias(matchParticipants, "mp_p2");

  const sharedRows = await db
    .select({
      matchId: matches.id,
      matchUuid: matches.matchUuid,
      region: matches.region,
      gametype: matches.gametype,
      mapName: matches.mapName,
      startedAt: matches.startedAt,
      endedAt: matches.endedAt,
      durationSeconds: matches.durationSeconds,
      forfeit: matches.forfeit,
      winnerTeam: matches.winnerTeam,
      isRanked: matches.isRanked,
      demoFilename: matches.demoFilename,
      demoR2Key: matches.demoR2Key,
      p1Team: mp1.teamIndex,
      p1Score: mp1.score,
      p1NameRaw: mp1.nameRaw,
      p1NameClean: mp1.nameClean,
      p2Score: mp2.score,
      p2NameRaw: mp2.nameRaw,
      p2NameClean: mp2.nameClean,
    })
    .from(matches)
    .innerJoin(mp1, eq(mp1.matchId, matches.id))
    .innerJoin(mp2, eq(mp2.matchId, matches.id))
    .where(
      and(
        eq(mp1.steamId, playerSteamId),
        eq(mp2.steamId, opponentSteamId),
        sql`${mp1.teamIndex} <> ${mp2.teamIndex}`,
        eq(matches.gametype, gametype),
        eq(matches.isHidden, false),
        notBotMatchCondition(),
      ),
    )
    .orderBy(desc(matches.endedAt), desc(matches.id))
    .limit(200);

  const sharedMatchIds = sharedRows.map((r) => r.matchId);
  const deltaRows =
    sharedMatchIds.length > 0
      ? await db
          .select({
            matchId: ratingHistory.matchId,
            displayDelta: ratingHistory.displayDelta,
          })
          .from(ratingHistory)
          .where(
            and(
              eq(ratingHistory.steamId, playerSteamId),
              eq(ratingHistory.gametype, gametype),
              eq(ratingHistory.seasonId, seasonId),
              eq(ratingHistory.mapName, ALL_MAPS_SCOPE),
              inArray(ratingHistory.matchId, sharedMatchIds),
            ),
          )
      : [];

  const deltaByMatchId = new Map<number, number>();
  for (const d of deltaRows) {
    deltaByMatchId.set(d.matchId, d.displayDelta);
  }

  let wins = 0;
  let losses = 0;
  let draws = 0;
  let rankedMatches = 0;
  let totalPlayerScore = 0;
  let totalOpponentScore = 0;
  const mapMap = new Map<
    string,
    { matches: number; wins: number; losses: number; draws: number }
  >();

  const matchItems: PlayerH2HMatchItem[] = [];
  for (const row of sharedRows) {
    const outcome: "win" | "loss" | "draw" =
      row.winnerTeam === null
        ? "draw"
        : row.winnerTeam === row.p1Team
          ? "win"
          : "loss";
    if (outcome === "win") wins += 1;
    else if (outcome === "loss") losses += 1;
    else draws += 1;
    if (row.isRanked) rankedMatches += 1;
    totalPlayerScore += row.p1Score;
    totalOpponentScore += row.p2Score;

    const mapSlug = normalizeMapSlug(row.mapName);
    const mapEntry = mapMap.get(mapSlug) ?? {
      matches: 0,
      wins: 0,
      losses: 0,
      draws: 0,
    };
    mapEntry.matches += 1;
    if (outcome === "win") mapEntry.wins += 1;
    else if (outcome === "loss") mapEntry.losses += 1;
    else mapEntry.draws += 1;
    mapMap.set(mapSlug, mapEntry);

    if (matchItems.length < 30) {
      const p1Res = modCtx.resolveName(
        playerSteamId,
        row.p1NameRaw,
        row.p1NameClean,
      );
      const p2Res = modCtx.resolveName(
        opponentSteamId,
        row.p2NameRaw,
        row.p2NameClean,
      );
      const demoMeta = resolvePublicDemoMetadata({
        matchId: row.matchId,
        matchUuid: row.matchUuid,
        startedAt: row.startedAt,
        gametype: row.gametype,
        mapName: mapSlug,
        rawDemoFilename: row.demoFilename,
        rawDemoR2Key: row.demoR2Key,
        participants: [
          {
            nameClean: p1Res.nameClean,
            isObscured: p1Res.isObscured,
            isSlurRedacted: p1Res.isSlurRedacted,
            profileHidden: false,
          },
          {
            nameClean: p2Res.nameClean,
            isObscured: p2Res.isObscured,
            isSlurRedacted: p2Res.isSlurRedacted,
            profileHidden: false,
          },
        ],
        isTextSlur: (t) => modCtx.isTextSlur(t),
      });

      matchItems.push({
        matchId: row.matchId,
        region: row.region,
        mapName: mapSlug,
        endedAt: row.endedAt,
        durationSeconds: row.durationSeconds,
        forfeit: row.forfeit,
        isRanked: row.isRanked,
        outcome,
        playerScore: row.p1Score,
        opponentScore: row.p2Score,
        demoUrl: demoMeta.demoUrl,
        playerRatingDelta: deltaByMatchId.get(row.matchId) ?? null,
      });
    }
  }

  const byMap: PlayerH2HMapBreakdown[] = [...mapMap.entries()]
    .map(([mapName, m]) => ({
      mapName,
      matches: m.matches,
      wins: m.wins,
      losses: m.losses,
      draws: m.draws,
    }))
    .sort(
      (a, b) =>
        b.matches - a.matches ||
        a.mapName.localeCompare(b.mapName, undefined, { numeric: true }),
    );

  const oppResolved = modCtx.resolveIdentityName(
    opponentSteamId,
    oppRow.latestNameRaw,
    oppRow.latestName,
  );
  const oppProfile = modCtx.getProfile(opponentSteamId);
  const safeOppAvatarHash = oppResolved.isObscured
    ? null
    : normalizeSteamAvatarHash(oppRow.steamAvatarHash);

  const playerRating =
    ratingRows.find((r) => r.steamId === playerSteamId)?.displayRating ?? null;
  const opponentRating =
    ratingRows.find((r) => r.steamId === opponentSteamId)?.displayRating ??
    null;

  return {
    opponent: {
      steamId: opponentSteamId,
      nameClean: oppResolved.nameClean,
      nameRaw: oppResolved.nameRaw,
      countryCode: resolveEffectiveCountryCode(
        oppProfile?.countryCode,
        oppProfile?.countryCodeOverridden,
        oppRow.countryCode,
      ),
      steamAvatarHash: safeOppAvatarHash,
    },
    region: activeRegion,
    wins,
    losses,
    draws,
    totalMatches: sharedRows.length,
    rankedMatches,
    totalPlayerScore,
    totalOpponentScore,
    playerRating,
    opponentRating,
    ratingDelta:
      playerRating !== null && opponentRating !== null
        ? playerRating - opponentRating
        : null,
    byMap,
    matches: matchItems,
  };
}
