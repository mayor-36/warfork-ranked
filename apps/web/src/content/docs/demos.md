---
title: "Playing & Downloading Demos"
shortTitle: "Demos"
description: "How to download .wfdz22 server demos from Warfork Ranked and play them back inside Warfork."
order: 3
---

# Playing & Downloading Demos

Every tracked Duel server records protocol-22 compressed demo files (`.wfdz22`) that let you rewatch matches from any angle inside the Warfork client.

## 1. Download the Demo

Open any match from the [Matches](/matches) list and click the **Download Demo (`.wfdz22`)** button in the match header. If a match was just completed and is still being mirrored to storage, the matched filename is shown with an *Awaiting R2 upload* status until the upload finishes.

## 2. Place the File in `basewf/demos/`

Move the downloaded `.wfdz22` file into your Warfork `basewf/demos/` directory (create the `demos` folder if it does not exist yet):

- **Windows (Steam):** `C:\Program Files (x86)\Steam\steamapps\common\Warfork\basewf\demos\` (or `%USERPROFILE%\Documents\My Games\Warfork 2.1\basewf\demos\`)
- **Linux:** `~/.local/share/warfork-2.1/basewf/demos/`

## 3. Play the Demo in Warfork

You can play the demo in either of two ways:

1. **In-Game Menu:** Launch Warfork, open **Demos**, select the `.wfdz22` file, and click **Play**.
2. **Developer Console:** Open the console (`~` or `` ` ``) and run:

```text
/demo 2026-08-27_17-10_duel_wfdm12_example.wfdz22
```

### Useful Playback Controls

- `demo_pause` — Pause or resume playback.
- `timescale 0.5` / `timescale 1` / `timescale 2` — Slow down or speed up playback.
- `demojump +30` or `demojump 02:30` — Skip forward or jump to a specific match timestamp.
- Left-click / Right-click — Switch between player POVs and free-cam spectator mode.
