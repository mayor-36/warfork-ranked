export type AchievementTier = "bronze" | "silver" | "gold" | "diamond" | "secret";

export type AchievementCategory =
  | "weapon"
  | "control"
  | "clutch"
  | "ladder"
  | "highlight"
  | "secret";

export type AchievementSeriesKey = "win_streak" | "matches_played";

export interface AchievementDefinition {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly tier: AchievementTier;
  readonly category: AchievementCategory;
  readonly isSecret: boolean;
  readonly series?: AchievementSeriesKey;
  readonly seriesTarget?: number;
}

export interface AchievementCategoryMeta {
  readonly key: AchievementCategory;
  readonly label: string;
  readonly description: string;
}

export const ACHIEVEMENT_CATEGORIES: readonly AchievementCategoryMeta[] = [
  {
    key: "weapon",
    label: "Weapon Mastery",
    description: "Precision, damage dominance, and arsenal versatility.",
  },
  {
    key: "control",
    label: "Item Control",
    description: "Arena timing, major item lockouts, and durability.",
  },
  {
    key: "clutch",
    label: "Clutch & Grit",
    description: "Shutouts, overtime endurance, and narrow victories.",
  },
  {
    key: "ladder",
    label: "Ladder & Rivalries",
    description: "Regional ranks, calibration, streaks, and head-to-head battles.",
  },
  {
    key: "highlight",
    label: "In-Game Highlights",
    description: "Midair frags, comebacks, speed kills, and buzzer beaters.",
  },
  {
    key: "secret",
    label: "Secret Badges",
    description: "Hidden achievements revealed only once unlocked.",
  },
];

export const ACHIEVEMENT_SERIES: Readonly<
  Record<
    AchievementSeriesKey,
    {
      readonly key: AchievementSeriesKey;
      readonly label: string;
      readonly unit: string;
      readonly tiers: readonly string[];
    }
  >
> = {
  win_streak: {
    key: "win_streak",
    label: "Win Streak",
    unit: "wins",
    tiers: ["hot_hand", "unstoppable", "godlike"],
  },
  matches_played: {
    key: "matches_played",
    label: "Ranked Matches",
    unit: "matches",
    tiers: [
      "contender_10",
      "regular_50",
      "centurion_100",
      "gladiator_250",
      "warfork_legend_500",
    ],
  },
};

export const ACHIEVEMENTS: readonly AchievementDefinition[] = [
  // Weapon Mastery (10)
  {
    id: "electrobolt_surgeon",
    name: "Electrobolt Surgeon",
    description:
      "Win a non-forfeit ranked duel with 50% or higher Electrobolt accuracy (min. 10 shots).",
    tier: "silver",
    category: "weapon",
    isSecret: false,
  },
  {
    id: "welder",
    name: "Welder",
    description:
      "Win a non-forfeit ranked duel with 40% or higher Lasergun accuracy and at least 1,000 LG damage.",
    tier: "silver",
    category: "weapon",
    isSecret: false,
  },
  {
    id: "rocket_scientist",
    name: "Rocket Scientist",
    description:
      "Deal 1,200+ Rocket Launcher damage with 45% or higher accuracy in a non-forfeit ranked duel.",
    tier: "silver",
    category: "weapon",
    isSecret: false,
  },
  {
    id: "demoman",
    name: "Demoman",
    description:
      "Win a non-forfeit ranked duel where Grenade Launcher is your highest-damage weapon (min. 300 dmg).",
    tier: "gold",
    category: "weapon",
    isSecret: false,
  },
  {
    id: "spam_artist",
    name: "Spam Artist",
    description: "Deal 800+ Plasmagun damage in a single ranked duel.",
    tier: "bronze",
    category: "weapon",
    isSecret: false,
  },
  {
    id: "up_close_and_personal",
    name: "Up Close & Personal",
    description:
      "Win a non-forfeit ranked duel where Riotgun is your #1 or #2 damage weapon (min. 300 dmg).",
    tier: "silver",
    category: "weapon",
    isSecret: false,
  },
  {
    id: "knife_to_electrobolt_fight",
    name: "Bring a Knife to an Electrobolt Fight",
    description: "Deal 250+ Gunblade damage in a single ranked duel.",
    tier: "gold",
    category: "weapon",
    isSecret: false,
  },
  {
    id: "swiss_army_knife",
    name: "Swiss Army Knife",
    description:
      "Deal damage with all 8 weapons (GB, MG, RG, GL, RL, PG, LG, EB) and win a non-forfeit ranked duel.",
    tier: "gold",
    category: "weapon",
    isSecret: false,
  },
  {
    id: "minimalist",
    name: "Minimalist",
    description:
      "Win a non-forfeit ranked duel while dealing damage with 2 or fewer weapon types.",
    tier: "gold",
    category: "weapon",
    isSecret: false,
  },
  {
    id: "lead_hose",
    name: "Lead Hose",
    description: "Deal 600+ Machinegun damage in a single ranked duel.",
    tier: "bronze",
    category: "weapon",
    isSecret: false,
  },

  // Item Control (7)
  {
    id: "clockwork",
    name: "Clockwork",
    description: "Collect 12 or more Mega Healths in a single ranked duel.",
    tier: "silver",
    category: "control",
    isSecret: false,
  },
  {
    id: "iron_curtain",
    name: "Iron Curtain",
    description: "Collect 14 or more Red Armors in a single ranked duel.",
    tier: "silver",
    category: "control",
    isSecret: false,
  },
  {
    id: "total_lockout",
    name: "Total Lockout",
    description:
      "Control 75% or more of all Mega Healths and Red Armors in a non-forfeit ranked duel (min. 15 total).",
    tier: "gold",
    category: "control",
    isSecret: false,
  },
  {
    id: "starvation_diet",
    name: "Starvation Diet",
    description:
      "Win a non-forfeit ranked duel while holding your opponent to 0 Mega Healths and 0 Red Armors.",
    tier: "diamond",
    category: "control",
    isSecret: false,
  },
  {
    id: "shard_goblin",
    name: "Shard Goblin",
    description: "Collect 30 or more Armor Shards in a single ranked duel.",
    tier: "bronze",
    category: "control",
    isSecret: false,
  },
  {
    id: "scrapper",
    name: "Scrapper",
    description:
      "Win a non-forfeit ranked duel despite collecting fewer Mega Healths and fewer Red Armors than your opponent.",
    tier: "silver",
    category: "control",
    isSecret: false,
  },
  {
    id: "brick_wall",
    name: "Brick Wall",
    description:
      "Win a non-forfeit ranked duel while absorbing 3,500+ damage taken.",
    tier: "silver",
    category: "control",
    isSecret: false,
  },

  // Clutch, Dominance & Grit (9)
  {
    id: "untouchable",
    name: "Untouchable",
    description:
      "Win a non-forfeit ranked duel with 0 deaths and 0 suicides.",
    tier: "diamond",
    category: "clutch",
    isSecret: false,
  },
  {
    id: "clean_sweep",
    name: "Clean Sweep",
    description:
      "Win a non-forfeit ranked duel while holding your opponent to 0 or fewer frags.",
    tier: "gold",
    category: "clutch",
    isSecret: false,
  },
  {
    id: "photo_finish",
    name: "Photo Finish",
    description:
      "Win a non-forfeit ranked duel by a margin of exactly 1 frag.",
    tier: "bronze",
    category: "clutch",
    isSecret: false,
  },
  {
    id: "overtime_warrior",
    name: "Overtime Warrior",
    description: "Win a ranked duel in overtime.",
    tier: "silver",
    category: "clutch",
    isSecret: false,
  },
  {
    id: "marathon_duel",
    name: "Marathon Duel",
    description: "Win a ranked duel with at least 2 minutes of overtime.",
    tier: "gold",
    category: "clutch",
    isSecret: false,
  },
  {
    id: "glass_cannon",
    name: "Glass Cannon",
    description:
      "Win a non-forfeit ranked duel while dealing less total damage than your opponent.",
    tier: "silver",
    category: "clutch",
    isSecret: false,
  },
  {
    id: "heavy_hitter",
    name: "Heavy Hitter",
    description: "Deal 4,000+ total damage in a single ranked duel.",
    tier: "silver",
    category: "clutch",
    isSecret: false,
  },
  {
    id: "the_hard_way",
    name: "The Hard Way",
    description:
      "Win a non-forfeit ranked duel despite committing 2 or more suicides.",
    tier: "silver",
    category: "clutch",
    isSecret: false,
  },
  {
    id: "no_mercy",
    name: "No Mercy",
    description:
      "Win a non-forfeit ranked duel by a margin of 20 or more frags.",
    tier: "gold",
    category: "clutch",
    isSecret: false,
  },

  // Ladder, Rivalries & Milestones (17)
  {
    id: "calibrated",
    name: "Calibrated",
    description:
      "Complete 5 ranked matches in a region to enter its ranked leaderboard.",
    tier: "bronze",
    category: "ladder",
    isSecret: false,
  },
  {
    id: "giant_killer",
    name: "Giant Killer",
    description:
      "Defeat a calibrated opponent rated at least 200 display rating higher than you.",
    tier: "gold",
    category: "ladder",
    isSecret: false,
  },
  {
    id: "king_of_the_hill",
    name: "King of the Hill",
    description: "Reach Rank #1 on any regional overall leaderboard.",
    tier: "diamond",
    category: "ladder",
    isSecret: false,
  },
  {
    id: "home_turf",
    name: "Home Turf",
    description:
      "Reach Rank #1 on a regional map leaderboard with at least 5 calibrated players.",
    tier: "gold",
    category: "ladder",
    isSecret: false,
  },
  {
    id: "cartographer",
    name: "Cartographer",
    description:
      "Become calibrated on 5 or more registered maps within a single region.",
    tier: "silver",
    category: "ladder",
    isSecret: false,
  },
  {
    id: "transatlantic",
    name: "Transatlantic",
    description: "Become calibrated on the overall leaderboard in 2 or more regions.",
    tier: "silver",
    category: "ladder",
    isSecret: false,
  },
  {
    id: "hot_hand",
    name: "Hot Hand",
    description: "Win 5 ranked duels in a row.",
    tier: "bronze",
    category: "ladder",
    isSecret: false,
    series: "win_streak",
    seriesTarget: 5,
  },
  {
    id: "unstoppable",
    name: "Unstoppable",
    description: "Win 10 ranked duels in a row.",
    tier: "gold",
    category: "ladder",
    isSecret: false,
    series: "win_streak",
    seriesTarget: 10,
  },
  {
    id: "godlike",
    name: "Godlike",
    description: "Win 15 ranked duels in a row.",
    tier: "diamond",
    category: "ladder",
    isSecret: false,
    series: "win_streak",
    seriesTarget: 15,
  },
  {
    id: "bitter_rivals",
    name: "Bitter Rivals",
    description: "Play 10 ranked duels against the same opponent.",
    tier: "bronze",
    category: "ladder",
    isSecret: false,
  },
  {
    id: "nemesis_slain",
    name: "Nemesis Slain",
    description:
      "Defeat an opponent who had beaten you in 3 or more consecutive previous ranked duels.",
    tier: "silver",
    category: "ladder",
    isSecret: false,
  },
  {
    id: "phoenix",
    name: "Phoenix",
    description: "Win a ranked duel immediately after a losing streak of 5 or more.",
    tier: "silver",
    category: "ladder",
    isSecret: false,
  },
  {
    id: "contender_10",
    name: "Contender",
    description: "Play 10 ranked duels.",
    tier: "bronze",
    category: "ladder",
    isSecret: false,
    series: "matches_played",
    seriesTarget: 10,
  },
  {
    id: "regular_50",
    name: "Regular",
    description: "Play 50 ranked duels.",
    tier: "silver",
    category: "ladder",
    isSecret: false,
    series: "matches_played",
    seriesTarget: 50,
  },
  {
    id: "centurion_100",
    name: "Centurion",
    description: "Play 100 ranked duels.",
    tier: "gold",
    category: "ladder",
    isSecret: false,
    series: "matches_played",
    seriesTarget: 100,
  },
  {
    id: "gladiator_250",
    name: "Gladiator",
    description: "Play 250 ranked duels.",
    tier: "gold",
    category: "ladder",
    isSecret: false,
    series: "matches_played",
    seriesTarget: 250,
  },
  {
    id: "warfork_legend_500",
    name: "Warfork Legend",
    description: "Play 500 ranked duels.",
    tier: "diamond",
    category: "ladder",
    isSecret: false,
    series: "matches_played",
    seriesTarget: 500,
  },

  // Secret Badges (6)
  {
    id: "gravitys_fault",
    name: "Gravity's Fault",
    description: "Commit 3 or more suicides in a single ranked duel.",
    tier: "secret",
    category: "secret",
    isSecret: true,
  },
  {
    id: "close_but_no_cigar",
    name: "Close, But No Cigar",
    description: "Lose 3 overtime ranked duels across your career.",
    tier: "secret",
    category: "secret",
    isSecret: true,
  },
  {
    id: "pacifist_victory",
    name: "Pacifist Victory",
    description: "Win a ranked duel by opponent forfeit with 0 frags.",
    tier: "secret",
    category: "secret",
    isSecret: true,
  },
  {
    id: "night_owl",
    name: "Night Owl",
    description: "Play 10 ranked duels between 02:00 and 05:00 UTC.",
    tier: "secret",
    category: "secret",
    isSecret: true,
  },
  {
    id: "identity_crisis",
    name: "Identity Crisis",
    description: "Play ranked duels under 5 different nicknames.",
    tier: "secret",
    category: "secret",
    isSecret: true,
  },
  {
    id: "mirror_match",
    name: "Mirror Match",
    description:
      "Reach overtime with both players within 100 total damage dealt.",
    tier: "secret",
    category: "secret",
    isSecret: true,
  },

  // In-Game Highlights (9)
  {
    id: "air_mail",
    name: "Air Mail",
    description:
      "Score 2 or more midair Rocket or Grenade kills in a single ranked duel.",
    tier: "gold",
    category: "highlight",
    isSecret: false,
  },
  {
    id: "humiliation",
    name: "Humiliation",
    description: "Score a Gunblade melee killing blow in a ranked duel.",
    tier: "gold",
    category: "highlight",
    isSecret: false,
  },
  {
    id: "telefrag",
    name: "Telefrag!",
    description: "Frag an opponent via teleporter in a ranked duel.",
    tier: "gold",
    category: "highlight",
    isSecret: false,
  },
  {
    id: "comeback_kid",
    name: "The Comeback Kid",
    description:
      "Win a non-forfeit ranked duel after trailing by 5 or more frags.",
    tier: "gold",
    category: "highlight",
    isSecret: false,
  },
  {
    id: "buzzer_beater",
    name: "Buzzer Beater",
    description:
      "Score a tying or winning frag in the final 5 seconds of regulation or overtime.",
    tier: "gold",
    category: "highlight",
    isSecret: false,
  },
  {
    id: "first_blood_specialist",
    name: "First Blood Specialist",
    description: "Score the opening frag in 10 ranked duels.",
    tier: "silver",
    category: "highlight",
    isSecret: false,
  },
  {
    id: "rampage",
    name: "Rampage",
    description:
      "Achieve a 10-frag killstreak without dying in a non-forfeit ranked duel.",
    tier: "diamond",
    category: "highlight",
    isSecret: false,
  },
  {
    id: "speed_demon",
    name: "Speed Demon",
    description:
      "Score a frag while moving at 700+ ups in a ranked duel.",
    tier: "silver",
    category: "highlight",
    isSecret: false,
  },
  {
    id: "last_stand",
    name: "Last Stand",
    description: "Score a frag while at 10 HP or less in a ranked duel.",
    tier: "silver",
    category: "highlight",
    isSecret: false,
  },
];

export const ACHIEVEMENTS_BY_ID: ReadonlyMap<string, AchievementDefinition> =
  new Map(ACHIEVEMENTS.map((achievement) => [achievement.id, achievement]));

export function getAchievementById(
  id: string | null | undefined,
): AchievementDefinition | undefined {
  if (!id) {
    return undefined;
  }
  return ACHIEVEMENTS_BY_ID.get(id);
}

const TIER_RANK: Readonly<Record<AchievementTier, number>> = {
  diamond: 5,
  gold: 4,
  secret: 3,
  silver: 2,
  bronze: 1,
};

export function getAchievementTierRank(tier: AchievementTier): number {
  return TIER_RANK[tier];
}

/**
 * Picks the highest-prestige achievement title from a player's unlocked list,
 * honoring `featuredAchievementId` if present and unlocked.
 */
export function selectBestAchievementTitle(
  unlockedIds: readonly string[],
  featuredAchievementId?: string | null,
): string | null {
  if (unlockedIds.length === 0) {
    return null;
  }

  if (featuredAchievementId && unlockedIds.includes(featuredAchievementId)) {
    const featured = ACHIEVEMENTS_BY_ID.get(featuredAchievementId);
    if (featured) {
      return featured.name;
    }
  }

  let best: AchievementDefinition | null = null;
  for (const id of unlockedIds) {
    const def = ACHIEVEMENTS_BY_ID.get(id);
    if (!def) {
      continue;
    }
    if (!best || getAchievementTierRank(def.tier) > getAchievementTierRank(best.tier)) {
      best = def;
    }
  }

  return best?.name ?? null;
}
