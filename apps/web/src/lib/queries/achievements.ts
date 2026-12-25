import { and, asc, desc, eq, sql } from "drizzle-orm";
import {
  ACHIEVEMENTS,
  ACHIEVEMENT_SERIES,
  getAchievementById,
  getAchievementTierRank,
  type AchievementCategory,
  type AchievementSeriesKey,
  type AchievementTier,
} from "@warfork-ranked/shared";
import {
  matches,
  matchParticipants,
  playerAchievements,
  playerRatings,
  players,
  type Database,
} from "@warfork-ranked/db";
import { loadPublicModerationContext } from "./moderation.js";

export interface PlayerAchievementItem {
  id: string;
  name: string;
  description: string;
  tier: AchievementTier;
  category: AchievementCategory;
  isSecret: boolean;
  series?: AchievementSeriesKey;
  seriesTarget?: number;
  unlocked: boolean;
  unlockedAt: Date | null;
  matchId: number | null;
  detail: string;
  unlockedByCount: number;
  rarityPercent: number | null;
}

export interface PlayerAchievementSeriesProgress {
  key: AchievementSeriesKey;
  label: string;
  unit: string;
  currentValue: number;
  tiers: {
    id: string;
    name: string;
    tier: AchievementTier;
    target: number;
    unlocked: boolean;
  }[];
  nextTarget: number | null;
}

export interface PlayerAchievementsSummary {
  unlockedCount: number;
  totalCount: number;
  totalRankedPlayers: number;
  featuredAchievement: PlayerAchievementItem | null;
  showcase: PlayerAchievementItem[];
  seriesProgress: PlayerAchievementSeriesProgress[];
  items: PlayerAchievementItem[];
}

export interface MatchAchievementItem {
  steamId: string | null;
  playerNameClean: string;
  playerNameRaw: string;
  profileHidden: boolean;
  id: string;
  name: string;
  description: string;
  tier: AchievementTier;
  category: AchievementCategory;
  isSecret: boolean;
  detail: string;
}

export async function getPlayerAchievements(
  db: Database,
  steamId: string,
): Promise<PlayerAchievementsSummary> {
  const [
    playerRows,
    unlockedRows,
    rarityRows,
    rankedPlayerCountRows,
    careerMatchRows,
  ] = await Promise.all([
    db
      .select({ featuredAchievementId: players.featuredAchievementId })
      .from(players)
      .where(eq(players.steamId, steamId))
      .limit(1),
    db
      .select({
        achievementId: playerAchievements.achievementId,
        matchId: playerAchievements.matchId,
        unlockedAt: playerAchievements.unlockedAt,
        detail: playerAchievements.detail,
      })
      .from(playerAchievements)
      .where(eq(playerAchievements.steamId, steamId))
      .orderBy(desc(playerAchievements.unlockedAt)),
    db
      .select({
        achievementId: playerAchievements.achievementId,
        count: sql<number>`count(*)::int`,
      })
      .from(playerAchievements)
      .groupBy(playerAchievements.achievementId),
    db
      .select({
        count: sql<number>`count(distinct ${playerRatings.steamId})::int`,
      })
      .from(playerRatings)
      .where(
        and(
          eq(playerRatings.gametype, "duel"),
          eq(playerRatings.seasonId, "all-time"),
          eq(playerRatings.mapName, "all"),
        ),
      ),
    db
      .select({
        winnerTeam: matches.winnerTeam,
        teamIndex: matchParticipants.teamIndex,
      })
      .from(matchParticipants)
      .innerJoin(matches, eq(matchParticipants.matchId, matches.id))
      .where(
        and(
          eq(matchParticipants.steamId, steamId),
          eq(matches.gametype, "duel"),
          eq(matches.isRanked, true),
          eq(matches.isHidden, false),
        ),
      )
      .orderBy(asc(matches.endedAt), asc(matches.id)),
  ]);

  const totalRankedPlayers = Math.max(
    0,
    Number(rankedPlayerCountRows[0]?.count ?? 0),
  );
  const unlockedById = new Map(
    unlockedRows.map((r) => [r.achievementId, r] as const),
  );
  const countById = new Map(
    rarityRows.map((r) => [r.achievementId, Number(r.count)] as const),
  );

  let bestWinStreak = 0;
  let runningStreak = 0;
  for (const row of careerMatchRows) {
    if (row.winnerTeam !== null && row.winnerTeam === row.teamIndex) {
      runningStreak += 1;
      if (runningStreak > bestWinStreak) {
        bestWinStreak = runningStreak;
      }
    } else {
      runningStreak = 0;
    }
  }
  const totalRankedMatches = careerMatchRows.length;

  const items: PlayerAchievementItem[] = ACHIEVEMENTS.map((def) => {
    const unlock = unlockedById.get(def.id);
    const unlockedByCount = countById.get(def.id) ?? 0;
    const rarityPercent =
      totalRankedPlayers > 0
        ? Math.min(100, Math.round((unlockedByCount / totalRankedPlayers) * 1000) / 10)
        : null;

    return {
      id: def.id,
      name: def.name,
      description: def.description,
      tier: def.tier,
      category: def.category,
      isSecret: def.isSecret,
      series: def.series,
      seriesTarget: def.seriesTarget,
      unlocked: Boolean(unlock),
      unlockedAt: unlock?.unlockedAt ?? null,
      matchId: unlock?.matchId ?? null,
      detail: unlock?.detail ?? "",
      unlockedByCount,
      rarityPercent,
    };
  });

  const unlockedItems = items.filter((item) => item.unlocked);
  const featuredId = playerRows[0]?.featuredAchievementId ?? null;
  const explicitFeatured = featuredId
    ? unlockedItems.find((item) => item.id === featuredId) ?? null
    : null;

  const showcaseSorted = [...unlockedItems].sort((a, b) => {
    const tierDiff =
      getAchievementTierRank(b.tier) - getAchievementTierRank(a.tier);
    if (tierDiff !== 0) {
      return tierDiff;
    }
    const rarityA = a.rarityPercent ?? 100;
    const rarityB = b.rarityPercent ?? 100;
    if (rarityA !== rarityB) {
      return rarityA - rarityB;
    }
    return (
      (b.unlockedAt?.getTime() ?? 0) - (a.unlockedAt?.getTime() ?? 0)
    );
  });

  const featuredAchievement = explicitFeatured ?? showcaseSorted[0] ?? null;
  const showcase = showcaseSorted.slice(0, 4);

  const itemById = new Map(items.map((item) => [item.id, item] as const));
  const seriesProgress: PlayerAchievementSeriesProgress[] = (
    ["matches_played", "win_streak"] as const
  ).map((seriesKey) => {
    const meta = ACHIEVEMENT_SERIES[seriesKey];
    const currentValue =
      seriesKey === "matches_played" ? totalRankedMatches : bestWinStreak;
    const tiers = meta.tiers
      .map((id) => itemById.get(id))
      .filter((item): item is PlayerAchievementItem => Boolean(item))
      .map((item) => ({
        id: item.id,
        name: item.name,
        tier: item.tier,
        target: item.seriesTarget ?? 0,
        unlocked: item.unlocked,
      }));
    const nextTier = tiers.find((t) => !t.unlocked);

    return {
      key: meta.key,
      label: meta.label,
      unit: meta.unit,
      currentValue,
      tiers,
      nextTarget: nextTier?.target ?? null,
    };
  });

  return {
    unlockedCount: unlockedItems.length,
    totalCount: items.length,
    totalRankedPlayers,
    featuredAchievement,
    showcase,
    seriesProgress,
    items,
  };
}

export async function getMatchAchievements(
  db: Database,
  matchId: number,
): Promise<MatchAchievementItem[]> {
  if (!Number.isInteger(matchId) || matchId <= 0) {
    return [];
  }

  const [unlockRows, participantRows] = await Promise.all([
    db
      .select({
        steamId: playerAchievements.steamId,
        achievementId: playerAchievements.achievementId,
        detail: playerAchievements.detail,
      })
      .from(playerAchievements)
      .where(eq(playerAchievements.matchId, matchId)),
    db
      .select({
        steamId: matchParticipants.steamId,
        nameClean: matchParticipants.nameClean,
        nameRaw: matchParticipants.nameRaw,
      })
      .from(matchParticipants)
      .where(eq(matchParticipants.matchId, matchId)),
  ]);

  if (unlockRows.length === 0) {
    return [];
  }

  const participantBySteam = new Map(
    participantRows
      .filter((p) => p.steamId !== null)
      .map((p) => [p.steamId!, p] as const),
  );

  const modCtx = await loadPublicModerationContext(
    db,
    unlockRows.map((r) => r.steamId),
  );

  const result: MatchAchievementItem[] = [];
  for (const row of unlockRows) {
    const def = getAchievementById(row.achievementId);
    if (!def) {
      continue;
    }
    const p = participantBySteam.get(row.steamId);
    const resolved = modCtx.resolveName(
      row.steamId,
      p?.nameRaw ?? row.steamId,
      p?.nameClean ?? row.steamId,
    );
    const profileHidden = modCtx.isProfileHidden(row.steamId);
    result.push({
      steamId: profileHidden ? null : row.steamId,
      playerNameClean: resolved.nameClean,
      playerNameRaw: resolved.nameRaw,
      profileHidden,
      id: def.id,
      name: def.name,
      description: def.description,
      tier: def.tier,
      category: def.category,
      isSecret: def.isSecret,
      detail: row.detail,
    });
  }

  return result.sort(
    (a, b) =>
      getAchievementTierRank(b.tier) - getAchievementTierRank(a.tier) ||
      a.name.localeCompare(b.name),
  );
}

export type GlobalAchievementItem = PlayerAchievementItem;

export interface GlobalAchievementSeries {
  key: AchievementSeriesKey;
  label: string;
  unit: string;
  tiers: {
    id: string;
    name: string;
    tier: AchievementTier;
    target: number;
    unlockedByCount: number;
  }[];
}

export interface GlobalAchievementsCatalog {
  totalAchievements: number;
  discoveredCount: number;
  totalUnlocks: number;
  totalRankedPlayers: number;
  series: GlobalAchievementSeries[];
  items: GlobalAchievementItem[];
}

export async function getGlobalAchievements(
  db: Database,
): Promise<GlobalAchievementsCatalog> {
  const [rarityRows, rankedPlayerCountRows] = await Promise.all([
    db
      .select({
        achievementId: playerAchievements.achievementId,
        count: sql<number>`count(*)::int`,
      })
      .from(playerAchievements)
      .groupBy(playerAchievements.achievementId),
    db
      .select({
        count: sql<number>`count(distinct ${playerRatings.steamId})::int`,
      })
      .from(playerRatings)
      .where(
        and(
          eq(playerRatings.gametype, "duel"),
          eq(playerRatings.seasonId, "all-time"),
          eq(playerRatings.mapName, "all"),
        ),
      ),
  ]);

  const totalRankedPlayers = Math.max(
    0,
    Number(rankedPlayerCountRows[0]?.count ?? 0),
  );
  const countById = new Map(
    rarityRows.map((r) => [r.achievementId, Number(r.count)] as const),
  );

  let totalUnlocks = 0;
  let discoveredCount = 0;

  const items: GlobalAchievementItem[] = ACHIEVEMENTS.map((def) => {
    const unlockedByCount = countById.get(def.id) ?? 0;
    totalUnlocks += unlockedByCount;
    if (unlockedByCount > 0) {
      discoveredCount += 1;
    }
    const rarityPercent =
      totalRankedPlayers > 0
        ? Math.min(
            100,
            Math.round((unlockedByCount / totalRankedPlayers) * 1000) / 10,
          )
        : null;

    return {
      id: def.id,
      name: def.name,
      description: def.description,
      tier: def.tier,
      category: def.category,
      isSecret: def.isSecret,
      series: def.series,
      seriesTarget: def.seriesTarget,
      unlocked: unlockedByCount > 0,
      unlockedAt: null,
      matchId: null,
      detail: "",
      unlockedByCount,
      rarityPercent,
    };
  });

  const itemById = new Map(items.map((item) => [item.id, item] as const));
  const series: GlobalAchievementSeries[] = (
    ["matches_played", "win_streak"] as const
  ).map((seriesKey) => {
    const meta = ACHIEVEMENT_SERIES[seriesKey];
    const tiers = meta.tiers
      .map((id) => itemById.get(id))
      .filter((item): item is GlobalAchievementItem => Boolean(item))
      .map((item) => ({
        id: item.id,
        name: item.name,
        tier: item.tier,
        target: item.seriesTarget ?? 0,
        unlockedByCount: item.unlockedByCount,
      }));

    return {
      key: meta.key,
      label: meta.label,
      unit: meta.unit,
      tiers,
    };
  });

  return {
    totalAchievements: items.length,
    discoveredCount,
    totalUnlocks,
    totalRankedPlayers,
    series,
    items,
  };
}
