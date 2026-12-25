# Warfork Ranked — Server-Side `duel_ranked` Gametype

Server-side AngelScript `duel_ranked` gametype built on top of stock Warfork **1v1 Duel** so servers running `sv_pure "1"` load the match logger without client downloads or shadowing by `data0_21pure.pk3`.

All custom match-tracking, item-pickup counting, `item_health_mega` restoration, forfeit handling, strict JSON escaping, and file output live in a single isolated module:

- `progs/gametypes/ranked/ranked_logger.as` — All Warfork Ranked match logging and item restoration logic.
- `progs/gametypes/ranked/ranked_ratings.as` — In-game scoreboard rating/rank column, `ratings`/`rank` console commands, connect/match-start callouts, and sub-second post-match delta display (backed by `sidecar/`).
- `progs/gametypes/duel_ranked.as` — Stock Warfork Duel with minimal `// --- WARFORK RANKED HOOK START / END ---` calls (zero Duel gameplay changes).
- `progs/gametypes/duel_ranked.gt` & `duel_ranked.gtd` — Gametype manifest and description loading `ranked/ranked_logger.as`, `ranked/ranked_ratings.as`, and `duel_ranked.as` under `g_gametype duel_ranked`.

## Staging the Release Files

From the monorepo root:

```bash
pnpm gametype:package
```

This stages the loose `progs/gametypes/` files into `dist/gametype/duel_ranked/progs/gametypes/`:

- `progs/gametypes/duel_ranked.gt`
- `progs/gametypes/duel_ranked.gtd`
- `progs/gametypes/duel_ranked.as`
- `progs/gametypes/ranked/ranked_logger.as`
- `progs/gametypes/ranked/ranked_ratings.as`

Because every filename is unique and not present in `data0_21pure.pk3`, `sv_pure "1"` loads them directly on the server with zero client downloads.

## Server Configuration (`server.cfg`)

Ensure your Warfork dedicated server config includes:

```cfg
// Required for ranked matches (SteamID64 authentication)
set sv_useSteamAuth "1"

// Required for automatic server-side .wfdz22 demo recording
set g_autorecord "1"
set g_autorecord_maxdemos "200"

// Identifies this server in match logs (must match `servers.slug` in PostgreSQL)
set wf_ranked_server_slug "eu-duel-1"

// Dedicated ranked Duel gametype (prevent voting back to stock duel)
set g_gametype "duel_ranked"
set g_disable_vote_gametype "1"

// Authoritative server-populated SteamID64 userinfo key (default: "steam_id")
set wf_ranked_steamid_key "steam_id"
```

## Installation

1. Copy the staged `progs` directory into your dedicated non-root Warfork server's runtime `basewf/` directory (`/home/warfork/.local/share/warfork-2.1/basewf/`):

   ```bash
   scp -r dist/gametype/duel_ranked/progs warfork@your.gameserver.ip:/home/warfork/.local/share/warfork-2.1/basewf/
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
