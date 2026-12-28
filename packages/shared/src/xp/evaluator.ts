import { getAchievementById } from "../achievements/catalog.js";
import type { PlayerHighlights } from "../schemas/matchLog.js";
import {
  ACHIEVEMENT_TIER_XP,
  XP_REWARDS,
  type XpAwardItem,
  type XpCategoryTotals,
} from "./config.js";

export interface MatchXpRatingSnapshot {
  displayRating: number;
  isProvisional: boolean;
}

export interface MatchXpEvaluationContext {
  won: boolean;
  forfeit: boolean;
  frags: number;
  playerScore: number;
  opponentScore: number;
  overtimeSeconds: number;
  mapName?: string;
  isFirstMap: boolean;
  isNewOpponent: boolean;
  isFirstMatchOfDay: boolean;
  isFirstWinOfDay: boolean;
  winStreakAfter: number;
  myOverallBefore: MatchXpRatingSnapshot;
  oppOverallBefore: MatchXpRatingSnapshot;
  highlights?: Partial<PlayerHighlights> | null;
}

export interface CupXpEvaluationInput {
  competitionId?: number;
  title?: string;
  participantSteamIds: readonly string[];
  winnerSteamId?: string | null;
  runnerUpSteamId?: string | null;
  thirdPlaceSteamId?: string | null;
}

export interface PlayerCupXpAwards {
  participation: XpAwardItem | null;
  podium: XpAwardItem | null;
}

function nonNegativeInt(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

/**
 * Evaluates all match-based XP awards (match, frags, discovery, daily, grit, highlights)
 * for a single participant in a ranked non-hidden Duel.
 */
export function evaluatePlayerMatchXp(
  ctx: MatchXpEvaluationContext,
): XpAwardItem[] {
  if (ctx.forfeit && !ctx.won) {
    return [];
  }

  const items: XpAwardItem[] = [];

  // Match completion & win
  items.push({
    source: "duel_played",
    category: "match",
    amount: XP_REWARDS.duelPlayed,
    label: "Duel Played",
  });

  if (ctx.won) {
    items.push({
      source: "duel_won",
      category: "match",
      amount: XP_REWARDS.duelWon,
      label: "Match Win",
    });
  }

  // Frags (uncapped, floored at 0)
  const frags = nonNegativeInt(ctx.frags);
  if (frags > 0) {
    items.push({
      source: "frags",
      category: "frags",
      amount: frags * XP_REWARDS.perFrag,
      label: frags === 1 ? "1 Frag" : `${frags} Frags`,
      count: frags,
    });
  }

  // Discovery
  if (ctx.isFirstMap) {
    items.push({
      source: "first_map",
      category: "discovery",
      amount: XP_REWARDS.firstMap,
      label: ctx.mapName ? `New Map (${ctx.mapName})` : "New Map",
      ...(ctx.mapName ? { meta: { map: ctx.mapName } } : {}),
    });
  }

  if (ctx.isNewOpponent) {
    items.push({
      source: "new_opponent",
      category: "discovery",
      amount: XP_REWARDS.newOpponent,
      label: "New Opponent",
    });
  }

  // Daily
  if (ctx.isFirstMatchOfDay) {
    items.push({
      source: "first_match_of_day",
      category: "daily",
      amount: XP_REWARDS.firstMatchOfDay,
      label: "First Match of the Day",
    });
  }

  if (ctx.won && ctx.isFirstWinOfDay) {
    items.push({
      source: "first_win_of_day",
      category: "daily",
      amount: XP_REWARDS.firstWinOfDay,
      label: "First Win of the Day",
    });
  }

  // Grit (overtime_match and close_match are mutually exclusive)
  const overtimeSeconds = nonNegativeInt(ctx.overtimeSeconds);
  if (overtimeSeconds > 0) {
    items.push({
      source: "overtime_match",
      category: "grit",
      amount: XP_REWARDS.overtimeMatch,
      label: "Overtime Match",
      meta: { overtimeSeconds },
    });
  } else if (
    !ctx.forfeit &&
    Math.abs(ctx.playerScore - ctx.opponentScore) <=
      XP_REWARDS.closeMatchMaxMargin
  ) {
    items.push({
      source: "close_match",
      category: "grit",
      amount: XP_REWARDS.closeMatch,
      label: "Close Match",
      meta: { margin: Math.abs(ctx.playerScore - ctx.opponentScore) },
    });
  }

  const winStreak = nonNegativeInt(ctx.winStreakAfter);
  if (ctx.won && winStreak >= 2) {
    const amount = Math.min(
      XP_REWARDS.winStreakMax,
      (winStreak - 1) * XP_REWARDS.winStreakStep,
    );
    items.push({
      source: "win_streak",
      category: "grit",
      amount,
      label: `${winStreak}-Win Streak`,
      count: winStreak,
    });
  }

  if (
    ctx.won &&
    !ctx.oppOverallBefore.isProvisional &&
    ctx.oppOverallBefore.displayRating - ctx.myOverallBefore.displayRating >=
      XP_REWARDS.underdogMinRatingDiff
  ) {
    const ratingDiff = Math.round(
      ctx.oppOverallBefore.displayRating - ctx.myOverallBefore.displayRating,
    );
    items.push({
      source: "underdog_win",
      category: "grit",
      amount: XP_REWARDS.underdogWin,
      label: "Underdog Win",
      meta: { ratingDiff },
    });
  }

  // Highlights
  const highlights = ctx.highlights;
  if (highlights) {
    if (highlights.firstBlood === true) {
      items.push({
        source: "highlight_first_blood",
        category: "highlights",
        amount: XP_REWARDS.highlightFirstBlood,
        label: "First Blood",
      });
    }

    const speedKills = nonNegativeInt(highlights.speedKills);
    if (speedKills > 0) {
      items.push({
        source: "highlight_speed_kill",
        category: "highlights",
        amount: speedKills * XP_REWARDS.highlightSpeedKill,
        label: speedKills === 1 ? "Speed Kill" : `${speedKills} Speed Kills`,
        count: speedKills,
      });
    }

    const lowHpKills = nonNegativeInt(highlights.lowHpKills);
    if (lowHpKills > 0) {
      items.push({
        source: "highlight_low_hp_kill",
        category: "highlights",
        amount: lowHpKills * XP_REWARDS.highlightLowHpKill,
        label: lowHpKills === 1 ? "Low-HP Kill" : `${lowHpKills} Low-HP Kills`,
        count: lowHpKills,
      });
    }

    const midairKills = nonNegativeInt(highlights.midairKills);
    if (midairKills > 0) {
      items.push({
        source: "highlight_midair",
        category: "highlights",
        amount: midairKills * XP_REWARDS.highlightMidair,
        label: midairKills === 1 ? "Midair Kill" : `${midairKills} Midair Kills`,
        count: midairKills,
      });
    }

    const gbMeleeKills = nonNegativeInt(highlights.gunbladeMeleeKills);
    if (gbMeleeKills > 0) {
      items.push({
        source: "highlight_gb_melee",
        category: "highlights",
        amount: gbMeleeKills * XP_REWARDS.highlightGbMelee,
        label:
          gbMeleeKills === 1
            ? "Gunblade Melee"
            : `${gbMeleeKills} Gunblade Melees`,
        count: gbMeleeKills,
      });
    }

    const telefrags = nonNegativeInt(highlights.telefrags);
    if (telefrags > 0) {
      items.push({
        source: "highlight_telefrag",
        category: "highlights",
        amount: telefrags * XP_REWARDS.highlightTelefrag,
        label: telefrags === 1 ? "Telefrag" : `${telefrags} Telefrags`,
        count: telefrags,
      });
    }

    if (highlights.buzzerBeater === true) {
      items.push({
        source: "highlight_buzzer_beater",
        category: "highlights",
        amount: XP_REWARDS.highlightBuzzerBeater,
        label: "Buzzer Beater",
      });
    }
  }

  return items;
}

/**
 * Evaluates one-time XP awards for a list of unlocked achievement IDs.
 * Unknown or duplicate IDs are ignored.
 */
export function evaluateAchievementXp(
  achievementIds: readonly string[],
): XpAwardItem[] {
  const seen = new Set<string>();
  const items: XpAwardItem[] = [];

  for (const id of achievementIds) {
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);

    const def = getAchievementById(id);
    if (!def) {
      continue;
    }

    items.push({
      source: "achievement",
      category: "achievements",
      amount: ACHIEVEMENT_TIER_XP[def.tier],
      label: `Achievement: ${def.name}`,
      meta: {
        achievementId: def.id,
        tier: def.tier,
      },
    });
  }

  return items;
}

/**
 * Evaluates participation (+150) and podium (+500 / +300 / +200) XP awards
 * for a completed Cup.
 */
export function evaluateCupXp(
  cup: CupXpEvaluationInput,
): Map<string, PlayerCupXpAwards> {
  const result = new Map<string, PlayerCupXpAwards>();

  const ensureEntry = (steamId: string): PlayerCupXpAwards => {
    let entry = result.get(steamId);
    if (!entry) {
      entry = { participation: null, podium: null };
      result.set(steamId, entry);
    }
    return entry;
  };

  for (const steamId of cup.participantSteamIds) {
    if (!steamId) {
      continue;
    }
    const entry = ensureEntry(steamId);
    if (!entry.participation) {
      entry.participation = {
        source: "cup_participation",
        category: "cups",
        amount: XP_REWARDS.cupParticipation,
        label: cup.title ? `Cup Played (${cup.title})` : "Cup Played",
        ...(cup.competitionId !== undefined
          ? { meta: { competitionId: cup.competitionId } }
          : {}),
      };
    }
  }

  const podiumSlots: Array<{
    steamId: string | null | undefined;
    placement: 1 | 2 | 3;
    placeLabel: string;
    amount: number;
  }> = [
    {
      steamId: cup.winnerSteamId,
      placement: 1,
      placeLabel: "1st",
      amount: XP_REWARDS.cupPodiumFirst,
    },
    {
      steamId: cup.runnerUpSteamId,
      placement: 2,
      placeLabel: "2nd",
      amount: XP_REWARDS.cupPodiumSecond,
    },
    {
      steamId: cup.thirdPlaceSteamId,
      placement: 3,
      placeLabel: "3rd",
      amount: XP_REWARDS.cupPodiumThird,
    },
  ];

  for (const slot of podiumSlots) {
    if (!slot.steamId) {
      continue;
    }
    const entry = ensureEntry(slot.steamId);
    if (!entry.podium) {
      entry.podium = {
        source: "cup_podium",
        category: "cups",
        amount: slot.amount,
        label: cup.title
          ? `${slot.placeLabel} Place (${cup.title})`
          : `${slot.placeLabel} Place`,
        meta: {
          placement: slot.placement,
          ...(cup.competitionId !== undefined
            ? { competitionId: cup.competitionId }
            : {}),
        },
      };
    }
  }

  return result;
}

function formatChatItem(item: XpAwardItem): string {
  const count = item.count;
  switch (item.source) {
    case "duel_played":
      return `Duel +${item.amount}`;
    case "duel_won":
      return `Win +${item.amount}`;
    case "frags":
      return `${count ?? 0} ${count === 1 ? "Frag" : "Frags"} +${item.amount}`;
    case "first_map":
      return `New Map +${item.amount}`;
    case "new_opponent":
      return `New Opp +${item.amount}`;
    case "first_match_of_day":
      return `Daily +${item.amount}`;
    case "first_win_of_day":
      return `Daily Win +${item.amount}`;
    case "overtime_match":
      return `OT +${item.amount}`;
    case "close_match":
      return `Close +${item.amount}`;
    case "win_streak":
      return `${count ?? 2}x Streak +${item.amount}`;
    case "underdog_win":
      return `Underdog +${item.amount}`;
    case "highlight_first_blood":
      return `1st Blood +${item.amount}`;
    case "highlight_speed_kill":
      return count && count > 1
        ? `${count}x Speed +${item.amount}`
        : `Speed +${item.amount}`;
    case "highlight_low_hp_kill":
      return count && count > 1
        ? `${count}x Low-HP +${item.amount}`
        : `Low-HP +${item.amount}`;
    case "highlight_midair":
      return count && count > 1
        ? `${count}x Midair +${item.amount}`
        : `Midair +${item.amount}`;
    case "highlight_gb_melee":
      return count && count > 1
        ? `${count}x GB Melee +${item.amount}`
        : `GB Melee +${item.amount}`;
    case "highlight_telefrag":
      return count && count > 1
        ? `${count}x Telefrag +${item.amount}`
        : `Telefrag +${item.amount}`;
    case "highlight_buzzer_beater":
      return `Buzzer +${item.amount}`;
    case "achievement":
      return `Achv +${item.amount}`;
    case "cup_participation":
      return `Cup +${item.amount}`;
    case "cup_podium":
      return `Podium +${item.amount}`;
  }
}

/**
 * Formats an itemized XP breakdown into a concise single-line summary for in-game chat,
 * truncated cleanly to `maxLength` characters.
 */
export function summarizeXpBreakdownForChat(
  items: readonly XpAwardItem[],
  maxLength = 150,
): string {
  if (items.length === 0 || maxLength <= 0) {
    return "";
  }

  const parts = items.map(formatChatItem);
  const full = parts.join(", ");
  if (full.length <= maxLength) {
    return full;
  }

  const included: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const remaining = parts.length - (i + 1);
    const candidateParts = [...included, parts[i]!];
    const suffix = remaining > 0 ? `, +${remaining} more` : "";
    const candidate = candidateParts.join(", ") + suffix;

    if (candidate.length <= maxLength) {
      included.push(parts[i]!);
    } else {
      break;
    }
  }

  if (included.length === 0) {
    if (maxLength <= 3) {
      return full.slice(0, maxLength);
    }
    return `${full.slice(0, maxLength - 3)}...`;
  }

  const remaining = parts.length - included.length;
  if (remaining > 0) {
    return `${included.join(", ")}, +${remaining} more`;
  }
  return included.join(", ");
}

/**
 * Returns a new `XpCategoryTotals` object with `items` added to `existing`.
 */
export function accumulateCategoryTotals(
  existing: XpCategoryTotals,
  items: readonly XpAwardItem[],
): XpCategoryTotals {
  const next: XpCategoryTotals = { ...existing };
  for (const item of items) {
    if (!Number.isFinite(item.amount) || item.amount <= 0) {
      continue;
    }
    next[item.category] = (next[item.category] ?? 0) + item.amount;
  }
  return next;
}
