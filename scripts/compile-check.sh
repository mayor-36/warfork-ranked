#!/usr/bin/env bash
# Automated AngelScript compile & load verification for `duel_ranked` and `dm_ranked`.
#
# Stages the gametype modules into an isolated temporary HOME directory and runs
# throwaway `wf_server.x86_64` instances on a spare port with public/HTTP/SteamAuth
# disabled, failing non-zero on any AngelScript compile error/warning or missing
# gametype initialization banner.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

CHECK_PORT="${WF_CHECK_PORT:-44490}"
CHECK_MAP="${WF_CHECK_MAP:-wfdm2}"
TIMEOUT_SEC="${WF_CHECK_TIMEOUT_SEC:-10}"
SKIP_PACKAGE=0

usage() {
  cat <<'EOF'
Usage: scripts/compile-check.sh [OPTIONS]

Runs an isolated AngelScript compile & startup check against `wf_server.x86_64`
for both `duel_ranked` and `dm_ranked`.

Options:
  --skip-package   Use existing `dist/gametype/` files instead of running `pnpm gametype:package`
  -h, --help       Show this help message and exit

Environment overrides:
  WF_SERVER_BIN         Path to `wf_server.x86_64` (default: `/home/warfork/server/wf_server.x86_64` or PATH)
  WF_CHECK_PORT         Spare UDP port for throwaway server (default: `44490`)
  WF_CHECK_MAP          Stock map to load during check (default: `wfdm2`)
  WF_CHECK_TIMEOUT_SEC  Max seconds per gametype boot (default: `10`, <= 20s total)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-package)
      SKIP_PACKAGE=1
      shift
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

locate_wf_server() {
  if [[ -n "${WF_SERVER_BIN:-}" ]]; then
    if [[ -x "${WF_SERVER_BIN}" ]]; then
      printf '%s' "${WF_SERVER_BIN}"
      return 0
    fi
    echo "Error: WF_SERVER_BIN='${WF_SERVER_BIN}' is not executable." >&2
    return 1
  fi

  if [[ -x "/home/warfork/server/wf_server.x86_64" ]]; then
    printf '%s' "/home/warfork/server/wf_server.x86_64"
    return 0
  fi

  if command -v wf_server.x86_64 >/dev/null 2>&1; then
    command -v wf_server.x86_64
    return 0
  fi

  echo "Error: Could not locate 'wf_server.x86_64'." >&2
  echo "Set WF_SERVER_BIN=/path/to/wf_server.x86_64 or install Warfork server under /home/warfork/server/." >&2
  return 1
}

if ! command -v timeout >/dev/null 2>&1; then
  echo "Error: 'timeout' command (GNU coreutils) is required." >&2
  exit 1
fi

SERVER_BIN="$(locate_wf_server)"
SERVER_BASE_DIR="$(cd "$(dirname "${SERVER_BIN}")" && pwd)"

if [[ "${SKIP_PACKAGE}" -eq 0 ]]; then
  echo ">>> Staging gametype modules via pnpm gametype:package..."
  pnpm --dir "${REPO_ROOT}" gametype:package
fi

DUEL_DIR="${REPO_ROOT}/dist/gametype/duel_ranked"
DM_DIR="${REPO_ROOT}/dist/gametype/dm_ranked"

if [[ ! -d "${DUEL_DIR}/progs" ]] || [[ ! -d "${DM_DIR}/progs" ]]; then
  echo "Error: Staged gametype files missing under dist/gametype/{duel_ranked,dm_ranked}/progs." >&2
  exit 1
fi

TMP_HOME="$(mktemp -d)"
cleanup() {
  rm -rf "${TMP_HOME}"
}
trap cleanup EXIT INT TERM

STAGE_BASEWF="${TMP_HOME}/.local/share/warfork-2.1/basewf"
mkdir -p "${STAGE_BASEWF}"

cp -r "${DUEL_DIR}/progs" "${STAGE_BASEWF}/"
cp -r "${DM_DIR}/progs" "${STAGE_BASEWF}/"
if [[ -f "${DUEL_DIR}/wf_ranked_veto_v1.pk3" ]]; then
  cp "${DUEL_DIR}/wf_ranked_veto_v1.pk3" "${STAGE_BASEWF}/"
fi

run_gametype_check() {
  local gametype="$1"
  local init_banner_regex="$2"
  local ranked_banner_regex="$3"
  local log_file="${TMP_HOME}/compile-${gametype}.log"

  echo ">>> Checking ${gametype} (port=${CHECK_PORT}, map=${CHECK_MAP}, timeout=${TIMEOUT_SEC}s)..."

  local rc=0
  (
    cd "${SERVER_BASE_DIR}"
    HOME="${TMP_HOME}" timeout --signal=TERM "${TIMEOUT_SEC}s" "${SERVER_BIN}" \
      +set fs_basepath "${SERVER_BASE_DIR}" \
      +set fs_usehomedir 1 \
      +set sv_ip "127.0.0.1" \
      +set sv_port "${CHECK_PORT}" \
      +set sv_port6 "${CHECK_PORT}" \
      +set sv_public 0 \
      +set sv_http 0 \
      +set sv_useSteamAuth 0 \
      +set sv_ip6 "" \
      +set wf_ranked_random_startmap 0 \
      +set wf_ranked_server_slug "compile-check" \
      +set g_gametype "${gametype}" \
      +map "${CHECK_MAP}" >"${log_file}" 2>&1
  ) || rc=$?

  # Allow clean exit (0) or timeout termination (124 / 143)
  if [[ "${rc}" -ne 0 && "${rc}" -ne 124 && "${rc}" -ne 143 ]]; then
    echo "Error: ${gametype} server process exited unexpectedly with code ${rc}." >&2
    cat "${log_file}" >&2 || true
    return 1
  fi

  local err_pattern='(\bERR[[:space:]]*:|\bWARN[[:space:]]*:|Failed to compile|Failed to build|Script exception|progs/gametypes/.*([Ee]rror|[Ww]arning)|Couldn'\''t load gametype|G_LoadGametypeScript.*fail|AngelScript.*([Ee]rror|[Ww]arning))'
  if grep -E -q "${err_pattern}" "${log_file}"; then
    echo "Error: AngelScript compile errors or warnings detected for ${gametype}:" >&2
    grep -E -n "${err_pattern}" "${log_file}" >&2 || true
    echo "--- Full console output (${gametype}) ---" >&2
    cat "${log_file}" >&2 || true
    return 1
  fi

  if ! grep -E -q "${init_banner_regex}" "${log_file}"; then
    echo "Error: Missing expected gametype initialization banner (${init_banner_regex}) for ${gametype}." >&2
    cat "${log_file}" >&2 || true
    return 1
  fi

  if ! grep -E -q "${ranked_banner_regex}" "${log_file}"; then
    echo "Error: Missing expected Warfork Ranked startup banner (${ranked_banner_regex}) for ${gametype}." >&2
    cat "${log_file}" >&2 || true
    return 1
  fi

  echo "OK: ${gametype} compiled and initialized cleanly."
}

run_gametype_check \
  "duel_ranked" \
  "Gametype 'Duel' initialized" \
  "\[warfork-ranked\] Match logger active"

run_gametype_check \
  "dm_ranked" \
  "Gametype 'Deathmatch \(Ranked\)' initialized" \
  "\[warfork-ranked\] DM logger active"

echo "All AngelScript compile checks passed."
