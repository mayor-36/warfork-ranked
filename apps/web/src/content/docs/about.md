---
title: "About Warfork Ranked"
shortTitle: "About"
description: "What Warfork Ranked tracks, how matches are recorded, and the open-source architecture behind warforkranked.com."
order: 1
---

# About Warfork Ranked

**Warfork Ranked** (`warforkranked.com`) is an open-source (MIT-licensed) competitive match-tracking, OpenSkill rating, and demo archival platform for the arena FPS **Warfork**.

## What Phase 1 Covers

Phase 1 focuses on a complete, reliable **1v1 Duel** pipeline:

- **Live Server Status:** Dedicated servers are polled over Qfusion UDP (`getstatus`) to display current map, mode, connected players, and one-click Steam launch links.
- **Structured Match Logs:** Custom Duel server rules output structured JSON match logs at match end, capturing scores, weapon accuracy, damage, item pickups, and SteamID64 identities.
- **OpenSkill Ratings:** Eligible 1v1 Duel matches update deterministic Plackett-Luce ratings stored alongside complete match-by-match rating history.
- **Demo Archival:** Server-side `.wfdz22` demos are matched to each ingested match and linked directly on every match detail page.
- **Read-Only JSON API:** Public `/api/v1/*` endpoints expose server status, leaderboards, match history, and player profiles for community tools and future Discord integrations.

## Built for Expansion

Although Phase 1 launches with 1v1 Duel, both the database schema and match-log contract are team- and gametype-agnostic so future phases can add Clan Arena, TDM, CTF, 2v2, and community features without rewriting the rating engine or historical archive.
