import type { AchievementTier } from "../achievements/catalog.js";

export type XpCategory =
  | "match"
  | "frags"
  | "discovery"
  | "daily"
  | "grit"
  | "highlights"
  | "achievements"
  | "cups";

export type XpSourceKey =
  | "duel_played"
  | "duel_won"
  | "frags"
  | "first_map"
  | "new_opponent"
  | "first_match_of_day"
  | "first_win_of_day"
  | "overtime_match"
  | "close_match"
  | "win_streak"
  | "underdog_win"
  | "highlight_first_blood"
  | "highlight_speed_kill"
  | "highlight_low_hp_kill"
  | "highlight_midair"
  | "highlight_gb_melee"
  | "highlight_telefrag"
  | "highlight_buzzer_beater"
  | "achievement"
  | "cup_participation"
  | "cup_podium";

export interface XpAwardItem {
  source: XpSourceKey;
  category: XpCategory;
  amount: number;
  label: string;
  count?: number;
  meta?: Record<string, string | number>;
}

export type XpCategoryTotals = Partial<Record<XpCategory, number>>;

export interface XpCategoryMeta {
  readonly key: XpCategory;
  readonly label: string;
  readonly description: string;
}

export interface LevelProgress {
  level: number;
  totalXp: number;
  currentLevelXp: number;
  nextLevelXp: number;
  xpIntoLevel: number;
  xpToNextLevel: number;
  progressPct: number;
}

export const XP_LEVEL_BASE = 250;
export const XP_LEVEL_GROWTH = 1.05;
export const XP_LEVEL_CURVE_CAP = 100;
export const XP_POST_100_STEP = 31_310;

export const XP_REWARDS = {
  duelPlayed: 100,
  duelWon: 50,
  perFrag: 5,
  firstMap: 100,
  newOpponent: 50,
  firstMatchOfDay: 75,
  firstWinOfDay: 100,
  overtimeMatch: 40,
  closeMatch: 25,
  closeMatchMaxMargin: 3,
  winStreakStep: 15,
  winStreakMax: 75,
  underdogWin: 50,
  underdogMinRatingDiff: 100,
  highlightFirstBlood: 10,
  highlightSpeedKill: 15,
  highlightLowHpKill: 15,
  highlightMidair: 20,
  highlightGbMelee: 25,
  highlightTelefrag: 25,
  highlightBuzzerBeater: 25,
  cupParticipation: 150,
  cupPodiumFirst: 500,
  cupPodiumSecond: 300,
  cupPodiumThird: 200,
} as const;

export const ACHIEVEMENT_TIER_XP: Readonly<Record<AchievementTier, number>> = {
  bronze: 100,
  silver: 200,
  secret: 300,
  gold: 350,
  diamond: 500,
};

export const XP_CATEGORY_META: readonly XpCategoryMeta[] = [
  {
    key: "match",
    label: "Matches",
    description: "Completing and winning ranked 1v1 Duels.",
  },
  {
    key: "frags",
    label: "Frags",
    description: "Every frag scored in ranked Duels (uncapped).",
  },
  {
    key: "discovery",
    label: "Discovery",
    description: "First-time maps played and new opponents faced.",
  },
  {
    key: "daily",
    label: "Daily",
    description: "First ranked Duel and first win of each UTC day.",
  },
  {
    key: "grit",
    label: "Grit",
    description: "Overtime battles, close matches, win streaks, and underdog upsets.",
  },
  {
    key: "highlights",
    label: "Highlights",
    description: "First blood, speed kills, low-HP kills, midairs, melee, telefrags, and buzzer beaters.",
  },
  {
    key: "achievements",
    label: "Achievements",
    description: "One-time XP bonuses scaled by achievement tier.",
  },
  {
    key: "cups",
    label: "Cups",
    description: "Participation and podium finishes in completed Cups.",
  },
];

/**
 * Returns the XP required to advance from `level` to `level + 1`.
 * Levels below 1 are clamped to 1. Levels >= 100 use the flat post-100 step.
 */
export function xpRequiredForNextLevel(level: number): number {
  const normalized = Number.isFinite(level) ? Math.max(1, Math.floor(level)) : 1;
  if (normalized >= XP_LEVEL_CURVE_CAP) {
    return XP_POST_100_STEP;
  }
  return (
    Math.round(
      (XP_LEVEL_BASE * Math.pow(XP_LEVEL_GROWTH, normalized - 1)) / 10,
    ) * 10
  );
}

/**
 * Precomputed cumulative XP required to reach each level 1..100.
 * Index `L` (`1 <= L <= 100`) stores the total XP required to reach Level `L`.
 * Index `0` is unused (`0`).
 */
export const CUMULATIVE_XP_BY_LEVEL: readonly number[] = (() => {
  const table: number[] = new Array(XP_LEVEL_CURVE_CAP + 1).fill(0);
  table[0] = 0;
  table[1] = 0;
  for (let level = 2; level <= XP_LEVEL_CURVE_CAP; level++) {
    table[level] = table[level - 1]! + xpRequiredForNextLevel(level - 1);
  }
  return Object.freeze(table);
})();

/**
 * Returns the cumulative total XP required to reach `level`.
 * Levels below 1 are clamped to 1.
 */
export function cumulativeXpForLevel(level: number): number {
  const normalized = Number.isFinite(level) ? Math.max(1, Math.floor(level)) : 1;
  if (normalized <= XP_LEVEL_CURVE_CAP) {
    return CUMULATIVE_XP_BY_LEVEL[normalized]!;
  }
  return (
    CUMULATIVE_XP_BY_LEVEL[XP_LEVEL_CURVE_CAP]! +
    (normalized - XP_LEVEL_CURVE_CAP) * XP_POST_100_STEP
  );
}

/**
 * Calculates the player's current level and progress within that level from total XP.
 * Negative, NaN, or non-finite inputs are clamped to 0 (Level 1).
 */
export function calculateLevelProgress(totalXp: number): LevelProgress {
  const safeTotalXp =
    Number.isFinite(totalXp) && totalXp > 0 ? Math.floor(totalXp) : 0;

  const capXp = CUMULATIVE_XP_BY_LEVEL[XP_LEVEL_CURVE_CAP]!;
  let level: number;
  let currentLevelXp: number;
  let nextLevelXp: number;

  if (safeTotalXp >= capXp) {
    const extraLevels = Math.floor((safeTotalXp - capXp) / XP_POST_100_STEP);
    level = XP_LEVEL_CURVE_CAP + extraLevels;
    currentLevelXp = capXp + extraLevels * XP_POST_100_STEP;
    nextLevelXp = currentLevelXp + XP_POST_100_STEP;
  } else {
    let lo = 1;
    let hi = XP_LEVEL_CURVE_CAP - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (CUMULATIVE_XP_BY_LEVEL[mid]! <= safeTotalXp) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    level = lo;
    currentLevelXp = CUMULATIVE_XP_BY_LEVEL[level]!;
    nextLevelXp = CUMULATIVE_XP_BY_LEVEL[level + 1]!;
  }

  const xpIntoLevel = safeTotalXp - currentLevelXp;
  const xpToNextLevel = nextLevelXp - currentLevelXp;
  const progressPct =
    xpToNextLevel > 0
      ? Math.min(100, Math.max(0, Math.floor((xpIntoLevel / xpToNextLevel) * 100)))
      : 0;

  return {
    level,
    totalXp: safeTotalXp,
    currentLevelXp,
    nextLevelXp,
    xpIntoLevel,
    xpToNextLevel,
    progressPct,
  };
}

/**
 * Formats a Date, timestamp, or ISO string as a UTC calendar day key (`YYYY-MM-DD`).
 */
export function formatUtcDayKey(date: Date | string | number): string {
  const parsed = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(parsed.getTime())) {
    throw new RangeError("Invalid date passed to formatUtcDayKey");
  }
  const year = String(parsed.getUTCFullYear()).padStart(4, "0");
  const month = String(parsed.getUTCMonth() + 1).padStart(2, "0");
  const day = String(parsed.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
