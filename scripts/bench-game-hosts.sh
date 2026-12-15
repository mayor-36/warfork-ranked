#!/usr/bin/env bash
# Benchmark latency, jitter, packet loss, and routing paths from WSL to
# Vultr, Linode (Akamai Connected Cloud), and DigitalOcean in London and New Jersey.
#
# Note on endpoints:
#   Legacy Linode (speedtest.london.linode.com, speedtest.newark.linode.com) and
#   DigitalOcean (speedtest-lon1/nyc1/nyc3.digitalocean.com) speedtest hostnames
#   are retired or unreachable via ICMP. Regional Object Storage / Spaces endpoints
#   are used instead for Linode (gb-lon-1 / us-east-1) and DigitalOcean (lon1 / nyc3),
#   alongside Vultr's official looking-glass ping endpoints (lon-gb / nj-us).

set -uo pipefail

PING_COUNT=20
PING_INTERVAL=0.5
MTR_CYCLES=10
MTR_INTERVAL=1
RUN_WIN_TRACERT=1
QBIT_THROTTLE=1
QBIT_SSH_HOST="grumbole"
QBIT_UP_LIMIT_KIB=100
QBIT_DL_LIMIT_KIB=100
QBIT_SETTLE_SEC=4
OUT_PATH="/tmp/host-benchmark-$(date +%Y%m%d-%H%M%S).log"
OUT_DIR=""
TARGETS_FILE=""
APPEND_MD=""
RUN_TS_UTC="$(date -u '+%Y-%m-%d %H:%M:%S UTC')"

WIN_TRACERT="/mnt/c/Windows/System32/tracert.exe"
WIN_SSH="/mnt/c/Windows/System32/OpenSSH/ssh.exe"
QBIT_SAVED_STATE=""
QBIT_RESTORED=0
QBIT_BANNER_STATUS="disabled"

usage() {
  cat <<'EOF'
Usage: bench-game-hosts.sh [OPTIONS]

Run sequential IPv4 ping and MTR benchmarks against Vultr, Linode, and
DigitalOcean endpoints in London and New Jersey (or a custom targets file).

Options:
  --ping-count N       Number of ICMP echo requests per host (default: 20)
  --ping-interval SEC  Seconds between ping probes (default: 0.5)
  --mtr-cycles N       Number of MTR probe cycles per host (default: 10)
  --mtr-interval SEC   Seconds between MTR cycles; non-root requires >= 1 (default: 1)
  --no-win-tracert     Disable automatic Windows tracert.exe fallback when WSL2 NAT
                       hides intermediate MTR hops
  --no-qbit-throttle   Skip temporary qBittorrent download/upload throttling
  --qbit-ssh-host HOST SSH host alias for qBittorrent node (default: grumbole)
  --qbit-up-limit-kib N Temporary upload cap in KiB/s, >= 1 (default: 100)
  --qbit-dl-limit-kib N Temporary download cap in KiB/s, >= 1 (default: 100)
  --qbit-settle-sec N  Seconds to wait after throttling before probing (default: 4)
  --targets-file PATH  Read targets from PATH (lines of Region|Provider|Host|Note)
  --out PATH           Write full output to PATH (default: /tmp/host-benchmark-<ts>.log)
  --out-dir DIR        Write full output to DIR/run-<YYYYMMDD-HHMMSS>.log
  --append-md PATH     Append summary rows as a markdown table to PATH
  -h, --help           Show this help message and exit
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ping-count)
      PING_COUNT="${2:-}"
      shift 2
      ;;
    --ping-interval)
      PING_INTERVAL="${2:-}"
      shift 2
      ;;
    --mtr-cycles)
      MTR_CYCLES="${2:-}"
      shift 2
      ;;
    --mtr-interval)
      MTR_INTERVAL="${2:-}"
      shift 2
      ;;
    --no-win-tracert)
      RUN_WIN_TRACERT=0
      shift
      ;;
    --no-qbit-throttle)
      QBIT_THROTTLE=0
      shift
      ;;
    --qbit-ssh-host)
      QBIT_SSH_HOST="${2:-}"
      shift 2
      ;;
    --qbit-up-limit-kib)
      QBIT_UP_LIMIT_KIB="${2:-}"
      shift 2
      ;;
    --qbit-dl-limit-kib)
      QBIT_DL_LIMIT_KIB="${2:-}"
      shift 2
      ;;
    --qbit-settle-sec)
      QBIT_SETTLE_SEC="${2:-}"
      shift 2
      ;;
    --targets-file)
      TARGETS_FILE="${2:-}"
      shift 2
      ;;
    --out)
      OUT_PATH="${2:-}"
      shift 2
      ;;
    --out-dir)
      OUT_DIR="${2:-}"
      shift 2
      ;;
    --append-md)
      APPEND_MD="${2:-}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

check_deps() {
  local missing=0
  for cmd in ping getent awk; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      echo "Error: required command '$cmd' not found." >&2
      missing=1
    fi
  done
  if ! command -v mtr >/dev/null 2>&1; then
    echo "Error: 'mtr' not found. Install it in Ubuntu/Debian WSL with:" >&2
    echo "  sudo apt-get update && sudo apt-get install -y mtr-tiny" >&2
    missing=1
  fi
  if [[ "$missing" -ne 0 ]]; then
    exit 1
  fi
}

check_deps

require_int_min() {
  local name="$1" val="$2" min_val="$3"
  if [[ ! "$val" =~ ^[0-9]+$ ]] || (( val < min_val )); then
    echo "Error: ${name} must be an integer >= ${min_val} (got '${val}')." >&2
    exit 2
  fi
}

require_int_min "--qbit-up-limit-kib" "$QBIT_UP_LIMIT_KIB" 1
require_int_min "--qbit-dl-limit-kib" "$QBIT_DL_LIMIT_KIB" 1
require_int_min "--qbit-settle-sec" "$QBIT_SETTLE_SEC" 0

qbit_ssh_bin() {
  if [[ -x "$WIN_SSH" ]]; then
    printf '%s' "$WIN_SSH"
  elif command -v ssh >/dev/null 2>&1; then
    command -v ssh
  fi
}

qbit_remote_call() {
  local ssh_bin="$1"
  shift
  "$ssh_bin" "$QBIT_SSH_HOST" python3 - "$@" <<'PYEOF'
import http.cookiejar
import json
import sys
import urllib.parse
import urllib.request

CONF_PATH = "/etc/grumbole-qbit.conf"
KEYS = ("up_limit", "alt_up_limit", "dl_limit", "alt_dl_limit")


def main():
    mode = sys.argv[1]
    with open(CONF_PATH, "r", encoding="utf-8") as f:
        cfg = json.load(f)
    base = cfg["url"].rstrip("/")
    op = urllib.request.build_opener(
        urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar())
    )
    op.open(
        f"{base}/api/v2/auth/login",
        urllib.parse.urlencode(
            {"username": cfg["username"], "password": cfg["password"]}
        ).encode("utf-8"),
        timeout=15,
    )

    if mode == "apply":
        up_cap = int(sys.argv[2])
        dl_cap = int(sys.argv[3])
        prefs = json.loads(
            op.open(f"{base}/api/v2/app/preferences", timeout=15).read().decode("utf-8")
        )
        xfer = json.loads(
            op.open(f"{base}/api/v2/transfer/info", timeout=15).read().decode("utf-8")
        )
        orig = {k: int(prefs[k]) for k in KEYS}
        new_prefs = {
            "up_limit": up_cap if (orig["up_limit"] == 0 or orig["up_limit"] > up_cap) else orig["up_limit"],
            "alt_up_limit": up_cap if (orig["alt_up_limit"] == 0 or orig["alt_up_limit"] > up_cap) else orig["alt_up_limit"],
            "dl_limit": dl_cap if (orig["dl_limit"] == 0 or orig["dl_limit"] > dl_cap) else orig["dl_limit"],
            "alt_dl_limit": dl_cap if (orig["alt_dl_limit"] == 0 or orig["alt_dl_limit"] > dl_cap) else orig["alt_dl_limit"],
        }
        payload = urllib.parse.urlencode({"json": json.dumps(new_prefs)}).encode("utf-8")
        op.open(urllib.request.Request(f"{base}/api/v2/app/setPreferences", data=payload), timeout=15)
        dl_spd = int(xfer.get("dl_info_speed", 0))
        up_spd = int(xfer.get("up_info_speed", 0))
        print(
            f"OK|{orig['up_limit']}|{orig['alt_up_limit']}|{orig['dl_limit']}|{orig['alt_dl_limit']}|{dl_spd}|{up_spd}"
        )
    elif mode == "restore":
        restore_prefs = dict(zip(KEYS, (int(x) for x in sys.argv[2:6])))
        payload = urllib.parse.urlencode({"json": json.dumps(restore_prefs)}).encode("utf-8")
        op.open(urllib.request.Request(f"{base}/api/v2/app/setPreferences", data=payload), timeout=15)
        print("RESTORED")
    else:
        raise ValueError(f"Unknown mode: {mode}")


if __name__ == "__main__":
    main()
PYEOF
}

qbit_apply_throttle() {
  if [[ "$QBIT_THROTTLE" -ne 1 ]]; then
    QBIT_BANNER_STATUS="disabled (--no-qbit-throttle)"
    return 0
  fi

  local ssh_bin
  ssh_bin="$(qbit_ssh_bin)"
  if [[ -z "$ssh_bin" ]]; then
    echo "Warning: no ssh binary found; skipping qBittorrent throttle." >&2
    QBIT_BANNER_STATUS="skipped (ssh not found)"
    return 0
  fi

  local up_bytes=$(( QBIT_UP_LIMIT_KIB * 1024 ))
  local dl_bytes=$(( QBIT_DL_LIMIT_KIB * 1024 ))
  local out rc=0
  out="$(qbit_remote_call "$ssh_bin" apply "$up_bytes" "$dl_bytes" 2>&1 | tr -d '\r')" || rc=$?
  if [[ "$rc" -ne 0 || "$out" != OK\|* ]]; then
    echo "Warning: qBittorrent throttle failed (rc=${rc}): ${out}" >&2
    QBIT_BANNER_STATUS="throttle failed (continuing unthrottled)"
    QBIT_SAVED_STATE=""
    return 0
  fi

  local _ok orig_up orig_alt_up orig_dl orig_alt_dl dl_spd up_spd
  IFS='|' read -r _ok orig_up orig_alt_up orig_dl orig_alt_dl dl_spd up_spd <<<"$out"
  QBIT_SAVED_STATE="${orig_up}|${orig_alt_up}|${orig_dl}|${orig_alt_dl}"

  local dl_kib=$(( dl_spd / 1024 ))
  local up_kib=$(( up_spd / 1024 ))
  QBIT_BANNER_STATUS="capped on ${QBIT_SSH_HOST} (DL=${QBIT_DL_LIMIT_KIB} KiB/s, UL=${QBIT_UP_LIMIT_KIB} KiB/s; pre-throttle DL=${dl_kib} KiB/s, UL=${up_kib} KiB/s)"
  echo ">>> qBittorrent ${QBIT_BANNER_STATUS}; settling ${QBIT_SETTLE_SEC}s..."
  if (( QBIT_SETTLE_SEC > 0 )); then
    sleep "$QBIT_SETTLE_SEC"
  fi
}

qbit_restore() {
  if [[ "$QBIT_RESTORED" -eq 1 || -z "$QBIT_SAVED_STATE" ]]; then
    return 0
  fi
  QBIT_RESTORED=1

  local ssh_bin
  ssh_bin="$(qbit_ssh_bin)"
  if [[ -z "$ssh_bin" ]]; then
    echo "Warning: no ssh binary found; could not restore qBittorrent limits (${QBIT_SAVED_STATE})." >&2
    return 1
  fi

  local orig_up orig_alt_up orig_dl orig_alt_dl
  IFS='|' read -r orig_up orig_alt_up orig_dl orig_alt_dl <<<"$QBIT_SAVED_STATE"

  local out rc=0
  out="$(qbit_remote_call "$ssh_bin" restore "$orig_up" "$orig_alt_up" "$orig_dl" "$orig_alt_dl" 2>&1 | tr -d '\r')" || rc=$?
  local msg
  if [[ "$rc" -eq 0 && "$out" == "RESTORED" ]]; then
    msg=">>> qBittorrent limits restored on ${QBIT_SSH_HOST} (up=${orig_up}, alt_up=${orig_alt_up}, dl=${orig_dl}, alt_dl=${orig_alt_dl})."
  else
    msg="Warning: failed to restore qBittorrent limits on ${QBIT_SSH_HOST} (rc=${rc}): ${out}"
  fi
  echo "$msg"
  if [[ -f "$OUT_PATH" ]]; then
    echo "$msg" >> "$OUT_PATH"
  fi
}

if [[ -n "$OUT_DIR" ]]; then
  OUT_PATH="${OUT_DIR%/}/run-$(date -u +%Y%m%d-%H%M%S).log"
fi

if [[ -z "$OUT_PATH" ]]; then
  echo "Error: --out requires a non-empty path." >&2
  exit 2
fi
mkdir -p "$(dirname "$OUT_PATH")"

TARGETS=(
  "London|Vultr|lon-gb-ping.vultr.com|Official looking-glass ping host (lon-gb)"
  "London|Linode|gb-lon-1.linodeobjects.com|Akamai/Linode London Object Storage (gb-lon)"
  "London|DigitalOcean|lon1.digitaloceanspaces.com|DigitalOcean London Spaces (LON1)"
  "New Jersey|Vultr|nj-us-ping.vultr.com|Official looking-glass ping host (nj-us)"
  "New Jersey|Linode (Newark)|us-east-1.linodeobjects.com|Akamai/Linode Newark Object Storage (us-east)"
  "New Jersey|DigitalOcean (NYC3)|nyc3.digitaloceanspaces.com|DigitalOcean NYC3 Spaces (North Bergen, NJ)"
)

if [[ -n "$TARGETS_FILE" ]]; then
  if [[ ! -r "$TARGETS_FILE" ]]; then
    echo "Error: targets file not found or unreadable: $TARGETS_FILE" >&2
    exit 2
  fi
  TARGETS=()
  while IFS= read -r raw_line || [[ -n "$raw_line" ]]; do
    line="${raw_line%$'\r'}"
    [[ -z "${line//[[:space:]]/}" ]] && continue
    [[ "$line" =~ ^[[:space:]]*# ]] && continue
    TARGETS+=("$line")
  done < "$TARGETS_FILE"
  if [[ "${#TARGETS[@]}" -eq 0 ]]; then
    echo "Error: targets file contains 0 valid target lines: $TARGETS_FILE" >&2
    exit 2
  fi
fi

declare -a SUMMARY_ROWS=()

run_benchmark() {
  echo "================================================================================"
  echo "Game Server Host Network Benchmark (WSL)"
  echo "Timestamp     : ${RUN_TS_UTC}"
  echo "Ping Settings : count=${PING_COUNT}, interval=${PING_INTERVAL}s, timeout=2s (IPv4)"
  echo "MTR Settings  : cycles=${MTR_CYCLES}, interval=${MTR_INTERVAL}s, max-hops=20, grace=1s (IPv4)"
  echo "qBittorrent   : ${QBIT_BANNER_STATUS}"
  echo "Log File      : ${OUT_PATH}"
  echo "================================================================================"
  echo ""

  for entry in "${TARGETS[@]}"; do
    IFS='|' read -r region provider host note <<<"$entry"

    echo "--------------------------------------------------------------------------------"
    echo "[${region}] ${provider} -> ${host}"
    echo "Notes: ${note}"

    local ip
    ip="$(getent ahostsv4 "$host" | awk 'NR==1{print $1}')"
    if [[ -z "$ip" ]]; then
      echo "DNS  : FAILED (could not resolve IPv4)"
      echo ""
      SUMMARY_ROWS+=("${region}|${provider}|${host}|NO_DNS|N/A|N/A|N/A|N/A|N/A|N/A|N/A|N/A")
      continue
    fi
    echo "IPv4 : ${ip}"
    echo ""

    # 1. Ping test
    echo ">>> Running ping (-4 -c ${PING_COUNT} -i ${PING_INTERVAL} -W 2 ${ip})..."
    local ping_out ping_loss ping_min ping_avg ping_max ping_mdev
    ping_out="$(ping -4 -c "$PING_COUNT" -i "$PING_INTERVAL" -W 2 "$ip" 2>&1 || true)"
    echo "$ping_out"
    echo ""

    ping_loss="$(awk '/packet loss/ {for (i=1; i<=NF; i++) if ($i ~ /%$/) {gsub(/,/, "", $i); print $i; exit}}' <<<"$ping_out")"
    [[ -z "$ping_loss" ]] && ping_loss="N/A"

    local rtt_stats
    rtt_stats="$(awk -F'= ' '/rtt min\/avg\/max\/mdev/ {split($2, a, " "); split(a[1], b, "/"); printf "%s|%s|%s|%s", b[1], b[2], b[3], b[4]; exit}' <<<"$ping_out")"
    if [[ -n "$rtt_stats" ]]; then
      IFS='|' read -r ping_min ping_avg ping_max ping_mdev <<<"$rtt_stats"
      ping_min="${ping_min}ms"
      ping_avg="${ping_avg}ms"
      ping_max="${ping_max}ms"
      ping_mdev="${ping_mdev}ms"
    else
      ping_min="N/A"
      ping_avg="N/A"
      ping_max="N/A"
      ping_mdev="N/A"
    fi

    # 2. MTR test
    echo ">>> Running mtr (-4 -n -z --report --report-wide -c ${MTR_CYCLES} -i ${MTR_INTERVAL} -G 1 -m 20 ${ip})..."
    local mtr_out
    mtr_out="$(mtr -4 -n -z --report --report-wide -c "$MTR_CYCLES" -i "$MTR_INTERVAL" -G 1 -m 20 "$ip" 2>&1 || true)"
    echo "$mtr_out"
    echo ""

    local mtr_hops mtr_end_loss mtr_end_avg mtr_interm_visible
    mtr_hops="$(awk '/^[[:space:]]*[0-9]+\./ {c++} END {print c+0}' <<<"$mtr_out")"

    local mtr_last_parsed
    mtr_last_parsed="$(awk '
      /^[[:space:]]*[0-9]+\./ { last=$0 }
      END {
        if (last == "") { print "N/A|N/A"; exit }
        n = split(last, f, /[[:space:]]+/)
        if (f[n-7] == "???") { print "100.0%|N/A"; exit }
        loss = f[n-6]
        if (loss !~ /%$/) loss = loss "%"
        avg = f[n-3] "ms"
        printf "%s|%s", loss, avg
      }
    ' <<<"$mtr_out")"
    IFS='|' read -r mtr_end_loss mtr_end_avg <<<"$mtr_last_parsed"

    mtr_interm_visible="$(awk '
      /^[[:space:]]*[0-9]+\./ { lines[++n]=$0 }
      END {
        vis=0
        for (i=2; i<n; i++) {
          m = split(lines[i], f, /[[:space:]]+/)
          if (f[m-7] != "???") vis++
        }
        print vis+0
      }
    ' <<<"$mtr_out")"

    local hop_summary="${mtr_hops} (mtr)"

    # 3. Auto-supplement with Windows tracert.exe if WSL2 NAT hides intermediate hops
    if [[ "$mtr_interm_visible" -eq 0 && "$RUN_WIN_TRACERT" -eq 1 && -x "$WIN_TRACERT" ]]; then
      echo ">>> Note: WSL2 NAT hid intermediate MTR hops (all ???). Running Windows tracert.exe for hop visibility..."
      local tracert_out tracert_hops
      tracert_out="$("$WIN_TRACERT" -d -h 20 -w 500 "$ip" 2>&1 | tr -d '\r' || true)"
      echo "$tracert_out"
      echo ""
      tracert_hops="$(awk '/^[[:space:]]*[0-9]+[[:space:]]+/ {c++} END {print c+0}' <<<"$tracert_out")"
      if [[ "$tracert_hops" -gt 0 ]]; then
        hop_summary="${tracert_hops} (tracert)"
      fi
    fi

    SUMMARY_ROWS+=("${region}|${provider}|${host}|${ip}|${ping_loss}|${ping_min}|${ping_avg}|${ping_max}|${ping_mdev}|${mtr_end_loss}|${mtr_end_avg}|${hop_summary}")
  done

  echo "================================================================================"
  echo "SUMMARY COMPARISON TABLE"
  echo "================================================================================"

  local current_region=""
  for row in "${SUMMARY_ROWS[@]}"; do
    IFS='|' read -r r_region r_prov r_host r_ip r_loss r_min r_avg r_max r_mdev r_mloss r_mavg r_hops <<<"$row"
    if [[ "$r_region" != "$current_region" ]]; then
      current_region="$r_region"
      echo ""
      echo "--- ${current_region} ---"
      printf "%-20s %-28s %-16s %-8s %-9s %-9s %-9s %-9s %-10s %-10s %s\n" \
        "Provider" "Endpoint" "IPv4" "Loss" "Min" "Avg" "Max" "Jitter" "MTR Loss" "MTR Avg" "Hops"
      printf "%-20s %-28s %-16s %-8s %-9s %-9s %-9s %-9s %-10s %-10s %s\n" \
        "--------------------" "----------------------------" "----------------" "--------" "---------" "---------" "---------" "---------" "----------" "----------" "------------"
    fi
    printf "%-20s %-28s %-16s %-8s %-9s %-9s %-9s %-9s %-10s %-10s %s\n" \
      "$r_prov" "$r_host" "$r_ip" "$r_loss" "$r_min" "$r_avg" "$r_max" "$r_mdev" "$r_mloss" "$r_mavg" "$r_hops"
  done
  echo ""
  if [[ -n "$APPEND_MD" ]]; then
    mkdir -p "$(dirname "$APPEND_MD")"
    if [[ ! -s "$APPEND_MD" ]]; then
      {
        echo "# Game Host Peak Benchmark Ledger"
        echo ""
        echo "| Timestamp (UTC) | Region | Provider | Endpoint | IPv4 | Ping Loss | Min | Avg | Max | Jitter | MTR Loss | MTR Avg | Hops |"
        echo "|---|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|"
      } > "$APPEND_MD"
    fi
    for row in "${SUMMARY_ROWS[@]}"; do
      IFS='|' read -r r_region r_prov r_host r_ip r_loss r_min r_avg r_max r_mdev r_mloss r_mavg r_hops <<<"$row"
      echo "| ${RUN_TS_UTC} | ${r_region} | ${r_prov} | ${r_host} | ${r_ip} | ${r_loss} | ${r_min} | ${r_avg} | ${r_max} | ${r_mdev} | ${r_mloss} | ${r_mavg} | ${r_hops} |" >> "$APPEND_MD"
    done
    echo "Appended ${#SUMMARY_ROWS[@]} rows to: ${APPEND_MD}"
  fi
  echo "Benchmark complete. Full log saved to: ${OUT_PATH}"
}

trap 'qbit_restore' EXIT
trap 'qbit_restore; exit 130' INT
trap 'qbit_restore; exit 143' TERM

qbit_apply_throttle

run_benchmark 2>&1 | tee "$OUT_PATH"
bench_rc="${PIPESTATUS[0]}"

qbit_restore
exit "$bench_rc"
