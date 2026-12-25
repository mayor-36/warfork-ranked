---
title: "Competitions & Duel Cups"
shortTitle: "Competitions"
description: "Simple step-by-step guide to joining, playing, hosting, and managing 1v1 Duel Cups on Warfork Ranked via the web, Discord, and in-game servers."
order: 5
---

# Competitions & Duel Cups

The [Competitions](/competitions) section hosts **1v1 Duel Cups** on Warfork Ranked with Single and Double Elimination brackets, check-in and waitlists, OpenSkill seeding, automatic match-result tracking, Discord announcements, in-game server commands, and full-series VOD rendering.

## Quick Start for Players

### 1. Find a Cup & Register

1. Open [Competitions](/competitions) and filter by **Type**, **Status** (`Upcoming / Open`, `Live`, `Completed`), or **Region** (`EU` / `NA`).
2. Open a cup page (`/competitions/<slug>`), sign in with Steam, and click **Register for Cup**.
3. Prefer Discord? Link your Steam account once at [/profile](/profile) with `/link`, then run `/cup join <slug>`.

- **Waitlist:** If all main roster spots are full, registering places you on the ordered waitlist.
- **Eligibility:** Accounts with an active Warfork Ranked ban cannot register or check in.

### 2. Check In Before Launch

Check-in opens shortly before the scheduled start time (default **30 minutes** before start; all times display automatically in your local timezone).

- Click **Check In Now** on the cup page, click the **Check In** button in Discord, or run `/cup checkin <slug>`.
- **Waitlisted players should check in too.** When check-in closes, checked-in main-roster players receive priority up to the player cap, and any open spots are filled by checked-in waitlisted players in signup order.

### 3. Find Your Match & Join a Server

Once the host launches the bracket, open the **Bracket** tab on the cup page:

- Drag to pan, use `+` / `-` (or `Ctrl` + scroll) to zoom, and click any match to view scores, demos, and VODs.
- When your match is ready, the Discord bot pings and DMs both linked players with `/connect` and `steam://connect/` links for an auto-assigned server.
- If all servers were busy when the match became ready, click **Retry Server Assign** in Discord or join any open server listed on the cup page.

### 4. Play Your Series

Play your maps normally on **any** Warfork Ranked Duel server — matches are tracked regardless of server region.

- Completed decisive human duels (including forfeits; bots and draws are excluded) attach automatically to your bracket match as long as the map is in the cup's mappool (unless the host enabled **any map**).
- Your series advances automatically as soon as a player reaches the required map wins (`Bo1` = 1, `Bo3` = 2, `Bo5` = 3).

### 5. Review Match History, Demos & VODs

- Switch to **Participants & Seeds** to inspect seeds and rating snapshots, or **Match History** to browse every map played in the cup.
- Click any bracket match to open individual `/matches/[id]` stat pages, download `.wfdz22` demos (see [Playing & Downloading Demos](/docs/demos)), download a rendered full-series MP4 VOD (available for **7 days**), or open a permanent YouTube/Twitch/Vimeo link.

---

## In-Game Server Commands (`duel_ranked`)

All Warfork Ranked Duel servers support map-pool and series-lock votes so cup matches run smoothly across map changes:

| Command | Where | What It Does |
| :--- | :--- | :--- |
| `callvote mappool <slug>` | Chat / Console | Switches the server to a cup's (or pickup's) map pool and enforces it across map changes. Use `callvote mappool default` to return to the default pool. |
| `mappools` | Console | Prints the currently active map pool along with all available pool slugs and maps. |
| `callvote series <bo1\|bo3\|bo5>` | Chat / Console | Locks the two current duelists into the Arena across map changes, disables the challenger queue, blocks spectators from joining teams, and announces the running score after each map. |
| `series` | Console | Prints the active series format and running score. |

- **Cancelling or auto-resetting:** Run `callvote series bo1` to cancel an active series early. Series automatically reset when completed, if a participant is absent for **120 seconds**, or if the server is empty for **60 seconds**. Custom map pools also reset to `default` after **60 seconds** empty.

---

## Discord Bot Commands (`/cup`)

Player commands (`join`, `leave`, `checkin`) require linking your Steam account first: sign in at [/profile](/profile), copy your `WFR-XXXX-XXXX` code, and run `/link code:<WFR-XXXX-XXXX>`.

| Command | Who Can Use It | Description |
| :--- | :--- | :--- |
| `/cup list` | Anyone | Lists upcoming, open, and live Duel cups. |
| `/cup info <cup>` | Anyone | Shows cup details with interactive **Register**, **Withdraw**, and **Check In** buttons. |
| `/cup join <cup>` | Linked players | Registers you for the cup (or places you on the waitlist). |
| `/cup leave <cup>` | Linked players | Withdraws your registration before the bracket is locked. |
| `/cup checkin <cup>` | Linked players | Checks you in while the check-in window is open. |
| `/cup bracket <cup>` | Anyone | Displays current matchups, live series scores, and a link to the bracket. |
| `/cup bind <cup>` | Creator, co-admins, Discord **Manage Channels** admins (published cups), or staff | Binds the current channel to receive automated cup announcements. |
| `/cup unbind <cup>` | Same as `/cup bind` | Stops cup announcements in the current channel. |
| `/cup provision <cup> <match_key>` | Creator, co-admins, or linked staff | Manually assigns or retries a game server for a bracket match (e.g., `W1-1`, `GF-1`). |

Bound channels and linked players' DMs automatically receive:

- **Check-in reminders** with a one-click **Check In** button.
- **Match Ready alerts** mentioning both players with `/connect` and `steam://connect/` links (and a **Retry Server Assign** button if servers are full).
- **Series results** as matches finish, plus the final **Champion / Runner-Up / 3rd Place** podium when the cup ends.

---

## Hosting & Managing a Cup (For Organizers)

### Getting Organizer Access

Ask Warfork Ranked staff to enable organizer permissions on your Steam account. Once approved, click **Host Console** on [Competitions](/competitions) or go directly to [/competitions/manage](/competitions/manage).

### Step 1 — Create a Draft Cup

On [/competitions/manage](/competitions/manage), fill out the **Create Cup (1v1 Duel)** form:

- **Title & URL Slug:** Slug must be `3–48` lowercase letters, numbers, or hyphens (for example, `winter-eu-cup-1`).
- **Format:** **Single Elimination** (with an optional **3rd-place decider match**) or **Double Elimination** (with an optional **Grand Finals bracket reset** so `GF-2` activates only if the Losers Bracket champion wins `GF-1`).
- **Seeding Mode:** **Auto (OpenSkill ordinal)** or **Manual**.
- **Super-Region & Sub-Regions:** Choose **EU** or **NA** and select one or more sub-regions within it (EU and NA cannot be mixed). Auto-seeding pulls ratings strictly from the selected regions, while match results still auto-pull from any server region.
- **Schedule & Capacity:** Set the UTC start time, check-in window (`5–240` minutes), and Min/Max players (`2–128`).
- **Mappool:** Pick `1–32` active Duel maps, or clone from an existing pickup mappool preset.
- **Best-Of Rules & Options:** Set a default `Bo1` / `Bo3` / `Bo5` plus optional overrides per stage (Quarter-Finals, Semis, Finals, etc.), and toggle **Auto-provision servers via Discord bot** or **Allow auto-pull from any map**.

Click **Create Draft Cup** to open your cup's management console at `/competitions/<slug>/manage`.

### Step 2 — Run the Cup Lifecycle

In the **Lifecycle & Settings** tab, advance your cup through each stage:

1. **Publish & Open Registration** — Makes the cup public on `/competitions` and opens signups.
2. **Open Check-In** — Starts check-in and notifies bound Discord channels and registered players.
3. **Close Check-In** — Locks check-in so you can finalize seeds.
4. **Generate & Lock Bracket** — Creates the bracket and starts the cup.

> **Fewer than minimum players checked in?** If check-in closes with fewer players than your configured minimum (and at least 2 checked in), the console pauses and lets you **Start Anyway**, **Delay Start**, or **Cancel Cup**.

You can also bind a Discord channel at any time using `/cup bind <slug>`, and unbind channels from either Discord or the **Lifecycle & Settings** tab.

### Step 3 — Manage Roster, Co-Admins & Seeding

In the **Roster, Admins & Seeding** tab:

- **Co-Admins:** The cup creator (or site staff) can add or remove Co-Admins by SteamID64 to help operate the event.
- **Roster Controls:** Manually add players by SteamID64, check in or uncheck players, remove registrations before lock, or DQ/reinstate players.
- **Seeding:** Click **Preview** or **Apply Auto-Seed** to rank players by their highest conservative OpenSkill `ordinal` (`μ − 3σ`) across the cup's selected regions (unrated players are randomized at the bottom). Before locking the bracket, drag handles or use the up/down buttons and click **Save Manual Seed Order** to adjust any seed.

### Step 4 — Live Matches & Manual Overrides

In the **Matches & Overrides** tab, matches update and advance automatically as games finish on Warfork Ranked servers. Whenever you need to intervene, open any match to:

- Change **Best-Of** (`Bo1` / `Bo3` / `Bo5`) for an entire round or a single match.
- Click **Provision Server** or **Retry Server Assign** to assign an open Duel server.
- Manually enter or replace map scores, link an existing `/matches/[id]`, unlink a misattached game, or award a **Walkover / DQ**.
- **Safe downstream reset:** If editing a completed match changes its winner, the console lists every affected downstream match and asks for confirmation before resetting them.

### Step 5 — Stitched Series VODs & External Links

In the **VOD Manager** tab (or on any match in **Matches & Overrides**):

1. Select a bracket match with linked demos and choose:
   - **Camera / POV:** `Warfork Auto-Chase`, `Player 1 POV`, or `Player 2 POV`.
   - **Quality / Codec:** `720p60 (H.264)` or `1080p60 (HEVC)`.
   - **Render Preset** and whether to include **3-second map transition title cards**.
2. Click **Queue VOD Render**. Series VODs render strictly behind highlight clips and are capped at **1 active render per cup** (**2 globally**).
3. Once ready, download the stitched MP4 (stored for **7 days**), click **Copy Chapters** to paste YouTube timestamps directly into a video description, and save your permanent **External VOD URL** (YouTube, Twitch, or Vimeo) on the match.

---

## For Site Staff (`/admin/competitions`)

Warfork Ranked moderators, operators, and owners have access to `/admin/competitions` to:

- **Manage Organizer Permissions:** Grant, update allowed competition types and active cup limits, or revoke host permissions by SteamID64 (all changes are audit-logged).
- **Oversee All Competitions:** Inspect, open management controls for, or cancel any competition on the site.
- **Monitor the VOD Queue:** Track storage usage and cancel or retry queued or failed series VOD renders.
