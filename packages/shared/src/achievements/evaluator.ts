import type {
  PlayerHighlights,
  PlayerItems,
  PlayerWeapons,
} from "../schemas/matchLog.js";
import { WEAPON_KEYS, calculateAccuracy, type WeaponKey } from "../warfork/weapons.js";
import { ACHIEVEMENTS_BY_ID } from "./catalog.js";

export interface AchievementPlayerMatchSnapshot {
  steamId: string;
  teamIndex: number;
  score: number;
  frags: number;
  deaths: number;
  suicides: number;
  damageGiven: number;
  damageTaken: number;
  items: Partial<PlayerItems>;
  weapons: PlayerWeapons;
  highlights?: PlayerHighlights | null;
}

export interface AchievementScopeState {
  displayRating: number;
  isProvisional: boolean;
  matchesPlayed: number;
  rankAfter?: number | null;
}

export interface AchievementEvaluationContext {
  isRanked: boolean;
  forfeit: boolean;
  durationSeconds: number;
  overtimeSeconds: number;
  endedAt: Date;
  won: boolean;
  lost: boolean;
  player: AchievementPlayerMatchSnapshot;
  opponent: AchievementPlayerMatchSnapshot;
  alreadyUnlockedIds: ReadonlySet<string>;
  overallBefore: AchievementScopeState;
  overallAfter: AchievementScopeState;
  oppOverallBefore: AchievementScopeState;
  mapAfter: AchievementScopeState | null;
  calibratedPlayersInRegion: number;
  calibratedPlayersOnMap: number;
  calibratedRegionsCount: number;
  calibratedMapsInRegionCount: number;
  currentWinStreak: number;
  previousLossStreak: number;
  totalRankedMatches: number;
  headToHeadMatches: number;
  previousConsecutiveLossesToOpp: number;
  overtimeLosses: number;
  nightOwlMatches: number;
  distinctCleanNames: number;
  firstBloodCount: number;
}

export interface AchievementUnlockCandidate {
  achievementId: string;
  detail: string;
  contextJson: Record<string, unknown>;
}

function weaponStats(weapons: PlayerWeapons, key: WeaponKey) {
  const s = weapons[key];
  return {
    shots: s?.shots ?? 0,
    hits: s?.hits ?? 0,
    damage: s?.damage ?? 0,
  };
}

function formatPct(hits: number, shots: number): string {
  if (shots <= 0) {
    return "0%";
  }
  return `${Math.round(calculateAccuracy(hits, shots) * 100)}%`;
}

/**
 * Evaluates all 58 Warfork Ranked achievements for one player in a single match.
 * Returns only newly unlocked achievements not already in `ctx.alreadyUnlockedIds`.
 */
export function evaluatePlayerMatchAchievements(
  ctx: AchievementEvaluationContext,
): AchievementUnlockCandidate[] {
  if (!ctx.isRanked) {
    return [];
  }

  const unlocked: AchievementUnlockCandidate[] = [];
  const add = (
    achievementId: string,
    detail: string,
    contextJson: Record<string, unknown> = {},
  ): void => {
    if (ctx.alreadyUnlockedIds.has(achievementId)) {
      return;
    }
    if (!ACHIEVEMENTS_BY_ID.has(achievementId)) {
      return;
    }
    unlocked.push({ achievementId, detail, contextJson });
  };

  const p = ctx.player;
  const opp = ctx.opponent;
  const nonForfeit = !ctx.forfeit;
  const myMh = p.items.megaHealth ?? 0;
  const myRa = p.items.redArmor ?? 0;
  const myShards = p.items.armorShards ?? 0;
  const oppMh = opp.items.megaHealth ?? 0;
  const oppRa = opp.items.redArmor ?? 0;

  // --- Weapon Mastery ---
  const eb = weaponStats(p.weapons, "eb");
  if (
    nonForfeit &&
    ctx.won &&
    eb.shots >= 10 &&
    calculateAccuracy(eb.hits, eb.shots) >= 0.5
  ) {
    add(
      "electrobolt_surgeon",
      `${formatPct(eb.hits, eb.shots)} EB accuracy (${eb.hits}/${eb.shots})`,
      { hits: eb.hits, shots: eb.shots, damage: eb.damage },
    );
  }

  const lg = weaponStats(p.weapons, "lg");
  if (
    nonForfeit &&
    ctx.won &&
    lg.damage >= 1000 &&
    lg.shots > 0 &&
    calculateAccuracy(lg.hits, lg.shots) >= 0.4
  ) {
    add(
      "welder",
      `${formatPct(lg.hits, lg.shots)} LG accuracy (${lg.damage} dmg)`,
      { hits: lg.hits, shots: lg.shots, damage: lg.damage },
    );
  }

  const rl = weaponStats(p.weapons, "rl");
  if (
    nonForfeit &&
    rl.damage >= 1200 &&
    rl.shots > 0 &&
    calculateAccuracy(rl.hits, rl.shots) >= 0.45
  ) {
    add(
      "rocket_scientist",
      `${rl.damage} RL damage at ${formatPct(rl.hits, rl.shots)} accuracy`,
      { hits: rl.hits, shots: rl.shots, damage: rl.damage },
    );
  }

  const weaponDamages = WEAPON_KEYS.map((key) => ({
    key,
    damage: weaponStats(p.weapons, key).damage,
  }));
  const sortedByDamage = [...weaponDamages].sort((a, b) => b.damage - a.damage);
  const glDamage = weaponStats(p.weapons, "gl").damage;
  const maxNonGlDamage = weaponDamages
    .filter((w) => w.key !== "gl")
    .reduce((max, w) => Math.max(max, w.damage), 0);

  if (nonForfeit && ctx.won && glDamage >= 300 && glDamage > maxNonGlDamage) {
    add("demoman", `${glDamage} Grenade Launcher damage (#1 weapon)`, {
      damage: glDamage,
    });
  }

  const pg = weaponStats(p.weapons, "pg");
  if (pg.damage >= 800) {
    add("spam_artist", `${pg.damage} Plasmagun damage`, { damage: pg.damage });
  }

  const rg = weaponStats(p.weapons, "rg");
  const rgRank = sortedByDamage.findIndex((w) => w.key === "rg");
  if (nonForfeit && ctx.won && rg.damage >= 300 && rgRank >= 0 && rgRank < 2) {
    add(
      "up_close_and_personal",
      `${rg.damage} Riotgun damage (#${rgRank + 1} weapon)`,
      { damage: rg.damage, rank: rgRank + 1 },
    );
  }

  const gb = weaponStats(p.weapons, "gb");
  if (gb.damage >= 250) {
    add("knife_to_electrobolt_fight", `${gb.damage} Gunblade damage`, {
      damage: gb.damage,
    });
  }

  const weaponsWithDamage = weaponDamages.filter((w) => w.damage > 0);
  if (nonForfeit && ctx.won && weaponsWithDamage.length === WEAPON_KEYS.length) {
    add("swiss_army_knife", "Dealt damage with all 8 weapons and won", {
      weaponCount: weaponsWithDamage.length,
    });
  }

  if (
    nonForfeit &&
    ctx.won &&
    p.frags >= 1 &&
    weaponsWithDamage.length >= 1 &&
    weaponsWithDamage.length <= 2
  ) {
    add(
      "minimalist",
      `Won using ${weaponsWithDamage.length} weapon${weaponsWithDamage.length === 1 ? "" : "s"} (${weaponsWithDamage.map((w) => w.key.toUpperCase()).join(", ")})`,
      { weapons: weaponsWithDamage.map((w) => w.key) },
    );
  }

  const mg = weaponStats(p.weapons, "mg");
  if (mg.damage >= 600) {
    add("lead_hose", `${mg.damage} Machinegun damage`, { damage: mg.damage });
  }

  // --- Item Control ---
  if (myMh >= 12) {
    add("clockwork", `${myMh} Mega Healths collected`, { megaHealth: myMh });
  }

  if (myRa >= 14) {
    add("iron_curtain", `${myRa} Red Armors collected`, { redArmor: myRa });
  }

  const myMajor = myMh + myRa;
  const totalMajor = myMajor + oppMh + oppRa;
  if (nonForfeit && totalMajor >= 15 && myMajor / totalMajor >= 0.75) {
    const pct = Math.round((myMajor / totalMajor) * 100);
    add(
      "total_lockout",
      `Controlled ${pct}% of major items (${myMajor}/${totalMajor})`,
      { myMajor, totalMajor, pct },
    );
  }

  if (nonForfeit && ctx.won && oppMh === 0 && oppRa === 0 && myMajor >= 1) {
    add(
      "starvation_diet",
      `Won with opponent at 0 MH & 0 RA (you: ${myMh} MH, ${myRa} RA)`,
      { myMh, myRa },
    );
  }

  if (myShards >= 30) {
    add("shard_goblin", `${myShards} Armor Shards collected`, {
      armorShards: myShards,
    });
  }

  if (nonForfeit && ctx.won && myMh < oppMh && myRa < oppRa) {
    add(
      "scrapper",
      `Won despite ${myMh}-${oppMh} MH and ${myRa}-${oppRa} RA`,
      { myMh, oppMh, myRa, oppRa },
    );
  }

  if (nonForfeit && ctx.won && p.damageTaken >= 3500) {
    add("brick_wall", `Won after taking ${p.damageTaken} damage`, {
      damageTaken: p.damageTaken,
    });
  }

  // --- Clutch, Dominance & Grit ---
  if (nonForfeit && ctx.won && p.deaths === 0 && p.suicides === 0) {
    add("untouchable", `Zero deaths in ${p.score}-${opp.score} win`, {
      score: p.score,
      oppScore: opp.score,
    });
  }

  if (nonForfeit && ctx.won && opp.score <= 0) {
    add("clean_sweep", `Shutout ${p.score} to ${opp.score}`, {
      score: p.score,
      oppScore: opp.score,
    });
  }

  if (nonForfeit && ctx.won && p.score - opp.score === 1) {
    add("photo_finish", `Won by 1 frag (${p.score}-${opp.score})`, {
      score: p.score,
      oppScore: opp.score,
    });
  }

  if (ctx.won && ctx.overtimeSeconds > 0) {
    add(
      "overtime_warrior",
      `Won after +${ctx.overtimeSeconds}s overtime`,
      { overtimeSeconds: ctx.overtimeSeconds },
    );
  }

  if (ctx.won && ctx.overtimeSeconds >= 120) {
    add(
      "marathon_duel",
      `Won after +${ctx.overtimeSeconds}s marathon overtime`,
      { overtimeSeconds: ctx.overtimeSeconds },
    );
  }

  if (nonForfeit && ctx.won && p.damageGiven < opp.damageGiven) {
    add(
      "glass_cannon",
      `Won with ${p.damageGiven} dmg vs opponent's ${opp.damageGiven}`,
      { damageGiven: p.damageGiven, oppDamageGiven: opp.damageGiven },
    );
  }

  if (p.damageGiven >= 4000) {
    add("heavy_hitter", `Dealt ${p.damageGiven} total damage`, {
      damageGiven: p.damageGiven,
    });
  }

  if (nonForfeit && ctx.won && p.suicides >= 2) {
    add("the_hard_way", `Won despite ${p.suicides} suicides`, {
      suicides: p.suicides,
    });
  }

  if (nonForfeit && ctx.won && p.score - opp.score >= 20) {
    add(
      "no_mercy",
      `Won by ${p.score - opp.score} frags (${p.score}-${opp.score})`,
      { margin: p.score - opp.score },
    );
  }

  // --- Ladder, Rivalries & Milestones ---
  if (!ctx.overallAfter.isProvisional) {
    add("calibrated", `Calibrated at ${ctx.overallAfter.displayRating}`, {
      displayRating: ctx.overallAfter.displayRating,
    });
  }

  const ratingGap = ctx.oppOverallBefore.displayRating - ctx.overallBefore.displayRating;
  if (
    ctx.won &&
    !ctx.oppOverallBefore.isProvisional &&
    ctx.overallAfter.matchesPlayed >= 5 &&
    ratingGap >= 200
  ) {
    add("giant_killer", `Defeated a +${ratingGap} higher-rated opponent`, {
      ratingGap,
      playerRating: ctx.overallBefore.displayRating,
      opponentRating: ctx.oppOverallBefore.displayRating,
    });
  }

  if (
    !ctx.overallAfter.isProvisional &&
    ctx.overallAfter.rankAfter === 1 &&
    ctx.calibratedPlayersInRegion >= 2
  ) {
    add(
      "king_of_the_hill",
      `Reached #1 regional rank (${ctx.overallAfter.displayRating})`,
      { displayRating: ctx.overallAfter.displayRating },
    );
  }

  if (
    ctx.mapAfter &&
    !ctx.mapAfter.isProvisional &&
    ctx.mapAfter.rankAfter === 1 &&
    ctx.calibratedPlayersOnMap >= 5
  ) {
    add(
      "home_turf",
      `Reached #1 regional map rank (${ctx.mapAfter.displayRating})`,
      { displayRating: ctx.mapAfter.displayRating },
    );
  }

  if (ctx.calibratedMapsInRegionCount >= 5) {
    add(
      "cartographer",
      `Calibrated on ${ctx.calibratedMapsInRegionCount} maps in one region`,
      { calibratedMaps: ctx.calibratedMapsInRegionCount },
    );
  }

  if (ctx.calibratedRegionsCount >= 2) {
    add(
      "transatlantic",
      `Calibrated in ${ctx.calibratedRegionsCount} regions`,
      { calibratedRegions: ctx.calibratedRegionsCount },
    );
  }

  if (ctx.currentWinStreak >= 5) {
    add("hot_hand", `${ctx.currentWinStreak} ranked wins in a row`, {
      streak: ctx.currentWinStreak,
    });
  }
  if (ctx.currentWinStreak >= 10) {
    add("unstoppable", `${ctx.currentWinStreak} ranked wins in a row`, {
      streak: ctx.currentWinStreak,
    });
  }
  if (ctx.currentWinStreak >= 15) {
    add("godlike", `${ctx.currentWinStreak} ranked wins in a row`, {
      streak: ctx.currentWinStreak,
    });
  }

  if (ctx.headToHeadMatches >= 10) {
    add("bitter_rivals", `${ctx.headToHeadMatches} ranked matches vs opponent`, {
      headToHeadMatches: ctx.headToHeadMatches,
    });
  }

  if (ctx.won && ctx.previousConsecutiveLossesToOpp >= 3) {
    add(
      "nemesis_slain",
      `Snapped a ${ctx.previousConsecutiveLossesToOpp}-match loss streak vs opponent`,
      { previousLossesToOpp: ctx.previousConsecutiveLossesToOpp },
    );
  }

  if (ctx.won && ctx.previousLossStreak >= 5) {
    add("phoenix", `Snapped a ${ctx.previousLossStreak}-match losing streak`, {
      previousLossStreak: ctx.previousLossStreak,
    });
  }

  if (ctx.totalRankedMatches >= 10) {
    add("contender_10", "10 ranked duels completed", {
      matches: ctx.totalRankedMatches,
    });
  }
  if (ctx.totalRankedMatches >= 50) {
    add("regular_50", "50 ranked duels completed", {
      matches: ctx.totalRankedMatches,
    });
  }
  if (ctx.totalRankedMatches >= 100) {
    add("centurion_100", "100 ranked duels completed", {
      matches: ctx.totalRankedMatches,
    });
  }
  if (ctx.totalRankedMatches >= 250) {
    add("gladiator_250", "250 ranked duels completed", {
      matches: ctx.totalRankedMatches,
    });
  }
  if (ctx.totalRankedMatches >= 500) {
    add("warfork_legend_500", "500 ranked duels completed", {
      matches: ctx.totalRankedMatches,
    });
  }

  // --- Secret Badges ---
  if (p.suicides >= 3) {
    add("gravitys_fault", `${p.suicides} suicides in one duel`, {
      suicides: p.suicides,
    });
  }

  if (ctx.overtimeLosses >= 3) {
    add("close_but_no_cigar", `${ctx.overtimeLosses} career overtime losses`, {
      overtimeLosses: ctx.overtimeLosses,
    });
  }

  if (ctx.won && ctx.forfeit && ctx.durationSeconds >= 60 && p.frags === 0) {
    add("pacifist_victory", "Won via forfeit with 0 frags", {
      durationSeconds: ctx.durationSeconds,
    });
  }

  if (ctx.nightOwlMatches >= 10) {
    add("night_owl", `${ctx.nightOwlMatches} matches played between 02:00-05:00 UTC`, {
      nightOwlMatches: ctx.nightOwlMatches,
    });
  }

  if (ctx.distinctCleanNames >= 5) {
    add("identity_crisis", `Played under ${ctx.distinctCleanNames} different names`, {
      distinctCleanNames: ctx.distinctCleanNames,
    });
  }

  const regDamageDiff =
    p.highlights?.regulationDamageDiff !== null &&
    p.highlights?.regulationDamageDiff !== undefined
      ? p.highlights.regulationDamageDiff
      : Math.abs(p.damageGiven - opp.damageGiven);
  if (ctx.overtimeSeconds > 0 && regDamageDiff <= 100) {
    add(
      "mirror_match",
      `Reached overtime separated by ${regDamageDiff} damage`,
      { regulationDamageDiff: regDamageDiff },
    );
  }

  // --- In-Game Highlights ---
  const h = p.highlights;
  if (h) {
    if (h.midairKills >= 2) {
      add("air_mail", `${h.midairKills} midair explosive frags`, {
        midairKills: h.midairKills,
      });
    }

    if (h.gunbladeMeleeKills >= 1) {
      add("humiliation", `${h.gunbladeMeleeKills} Gunblade melee frag`, {
        gunbladeMeleeKills: h.gunbladeMeleeKills,
      });
    }

    if (h.telefrags >= 1) {
      add("telefrag", `${h.telefrags} telefrag${h.telefrags === 1 ? "" : "s"}`, {
        telefrags: h.telefrags,
      });
    }

    if (nonForfeit && ctx.won && h.maxDeficit >= 5) {
      add("comeback_kid", `Trailed by ${h.maxDeficit} frags and won`, {
        maxDeficit: h.maxDeficit,
      });
    }

    if (h.buzzerBeater) {
      add("buzzer_beater", "Scored clutch frag in the final 5 seconds", {
        buzzerBeater: true,
      });
    }

    if (h.maxKillstreak >= 10 && nonForfeit) {
      add("rampage", `${h.maxKillstreak}-frag killstreak`, {
        maxKillstreak: h.maxKillstreak,
      });
    }

    if (h.speedKills >= 1) {
      const speedLabel = h.maxKillSpeed > 0 ? `${h.maxKillSpeed} ups` : "700+ ups";
      add("speed_demon", `Frag at ${speedLabel}`, {
        speedKills: h.speedKills,
        maxKillSpeed: h.maxKillSpeed,
      });
    }

    if (h.lowHpKills >= 1) {
      add("last_stand", "Frag while at 10 HP or less", {
        lowHpKills: h.lowHpKills,
      });
    }
  }

  if (ctx.firstBloodCount >= 10) {
    add("first_blood_specialist", `${ctx.firstBloodCount} career opening frags`, {
      firstBloodCount: ctx.firstBloodCount,
    });
  }

  return unlocked;
}
