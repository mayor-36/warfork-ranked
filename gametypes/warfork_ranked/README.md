# Warfork Ranked — Server-Side `duel_ranked` & `dm_ranked` Gametypes

Server-side AngelScript `duel_ranked` gametype built on top of stock Warfork **1v1 Duel** (plus ceremonial `dm_ranked` FFA Deathmatch) so servers running `sv_pure "1"` load match logging, integrity checks, and sidecar integration without shadowing `data0_21pure.pk3`.

All custom Warfork Ranked logic lives in isolated modules under `progs/gametypes/ranked/`:

- `progs/gametypes/ranked/ranked_logger.as` — Match logging, SteamID64 verification, and native `item_health_mega` restoration.
- `progs/gametypes/ranked/ranked_ratings.as` — Scoreboard rating/rank column, `ratings`/`rank` commands, connect/match-start callouts with pre-match OpenSkill win probability, and intermission deltas.
- `progs/gametypes/ranked/ranked_moderation.as` — Enforced bans, name obscuring, and automated slur detection.
- `progs/gametypes/ranked/ranked_clips.as` — In-game `clip` bookmarking for demo-to-MP4 rendering.
- `progs/gametypes/ranked/ranked_series.as` — Multi-map series / BoN match tracking.
- `progs/gametypes/ranked/ranked_mappools.as` — Active & cup map pool enforcement (`callvote mappool`).
- `progs/gametypes/ranked/ranked_veto.as` — Coin-toss map veto, optional Bo1 post-match map vote, and `wf_ranked_veto_v1.rml` overlay configstring driver.
- `progs/gametypes/ranked/ranked_vote_filter.as` — Spectator callvote filtering (`lastActivity` management when `g_inactivity_maxtime > 0`).
- `progs/gametypes/ranked/ranked_handicap.as` — Blocks `handicap 1..90` on team join / `userinfochanged` and moves offenders to spectator on `OnThink`.
- `progs/gametypes/ranked/ranked_console_say.as` — `wf_ranked_say` cvar bridge (shared with `dm_ranked`) fixing RCON `say` word-quoting.
- `progs/gametypes/ranked/ranked_tips.as` — One-line connect welcome and rotating warmup tips (`wf_ranked_tip_idx`, optional `ranked/tips.dat`).
- `progs/gametypes/ranked/ranked_client_settings.as` — Sequential `cvarcheck` fingerprinting (`ranked/client_settings/*.json`) for smurf/ban-evasion detection.
- `progs/gametypes/duel_ranked.as` — Stock Warfork Duel with minimal `// --- WARFORK RANKED HOOK START / END ---` calls (zero Duel gameplay changes).
- `progs/gametypes/duel_ranked.gt` & `duel_ranked.gtd` — Gametype manifest and description under `g_gametype duel_ranked`.
- `ui/porkui/wf_ranked_veto_v1.rml` — Pure-safe clickable RML veto/vote overlay packaged into `wf_ranked_veto_v1.pk3`.

## Staging the Release Files

From the monorepo root:

```bash
pnpm gametype:package
```

This stages the loose `progs/gametypes/` files and `wf_ranked_veto_v1.pk3` into `dist/gametype/duel_ranked/` and `dist/gametype/dm_ranked/`.

Because every `.as` filename is unique and not present in `data0_21pure.pk3`, `sv_pure "1"` loads server-side scripts directly without client downloads, while `wf_ranked_veto_v1.pk3` (non-`pure`-suffixed) is delivered cleanly via FastDL when `wf_ranked_veto_ui "1"`.

## Automated AngelScript Compile Check (`scripts/compile-check.sh`)

Run the automated compile check on any Linux game node or Linux CI runner with `wf_server.x86_64` installed (for example after editing any `.as` or `.gt` file, before deploying to live servers):

```bash
WF_SERVER_BIN=/home/warfork/server/wf_server.x86_64 bash scripts/compile-check.sh
```

The script stages `duel_ranked` and `dm_ranked` into an isolated `mktemp -d` `HOME`, boots throwaway servers on spare port `${WF_CHECK_PORT:-44490}` with `sv_public 0`, `sv_http 0`, `sv_useSteamAuth 0`, and `sv_ip6 ""` (<=20s total), and exits non-zero on any AngelScript compile error/warning or missing initialization banner.

## Server Configuration (`server.cfg`)

See [`configs/server/ranked_duel_server.cfg`](../../configs/server/ranked_duel_server.cfg) for the canonical reference config. Ensure your Warfork dedicated server config includes:

```cfg
// Disable IPv6 binding/FastDL so dual-stack clients avoid `Pure check failed` drops
set sv_ip6 ""

// Required for ranked matches (SteamID64 authentication)
set sv_pure "1"
set sv_useSteamAuth "1"

// Required for automatic server-side .wfdz22 demo recording
set g_autorecord "1"
set g_autorecord_maxdemos "200"

// Identifies this server in match logs (must match `servers.slug` in PostgreSQL)
set wf_ranked_server_slug "eu-duel-1"

// Dedicated ranked Duel gametype & callvote exploit hardening
set g_gametype "duel_ranked"
set g_disable_vote_gametype "1"
set g_disable_vote_numbots "1"
set g_disable_vote_maxteamplayers "1"

// Enables spectator callvote filtering via `ranked_vote_filter.as`
set g_inactivity_maxtime "180"

// Interactive RML veto overlay (1 = enabled, 0 = !ban/!pick chat & console fallback)
set wf_ranked_veto_ui "1"
// Bo1 post-match map vote outside cup/series (1 = enabled by default, 0 = off)
set wf_ranked_postmatch_mapvote "1"

// Authoritative server-populated SteamID64 userinfo key (default: "steam_id")
set wf_ranked_steamid_key "steam_id"
```

## Installation

1. Copy the staged `progs` directory and `wf_ranked_veto_v1.pk3` into your dedicated non-root Warfork server's runtime `basewf/` directory (`/home/warfork/.local/share/warfork-2.1/basewf/`):

   ```bash
   scp -r dist/gametype/duel_ranked/progs dist/gametype/duel_ranked/wf_ranked_veto_v1.pk3 warfork@your.gameserver.ip:/home/warfork/.local/share/warfork-2.1/basewf/
   ```

2. Reload the map or restart the Warfork dedicated server (`map wfdm12` via RCON or systemd restart).

3. **Verify the startup banner** in the Warfork server console / logs:

   ```text
   Gametype 'Duel' initialized
   [warfork-ranked] Match logger active (serverSlug=eu-duel-1, variant=duel_ranked)
   ```

   `duel_ranked.as` automatically creates `configs/server/gametypes/duel_ranked.cfg` on first load if it does not already exist. Completed matches are written to:

   ```text
   basewf/matchlogs/{unix_ts}_duel_{map}_{rand}.json
   ```

   with `"gametype": "duel"` and `"gametypeVariant": "duel_ranked"`, and log `[warfork-ranked] Wrote match log: matchlogs/...` at match end.

### FastDL `.pk3` Client Verification (Throwaway Port)

Before rolling `wf_ranked_veto_v1.pk3` onto production ports, test FastDL delivery on a spare throwaway port (e.g. `44490/udp` + `sv_http_port 44494`, `sv_public 0`, `sv_pure 1`, `sv_ip6 ""`):

1. Connect from a client that does **not** have `wf_ranked_veto_v1.pk3` locally (`/connect <node_ip>:44490`).
2. Verify `wf_ranked_veto_v1.pk3` downloads cleanly over IPv4 HTTP FastDL with zero `Pure check failed` errors.
3. Run `callvote veto ban_first bo3` and confirm:
   - The clickable RML overlay opens for duelists.
   - Clicking a map executes `ban`/`pick` cleanly, and `Enter`/`T`/`Y` pass chat input through.
   - Closing the overlay or setting `wf_ranked_veto_ui 0` preserves `!ban` / `!pick` chat and console fallback.

### Live-Server Rollout Notes (EU & NA Fleet)

Roll out only when a server is idle:
- **Single-instance (`eu-duel-1`):** Stage `progs/` + `wf_ranked_veto_v1.pk3` into `/home/warfork/.local/share/warfork-2.1/basewf/`, apply the updated `server.cfg` cvars (`set wf_ranked_random_startmap "1"` enables choosing a random map from the active mappool once on cold boot instead of staying on `wfdm12`), and restart `warfork-server` + `warfork-ranked-sidecar`.
- **Dual-instance (`eu-lon-duel-1/2`, `na-east-duel-1/2`, `na-east-duel-3/4`):** Stage shared `progs/` + `wf_ranked_veto_v1.pk3` into `/home/warfork/server/basewf/`, update both `duel-1` and `duel-2` `server.cfg` files, and restart `warfork-ranked-sidecar`, `warfork-server@duel-1`, and `warfork-server@duel-2`.

### Native Mega Health Restoration (`duel_ranked`)

Because Warfork's `G_SpawnEntities()` checks map entity `"gametype"` filters directly against `g_gametype` (`duel_ranked`), maps that tag `item_health_mega` with `"gametype" "duel"` (`wfdm1`, `wdm1_014`, `#q3dm6`) omit it by default under `duel_ranked`.

`ranked_logger.as` restores a **100% native** `item_health_mega` via AngelScript pre-finish map entity callbacks (`misc_capture_area_indicator`, `weapon_lplasmagun`, `light`, `item_health`) before `G_Items_FinishSpawningItems()` runs—giving native pickup, 20s respawn, 15s match-start delay, bot AI goals, `pickup` score events, and HUD/spectator item timers with zero client downloads.

On affected maps you will see:

```text
[warfork-ranked] Restored native duel item_health_mega on wfdm1 at (288, -288, 192)
```

To override built-in coordinates or add additional community maps without editing `.as` scripts, create `basewf/configs/server/ranked_duel_items.cfg` with whitespace-delimited `<mapname> <x> <y> <z>` lines (comments starting with `//` are supported):

```cfg
// Optional map -> item_health_mega origin overrides for duel_ranked
wfdm1 288 -288 192
wdm1_014 -144 -720 -16
#q3dm6 -576 -256 136
```

## In-Game Ratings, Scoreboard & Console Commands

- **Scoreboard:** Replaces the `Clan` column with `Rating` showing each player's regional overall rating and leaderboard rank (`1642/#4`, `1580/P` for provisional, or `-` for unrated/bots).
- **Console Commands:** Players and spectators can run `ratings` or `rank` in the console to view all connected players' Region overall and current Map rating & rank.
- **Sidecar Sync:** Deploy and run `sidecar/warfork_ranked_sidecar.py` on each game node (see [`../../sidecar/README.md`](../../sidecar/README.md)) to populate `basewf/ranked/ratings.dat`, `ratings.ver`, and `match_result.dat` with sub-second post-match deltas during intermission.

## Verifying SteamID64 Extraction & Anti-Spoofing on a Live Server

After playing your first test match on a live `sv_useSteamAuth "1"` server, inspect the generated file in `basewf/matchlogs/*.json`:

- **Expected (Path A):** Each human player object contains `"steamId": "7656119..."` (17-digit SteamID64 string), while bots emit `"steamId": null`.
- **Mandatory Anti-Spoofing Check:** While connected to the live server as a test client, run `setu steam_id 76561198000000099` (or whatever key `wf_ranked_steamid_key` is set to) in your client console and check `status` / the resulting match log.
  - **If the engine ignores `setu` and preserves your real SteamID64:** The key is server-authoritative and safe for ranked play.
  - **If the match log records the spoofed ID (`76561198000000099`) or if human players show `"steamId": null`:** Your Warfork server build does not lock that userinfo key against client `userinfo` updates (or exposes SteamID via a different engine binding such as `client.steamId`). Do **not** enable ranked ingestion from untrusted players until `WF_Ranked_ExtractSteamId()` in `progs/gametypes/ranked/ranked_logger.as` reads a server-locked property, then re-run `pnpm gametype:package` and redeploy.
- Note: `ranked_logger.as` fails closed whenever `sv_useSteamAuth` is `"0"` or when a client's SteamID changes mid-match (`SECURITY WARNING: SteamID changed mid-match...`), emitting `"steamId": null` so the worker ingests the match safely as unranked (`is_ranked = false`) without affecting OpenSkill ratings.

## Trust Model

Any registered game server with SFTP polling enabled or a valid sidecar Bearer token is trusted by the Warfork Ranked hub to emit authoritative match logs for any SteamID64 in its configured region. Only register servers operated by trusted admins, pin SSH host keys on every node, and verify the live `sv_useSteamAuth "1"` / `setu steam_id` anti-spoofing check before enabling ranked play on a new engine build.
