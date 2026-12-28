#!/usr/bin/env bash
# One-time idempotent Hub VPS setup script for the Phase 5 headless clip-renderer.
# Installs the Linux Warfork client (Steam App 1136510) into /opt/warfork-client,
# provisions persistent custom map/HUD & scratch directories owned by UID 1000
# (matching `USER node` inside docker/clip-renderer.Dockerfile), optionally copies
# custom HUD .pk3/.hud files, and syncs custom map .pk3s from R2.
set -euo pipefail

CLIENT_DIR="/opt/warfork-client"
ASSETS_DIR="/var/lib/warfork-ranked/clip-assets/basewf"
SCRATCH_DIR="/var/lib/warfork-ranked/clip-scratch"
REPO_DIR="/opt/warfork-ranked"
HUD_DIR=""
FROM_SSH=""
SKIP_CLIENT="false"
SKIP_R2_SYNC="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --client-dir)
      CLIENT_DIR="$2"; shift 2 ;;
    --assets-dir)
      ASSETS_DIR="$2"; shift 2 ;;
    --scratch-dir)
      SCRATCH_DIR="$2"; shift 2 ;;
    --repo-dir)
      REPO_DIR="$2"; shift 2 ;;
    --hud-dir)
      HUD_DIR="$2"; shift 2 ;;
    --from-ssh)
      FROM_SSH="$2"; shift 2 ;;
    --skip-client)
      SKIP_CLIENT="true"; shift ;;
    --skip-r2-sync)
      SKIP_R2_SYNC="true"; shift ;;
    -h|--help)
      cat <<'EOF'
Usage: sudo bash scripts/setup-clip-renderer-client.sh [options]
  --client-dir <path>   Warfork client install path (default: /opt/warfork-client)
  --assets-dir <path>   Persistent custom maps/HUDs dir (default: /var/lib/warfork-ranked/clip-assets/basewf)
  --scratch-dir <path>  Per-job render scratch dir (default: /var/lib/warfork-ranked/clip-scratch)
  --repo-dir <path>     Warfork Ranked repo path (default: /opt/warfork-ranked)
  --hud-dir <path>      Optional local directory containing custom .pk3/.hud files to copy
  --from-ssh <target>   Optional rsync source (e.g. deploy@172.237.100.92:/home/warfork/server/) instead of SteamCMD
  --skip-client         Skip installing/updating the Warfork client binaries
  --skip-r2-sync        Skip syncing custom map .pk3s from R2 via clip-renderer
EOF
      exit 0 ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1 ;;
  esac
done

if [[ -z "$CLIENT_DIR" || "$CLIENT_DIR" == "/" || "$CLIENT_DIR" == "/opt" || "$CLIENT_DIR" == "/home" || "$CLIENT_DIR" == "/var" ]]; then
  echo "ERROR: Refusing unsafe --client-dir value: '$CLIENT_DIR'" >&2
  exit 1
fi

echo "[1/4] Provisioning directories..."
mkdir -p "$CLIENT_DIR/basewf/huds" "$ASSETS_DIR/huds" "$SCRATCH_DIR"
chown -R 1000:1000 "$ASSETS_DIR" "$SCRATCH_DIR"

if [[ "$SKIP_CLIENT" != "true" ]]; then
  if [[ -n "$FROM_SSH" ]]; then
    echo "[2/4] Syncing Linux Warfork client from $FROM_SSH into $CLIENT_DIR..."
    rsync -av --delete \
      --exclude 'basewf/*.cfg' \
      --exclude 'basewf/dedicated_autoexec*.cfg*' \
      --exclude 'basewf/matchlogs/' \
      --exclude 'basewf/demos/' \
      "$FROM_SSH" "$CLIENT_DIR/"
  elif [[ -x "$CLIENT_DIR/warfork.x86_64" ]] && ls "$CLIENT_DIR/basewf"/data0_*.pk3 >/dev/null 2>&1; then
    echo "[2/4] Linux Warfork client already present in $CLIENT_DIR (skipping SteamCMD download)."
  else
    echo "[2/4] Installing Linux Warfork client (Steam App 1136510) via SteamCMD..."
    STEAMCMD_BIN=""
    if command -v steamcmd >/dev/null 2>&1; then
      STEAMCMD_BIN="$(command -v steamcmd)"
    elif [[ -x /opt/steamcmd/steamcmd.sh ]]; then
      STEAMCMD_BIN="/opt/steamcmd/steamcmd.sh"
    else
      dpkg --add-architecture i386 || true
      apt-get update -y
      apt-get install -y --no-install-recommends curl ca-certificates lib32gcc-s1 lib32stdc++6 tar
      mkdir -p /opt/steamcmd
      curl -fsSL https://steamcdn-a.akamaihd.net/client/installer/steamcmd_linux.tar.gz \
        | tar -xz -C /opt/steamcmd
      STEAMCMD_BIN="/opt/steamcmd/steamcmd.sh"
    fi

    "$STEAMCMD_BIN" +force_install_dir "$CLIENT_DIR" +login anonymous +app_update 1136510 validate +quit
  fi
fi

chmod -R a+rX "$CLIENT_DIR"
if [[ ! -x "$CLIENT_DIR/warfork.x86_64" ]]; then
  echo "ERROR: $CLIENT_DIR/warfork.x86_64 not found or not executable." >&2
  exit 1
fi
if ! ls "$CLIENT_DIR/basewf"/data0_*.pk3 >/dev/null 2>&1; then
  echo "ERROR: No stock data0_*.pk3 files found in $CLIENT_DIR/basewf." >&2
  exit 1
fi

if [[ -n "$HUD_DIR" ]]; then
  if [[ ! -d "$HUD_DIR" ]]; then
    echo "ERROR: --hud-dir '$HUD_DIR' does not exist or is not a directory." >&2
    exit 1
  fi
  echo "[3/4] Copying custom HUD .pk3 / .hud assets from $HUD_DIR..."
  find "$HUD_DIR" -maxdepth 1 -type f -iname '*.pk3' -exec cp -v -- {} "$ASSETS_DIR/" \;
  find "$HUD_DIR" -maxdepth 1 -type f -iname '*.hud' -exec cp -v -- {} "$ASSETS_DIR/huds/" \;
  chown -R 1000:1000 "$ASSETS_DIR"
else
  echo "[3/4] No --hud-dir provided; skipping local HUD copy."
fi

if [[ "$SKIP_R2_SYNC" != "true" && -f "$REPO_DIR/docker-compose.prod.yml" ]]; then
  if docker image inspect warfork-ranked-clip-renderer:latest >/dev/null 2>&1; then
    echo "[4/4] Syncing custom map .pk3s & HUD assets from Cloudflare R2 into $ASSETS_DIR..."
    (cd "$REPO_DIR" && docker compose -f docker-compose.prod.yml run --rm --no-TTY --no-deps clip-renderer sync-assets </dev/null)
  else
    echo "[4/4] clip-renderer Docker image not built yet; run 'docker compose -f docker-compose.prod.yml run --rm clip-renderer sync-assets' after building."
  fi
else
  echo "[4/4] Skipping R2 asset sync."
fi

echo "Done! Warfork client ready at $CLIENT_DIR; persistent assets at $ASSETS_DIR."
