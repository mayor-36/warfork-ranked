# Warfork Ranked — Game-Node Sidecar

Zero-dependency Python 3 (`>= 3.9`, stdlib only) daemon that runs alongside one or more `wf_server.x86_64` instances on each game node.

## Responsibilities

1. **Sub-second Match Ingest & Intermission Deltas:** Watches `<basewf>/matchlogs/*.json`, posts finished matches to `POST /api/internal/matches/ingest`, and atomically writes `<basewf>/ranked/match_result.dat` so `duel_ranked` prints before → after rating and rank deltas during post-match intermission.
2. **Regional Ratings Sync:** Polls `GET /api/internal/ratings` with `ETag` (`If-None-Match`) every 30s (plus on startup and immediately after every ingested match) and atomically writes `<basewf>/ranked/ratings.dat` followed by `<basewf>/ranked/ratings.ver`.
3. **SFTP Coexistence:** Never moves or deletes files in `matchlogs/`. The Hub's SFTP poller pairs `.wfdz22` demos onto sidecar-ingested matches and continues acting as an automatic fallback if the sidecar or HTTPS is unreachable.

## Deployment on a Game Node

1. On the Hub VPS, mint a per-server API token for each instance:
   ```bash
   docker compose -f docker-compose.prod.yml run --rm --no-TTY worker servers rotate-token --slug=na-east-duel-1 </dev/null
   ```
2. On the game node, copy `warfork_ranked_sidecar.py` to `/opt/warfork-ranked-sidecar/` and create `/etc/warfork-ranked/sidecar.json` (`chmod 600`, owned by `warfork:warfork`) based on `sidecar.example.json`.
   - For single-instance nodes (e.g. `eu-duel-1`), use `"/home/warfork/.local/share/warfork-2.1/basewf"` in `instances[0].basewfPath`.
   - For dual-instance Vultr nodes, include both `duel-1` and `duel-2` entries in `instances`.
3. Install and start `warfork-ranked-sidecar.service`:
   ```bash
   sudo cp warfork-ranked-sidecar.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now warfork-ranked-sidecar
   sudo journalctl -u warfork-ranked-sidecar -f
   ```

## Local Tests

```bash
python3 -m unittest sidecar/test_sidecar.py -v
```
