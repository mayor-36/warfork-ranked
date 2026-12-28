---
title: "Experience (XP) & Levels"
shortTitle: "XP & Levels"
description: "How Warfork Ranked's global all-time XP system, 21 XP reward sources, exponential level curve, forfeit rules, and in-game xp/level commands work."
order: 6
---

# Experience (XP) & Levels

Warfork Ranked tracks a **global, all-time Experience (XP) & Level** progression system on the [XP Leaderboard](/leaderboard/xp) that is completely separate from per-region OpenSkill ratings.

Unlike regional OpenSkill ladders, XP:
- **Pools globally** across all server regions (`EU-West`, `EU-East`, `NA-West`, `NA-Central`, `NA-East`).
- **Never resets** across seasons and counts continuously past Level 100.
- **Is 100% deterministic** — every XP award is backed by an immutable event ledger rebuilt identically from ranked Duel history, unlocked achievements, and completed Cups.

## Eligibility & Anti-Farming Rules

- **Eligible Matches:** Only ranked, non-hidden **1v1 Duel** matches (`is_ranked = true`, `is_hidden = false`, `gametype = 'duel'`) grant match XP. Unranked, bot, or hidden matches award `0` match XP.
- **Forfeit Rule:** If a ranked Duel ends in a forfeit, the **forfeiter** (the losing player) receives **`0` match XP** (no duel played, frag, discovery, daily, grit, or highlight XP). The **winner** still receives full match XP.
- **Achievement Parity:** Every unlocked achievement awards its tier XP 1:1 with your profile achievements (including achievements unlocked during a forfeited match).
- **Uncapped Non-Negative Frags:** Frag XP has no per-match cap and is floored at zero (`max(0, frags) * 2`), so negative scores or suicides never subtract XP.
- **Moderation Parity:** Actively banned accounts are excluded from the public [XP Leaderboard](/leaderboard/xp) and global XP rank calculations.

## Complete XP Reward Table (21 Sources · 8 Categories)

| Category | Source | Condition | XP Awarded |
| :--- | :--- | :--- | :--- |
| **Matches** | Duel Played | Complete a ranked non-hidden Duel (non-forfeiter) | `+30` |
| **Matches** | Duel Won | Win the ranked Duel | `+15` |
| **Frags** | Frags | Per frag scored (`max(0, frags)`, uncapped) | `+2 / frag` |
| **Discovery** | First Time on Map | First non-forfeit ranked Duel on a unique map | `+35` |
| **Discovery** | New Opponent | First non-forfeit ranked Duel against a unique opponent | `+15` |
| **Daily** | First Match of Day | First non-forfeit ranked Duel on a UTC calendar day | `+25` |
| **Daily** | First Win of Day | First ranked Duel win on a UTC calendar day | `+35` |
| **Grit** | Overtime Battle | Match reached overtime (`overtime_seconds > 0`, both non-forfeiters) | `+15` |
| **Grit** | Close Match | Non-overtime, non-forfeit match decided by `<= 3` frags (both players) | `+10` |
| **Grit** | Win Streak | Consecutive ranked Duel win streak `>= 2` (`+5` at 2 wins, `+5` per extra win, capped at `+25` for 6+) | `+5` to `+25` |
| **Grit** | Underdog Win | Defeat a calibrated opponent rated `>= 100` display rating above you pre-match | `+15` |
| **Highlights** | First Blood | Scored the opening frag of the match | `+3` |
| **Highlights** | Speed Kill | Per frag scored at `700+` ups | `+5 / frag` |
| **Highlights** | Low-HP Kill | Per frag scored at `<= 10` HP | `+5 / frag` |
| **Highlights** | Midair Kill | Per midair explosive frag | `+7 / frag` |
| **Highlights** | Gunblade Melee | Per Gunblade melee frag | `+8 / frag` |
| **Highlights** | Telefrag | Per telefrag | `+8 / frag` |
| **Highlights** | Buzzer Beater | Tying or winning frag in the final 5 seconds | `+8` |
| **Achievements** | Achievement Unlock | One-time per unlock: Bronze `+35`, Silver `+65`, Secret `+100`, Gold `+115`, Diamond `+165` | `+35` to `+165` |
| **Cups** | Cup Participation | Checked-in player who played `>= 1` non-bye match in a completed Cup | `+50` |
| **Cups** | Cup Podium | Completed Cup podium: 1st `+165`, 2nd `+100`, 3rd `+65` | `+65` to `+165` |

> `Overtime Battle` and `Close Match` are mutually exclusive — overtime matches award `+15` instead of stacking `+10`.

## Level Curve Formula & Milestones

Every player starts at **Level 1** with `0 XP`.

The XP required to advance from Level `L` to Level `L + 1` follows an exponential curve rounded to the nearest `10`:

```text
For 1 <= L < 100:   round_to_10(250 * 1.05^(L - 1))
For L >= 100:       31,310 XP per level (flat continuous step)
```

| Level | XP to Next Level (`L -> L+1`) | Cumulative Total XP | Approx. Ranked Duels (~85 XP avg) |
| :--- | :--- | :--- | :--- |
| **1** | `250` | `0` | 0 |
| **2** | `260` | `250` | ~3 |
| **10** | `390` | `2,760` | ~25–30 |
| **25** | `810` | `11,130` | ~115 |
| **50** | `2,730` | `49,630` | ~570 |
| **75** | `9,250` | `179,960` | ~2,100 |
| **100** | `31,310` | `621,220` | ~7,300 |
| **101+** | `31,310` (flat) | `621,220 + (L - 100) * 31,310` | +~370 / level |

## In-Game Commands & Announcements

On any Warfork Ranked Duel server:

- **`xp`** or **`level`** (in console): Prints every connected human player's current Level, Total XP, progress toward the next level (`xpIntoLevel / xpToNextLevel XP`), and Global XP Rank.
- **`rank`** / **`ratings`** and join/match-start announcements include each player's `[Lv.X]` tag alongside their regional OpenSkill rating.
- **Post-Match Summary:** After every ranked Duel, server chat prints each player's `+XXX XP` breakdown and announces `LEVEL UP! Lv X -> Lv Y` whenever a player advances a level.
