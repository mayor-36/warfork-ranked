---
title: "How OpenSkill Ratings Work"
shortTitle: "Ratings"
description: "Explanation of Warfork Ranked's regional and per-map Plackett-Luce OpenSkill rating pools, mu and sigma parameters, display rating formula, and ranked Duel eligibility rules."
order: 2
---

# How OpenSkill Ratings Work

Warfork Ranked rates competitive 1v1 Duel matches using the **OpenSkill (Plackett-Luce)** Bayesian rating model, maintained **strictly per server region** and tracked for both **All Maps** and each **registered map** individually.

## Regional & Map Rating Pools (No Global Rating)

Warfork is a fast-paced arena FPS where latency heavily affects outcomes. For this reason, Warfork Ranked has **no global rating**. Instead, ratings are tracked independently per server region:

- **NA** (`na-east`) — Default view
- **EU** (`eu-west`)

Ratings are stored under canonical sub-region slugs (`na-east`, `eu-west`) so if additional regional or community-hosted servers come online (such as `na-west`, `na-central`, or `eu-east`), those regions can be enabled and labels expand automatically back to **NA-East** / **EU-West** without resetting existing ratings.

### Overall Regional Pool + Per-Map Pools

Within each region, every ranked 1v1 Duel match updates **two independent OpenSkill pools**:

1. **All Maps (`all`):** Your overall regional Duel rating across all maps played in that region.
2. **Individual Map (`wfdm2`, `wfdm12`, ...):** When a match is played on a registered map from the [Maps](/maps) catalog, your `(region, map)` rating is also updated independently. Unregistered custom maps update only the region's **All Maps** rating.

- Each `(region, map)` pool starts independently at `μ = 25.0`, `σ = 25 / 3` (`1500` display rating) — playing well on `wfdm12` does not inflate your rating on `wfdm2`.
- Playing on an out-of-region server (e.g. **EU** instead of **NA**) updates only that region's pools and leaves your home region ratings untouched.
- Your player profile displays regional cards plus a per-map rating selector and progression chart for each region.

## Skill Estimate (`μ`) and Uncertainty (`σ`)

Within each `(region, map)` pool, your rating is represented by two numbers:

- **`μ` (mu):** Your estimated true skill in that pool. Every new player starts at `μ = 25.0`.
- **`σ` (sigma):** The model's uncertainty in your skill estimate. New players start at `σ = 25 / 3 ≈ 8.333`, which shrinks as you play more ranked matches in that pool.
- **Per-match dynamics (`τ = 0.25`):** A small dynamics factor is applied on every match so `σ` settles around `~2.4` instead of collapsing toward zero for active veterans.
- **Inactivity uncertainty drift (`0.35 / day`):** Between matches in a pool, `σ` gradually widens over idle days (`√(σ² + 0.35² × days_idle)`, capped at `25 / 3`) so returning players recalibrate faster without silently losing rating while away.

## Display Rating Formula

Warfork Ranked derives your readable integer rating directly from your skill estimate `μ` centered at `1500`, while keeping uncertainty (`±σ`) and provisional match gates separate:

```text
display_rating = max(0, round(1500 + (mu - 25) * 40))
```

Separating `display_rating` from `σ` prevents new players from gaining display rating after a loss (which happens with conservative `μ - 3σ` formulas when `σ` shrinks faster than `μ` drops), prevents rating drops when `σ` widens during inactivity, and keeps low-volume players from being penalized solely for having fewer matches.

Typical reference points on this scale:

| Player Profile | `μ` | `σ` | Display Rating |
| :--- | :--- | :--- | :--- |
| Brand-new player (provisional) | `25.0` | `8.33` | `1500` |
| Developing player | `15.0` | `2.50` | `1100` |
| Settled average player | `25.0` | `2.50` | `1500` |
| Strong Duel player | `38.0` | `2.40` | `2020` |

Both your integer display rating and your underlying `μ ± σ` values are shown transparently on your player profile.

## Win / Loss / Draw Outcome Scoring

OpenSkill updates are driven strictly by **match outcome** (win, loss, or draw), not raw frag margin. This ensures players are rewarded for smart item control and defensive leads rather than farming unnecessary frags.

## Provisional Status (`< 5` All Maps / `< 3` Per Map)

- **All Maps:** Players with fewer than **5 ranked Duel matches** in a given region are marked **Provisional** on that region's overall leaderboard.
- **Individual Maps:** Players with fewer than **3 ranked Duel matches** on a specific map in a given region are marked **Provisional** on that `(region, map)` leaderboard.

Provisional players remain visible on leaderboards sorted by their display rating alongside a `[prov]` badge (`—` in the `#rank` column), while numeric leaderboard ranks (`#1, #2, #3…`) are assigned strictly across calibrated players so web, in-game, and Discord ranks match 1:1.

## Ranked Match Eligibility Rules

A Duel match is counted as **Ranked** only when all of the following conditions hold:

1. **Gametype:** 1v1 Duel (`2` teams with `1` player each).
2. **Verified Human Players:** No bots (`isBot = false`), valid 17-digit SteamID64 for both players, and two distinct Steam accounts.
3. **Minimum Duration:** At least **120 seconds** played, or at least **60 seconds** if the match ended via forfeit.

Matches that fail any check (such as bot games or early disconnects under 60 seconds) are still archived in match history with an **Unranked** badge and never modify OpenSkill ratings.
