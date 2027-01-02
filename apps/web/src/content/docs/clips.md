---
title: "Clips & Automated Rendering"
description: "How in-game clip bookmarks, automatic 720p60 rendering, the timeline editor, and high-resolution HEVC exports work."
order: 4
---

# Clips & Automated Rendering

## Overview

Warfork Ranked automatically turns in-game `clip` bookmarks into Discord-ready **720p60 H.264** highlight MP4s (under 19 MB, normalized to `-16 LUFS` with full positional game audio) directly from archived server multipov `.wfdz22` demos.

## Bookmarking a Highlight In-Game

Authorized players can bind the console command `clip` (no chat command or label required):

```text
bind f7 clip
```

- **Active duelists** clip their own POV during live match play (regulation and overtime).
- **Authorized spectators** in first-person chasecam clip the chased player's POV.
- **Multi-kill burst:** Press `clip` once for the last **1 kill**, or press again within **3 seconds** to capture the last **2 to 5 kills** in a single highlight.
- Clips are capped at **60 seconds** maximum duration, **15 bookmarks per player** per match, and **60 total** per match.

## Automatic Framing & Rendering

Once the match ends and its `.wfdz22` demo is archived:

1. The worker parses the binary demo, resolves the target POV, and frames from **5 seconds before** the first included kill to **3 seconds after** the final kill (bounded by your marker and clamped to `<= 60s`).
2. Overlapping clips for the same POV within 5 seconds are merged automatically.
3. The isolated headless renderer captures frame-accurate `60 FPS` video + game audio, normalizes loudness to `-16 LUFS`, encodes a `<= 19 MB` 720p60 MP4 + WebP thumbnail, and publishes it to [/clips](/clips).

## Timeline Editor & High-Quality HEVC Exports

Sign in with Steam on any clip you created or appeared in (POV) to:

- **Trim timing** on the interactive `±60s` event timeline (showing kills, deaths, awards, and your bookmark) and queue a fresh `720p60` public re-render.
- **Delete accidental clips** permanently from the gallery.
- **Export high-resolution HEVC (`hvc1`)** at `1080p60`, `1440p60`, or `2160p60` (4K) if your account has been granted export tiers. High-resolution exports remain available for download for **7 days**.
