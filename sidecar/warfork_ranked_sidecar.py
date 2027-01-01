#!/usr/bin/env python3
"""
Warfork Ranked — Game-Node Sidecar Daemon (Python 3 stdlib only).

Watches `<basewf>/matchlogs/*.json` for finished matches, submits them to the
Hub's `/api/internal/matches/ingest` endpoint, and atomically writes
`<basewf>/ranked/ratings.dat`, `ratings.ver`, and `match_result.dat` for
AngelScript (`duel_ranked`) to consume with zero RCON calls.
"""

from __future__ import annotations

import argparse
import json
import logging
import math
import os
import re
import signal
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

MAX_SENT_FILES = 5000
MAX_MATCHLOG_SCAN_FILES = 4000
MAX_RETAINED_ABSENT_SENT_FILES = 200
MAX_MATCHLOG_BYTES = 256 * 1024
MAX_MOD_EVENTS_PER_BATCH = 50
MAX_CLIENT_SETTINGS_PER_BATCH = 25
MAX_BACKOFF_SEC = 30.0
INITIAL_BACKOFF_SEC = 1.0
PARTIAL_JSON_RETRY_SEC = 0.25
MAX_PARTIAL_JSON_RETRIES = 4
USER_AGENT = "warfork-ranked-sidecar/1.0"
_LOCAL_HTTP_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_REDIRECT_STATUS_CODES = frozenset({300, 301, 302, 303, 305, 307, 308})
DEFAULT_SERVER_BASEWF_PATH = Path("/home/warfork/server/basewf")
_MAP_SLUG_RE = re.compile(r"^[a-z0-9_-]{1,64}$")
_EXCLUDED_MAP_PREFIXES = ("ui_", "wftutorial", "tutorial")
MAX_SYNCED_SERVER_MAPS = 500

log = logging.getLogger("warfork_ranked_sidecar")


class RedirectBlockedError(urllib.error.URLError):
    """Raised when an internal API request receives an unexpected 3xx redirect."""


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Rejects all 3xx HTTP redirects so Bearer tokens are never forwarded or downgraded."""

    def http_error_302(
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
    ) -> Any:
        if fp is not None:
            try:
                fp.close()
            except Exception:
                pass
        raise RedirectBlockedError(f"Refusing to follow HTTP {code} redirect")

    http_error_301 = http_error_302
    http_error_303 = http_error_302
    http_error_307 = http_error_302
    http_error_308 = http_error_302


def validate_hub_url(raw_url: str) -> str:
    """Validates and normalizes `hubUrl`, requiring `https://` except on local loopback."""
    cleaned = str(raw_url).strip().rstrip("/")
    parsed = urllib.parse.urlsplit(cleaned)
    scheme = parsed.scheme.lower()
    hostname = (parsed.hostname or "").lower()

    if scheme not in ("https", "http") or not hostname:
        raise ValueError(f"Invalid hubUrl {raw_url!r}: expected https://<host>.")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("hubUrl must not contain embedded credentials.")
    if parsed.query or parsed.fragment:
        raise ValueError("hubUrl must not contain query parameters or fragments.")
    if scheme == "http" and hostname not in _LOCAL_HTTP_HOSTS:
        raise ValueError(
            f"Insecure hubUrl {raw_url!r}: https:// is required for non-loopback hosts."
        )
    return cleaned


def _extract_hub_json_error(resp_headers: dict[str, str], resp_bytes: bytes) -> str | None:
    """Returns the Hub's `error` string if the response is `application/json` with a non-empty `error`."""
    raw_ct = resp_headers.get("content-type", "")
    media_type = raw_ct.split(";", 1)[0].strip().lower()
    if media_type != "application/json":
        return None
    try:
        parsed = json.loads(resp_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    if not isinstance(parsed, dict):
        return None
    err_val = parsed.get("error")
    if isinstance(err_val, str) and err_val.strip():
        return err_val.strip()
    return None


def _has_valid_snapshot_files(dat_path: Path, ver_path: Path) -> bool:
    try:
        return (
            dat_path.is_file()
            and ver_path.is_file()
            and dat_path.stat().st_size > 0
            and ver_path.stat().st_size > 0
        )
    except OSError:
        return False


def _read_existing_etag(dat_path: Path, ver_path: Path) -> str | None:
    """Recovers the persisted snapshot version when `.dat` and `.ver` both exist and match."""
    if not _has_valid_snapshot_files(dat_path, ver_path):
        return None
    try:
        ver = ver_path.read_text(encoding="utf-8").strip()
        if not ver:
            return None
        with open(dat_path, "r", encoding="utf-8") as fh:
            first_line = fh.readline().strip()
        parts = first_line.split()
        if len(parts) >= 2 and parts[0] == "VERSION" and parts[1] == ver:
            return ver
    except OSError:
        return None
    return None


def _select_scanned_matchlogs(matchlogs_dir: Path) -> list[os.DirEntry[str]]:
    """Returns up to `min(MAX_MATCHLOG_SCAN_FILES, MAX_SENT_FILES - 1)` newest `.json` entries sorted by name."""
    dir_entries = [
        de
        for de in os.scandir(matchlogs_dir)
        if de.is_file() and de.name.lower().endswith(".json") and not de.name.startswith(".")
    ]
    scan_limit = min(MAX_MATCHLOG_SCAN_FILES, max(1, MAX_SENT_FILES - 1))
    if len(dir_entries) > scan_limit:
        def _scan_sort_key(de: os.DirEntry[str]) -> tuple[int, str]:
            try:
                return (de.stat().st_mtime_ns, de.name)
            except OSError:
                return (0, de.name)

        dir_entries = sorted(dir_entries, key=_scan_sort_key)[-scan_limit:]

    dir_entries.sort(key=lambda de: de.name)
    return dir_entries


def _list_present_matchlog_names(matchlogs_dir: Path) -> set[str] | None:
    if not matchlogs_dir.is_dir():
        return None
    try:
        return {de.name for de in _select_scanned_matchlogs(matchlogs_dir)}
    except OSError:
        return None


def _prune_sent_list(
    sent_files: list[str],
    present_names: set[str] | None,
    max_sent: int | None = None,
    max_absent: int | None = None,
) -> list[str]:
    """Prunes absent filenames before applying `MAX_SENT_FILES` so on-disk matchlogs stay tracked."""
    cap = MAX_SENT_FILES if max_sent is None else max_sent
    absent_cap = MAX_RETAINED_ABSENT_SENT_FILES if max_absent is None else max_absent

    deduped_rev: list[str] = []
    seen: set[str] = set()
    for name in reversed(sent_files):
        if name not in seen:
            seen.add(name)
            deduped_rev.append(name)
    deduped = list(reversed(deduped_rev))

    if cap <= 0:
        return []
    if present_names is None:
        return deduped[-cap:]

    present_count = sum(1 for name in deduped if name in present_names)
    absent_budget = max(0, min(absent_cap, cap - present_count))

    if absent_budget == 0:
        kept = [name for name in deduped if name in present_names]
    else:
        absent_names = [name for name in deduped if name not in present_names]
        keep_absent = set(absent_names[-absent_budget:])
        kept = [name for name in deduped if name in present_names or name in keep_absent]

    return kept[-cap:]


def sanitize_token(value: Any, fallback: str = "-") -> str:
    """Strips whitespace, quotes, comment chars (/ and *), and control chars for unquoted AngelScript tokens."""
    text = "" if value is None else str(value)
    cleaned = "".join(
        ch
        for ch in text
        if ord(ch) >= 33 and ord(ch) != 127 and ch not in ('"', "'", "/", "*")
    ).strip()
    return cleaned if cleaned else fallback


def sanitize_quoted_name(raw_name: Any, fallback: str = "Player", max_len: int = 64) -> str:
    """Sanitizes a Warfork string for safe quoted token parsing in AngelScript."""
    text = "" if raw_name is None else str(raw_name)
    cleaned = "".join(
        "'" if ch == '"' else ch
        for ch in text
        if ord(ch) >= 32 and ord(ch) != 127
    ).strip()
    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len]
    return cleaned if cleaned else fallback


def atomic_write_text(target: Path, content: str) -> None:
    """Writes `content` to a sibling temp file, fsyncs, and atomically replaces `target`."""
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target.parent / f".{target.name}.tmp.{os.getpid()}"
    try:
        with open(tmp_path, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, target)
    except Exception:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass
        raise


def _format_scope_line(steam_id: str, map_scope: str, scope_data: dict[str, Any]) -> str:
    display_rating = int(scope_data.get("displayRating", 1500))
    rank = scope_data.get("rank")
    rank_val = int(rank) if isinstance(rank, int) and rank > 0 else 0
    is_prov = 1 if scope_data.get("isProvisional", True) else 0
    matches_played = int(scope_data.get("matchesPlayed", 0))
    threshold = int(scope_data.get("provisionalThreshold", 5 if map_scope == "all" else 3))
    base = (
        f"P {sanitize_token(steam_id)} {sanitize_token(map_scope)} "
        f"{display_rating} {rank_val} {is_prov} {matches_played} {threshold}"
    )
    mu = scope_data.get("mu")
    sigma = scope_data.get("sigma")
    if (
        isinstance(mu, (int, float))
        and not isinstance(mu, bool)
        and isinstance(sigma, (int, float))
        and not isinstance(sigma, bool)
        and math.isfinite(mu)
        and math.isfinite(sigma)
    ):
        return f"{base} {float(mu):.4f} {float(sigma):.4f}"
    return base


def format_ratings_dat(snapshot: dict[str, Any]) -> tuple[str, str]:
    """Formats `/api/internal/ratings` JSON into `(version, ratings_dat_text)`."""
    version = sanitize_token(snapshot.get("version"), "0")
    region_label = sanitize_token(snapshot.get("regionLabel"), "Region")
    lines: list[str] = [f"VERSION {version} {region_label}"]

    players = snapshot.get("players") or {}
    if isinstance(players, dict):
        for steam_id in sorted(players.keys()):
            entry = players.get(steam_id)
            if not isinstance(entry, dict):
                continue
            overall = entry.get("overall")
            if isinstance(overall, dict):
                lines.append(_format_scope_line(steam_id, "all", overall))
            maps_obj = entry.get("maps")
            if isinstance(maps_obj, dict):
                for map_slug in sorted(maps_obj.keys()):
                    map_scope = maps_obj.get(map_slug)
                    if isinstance(map_scope, dict):
                        lines.append(_format_scope_line(steam_id, map_slug, map_scope))
            ach_obj = entry.get("achievements")
            if isinstance(ach_obj, dict):
                unlocked_count = int(ach_obj.get("unlockedCount", 0))
                total_count = int(ach_obj.get("totalCount", 0))
                title = sanitize_quoted_name(ach_obj.get("title"), "-", max_len=64)
                recent_list = ach_obj.get("recent")
                if isinstance(recent_list, list) and recent_list:
                    recent_joined = " | ".join(str(x) for x in recent_list[:3])
                else:
                    recent_joined = "-"
                recent_str = sanitize_quoted_name(recent_joined, "-", max_len=160)
                lines.append(
                    f'A {sanitize_token(steam_id)} {unlocked_count} {total_count} "{title}" "{recent_str}"'
                )
            xp_obj = entry.get("xp")
            if isinstance(xp_obj, dict):
                raw_level = xp_obj.get("level")
                level = (
                    int(raw_level)
                    if raw_level is not None and not isinstance(raw_level, bool)
                    else 1
                )
                raw_total_xp = xp_obj.get("totalXp")
                total_xp = (
                    int(raw_total_xp)
                    if raw_total_xp is not None and not isinstance(raw_total_xp, bool)
                    else 0
                )
                raw_into = xp_obj.get("xpIntoLevel")
                xp_into_level = (
                    int(raw_into)
                    if raw_into is not None and not isinstance(raw_into, bool)
                    else 0
                )
                raw_next = xp_obj.get("xpToNextLevel")
                xp_to_next_level = (
                    int(raw_next)
                    if raw_next is not None and not isinstance(raw_next, bool)
                    else 250
                )
                raw_rank = xp_obj.get("rank")
                xp_rank = (
                    int(raw_rank)
                    if isinstance(raw_rank, int) and not isinstance(raw_rank, bool) and raw_rank > 0
                    else 0
                )
                lines.append(
                    f"X {sanitize_token(steam_id)} {level} {total_xp} {xp_into_level} {xp_to_next_level} {xp_rank}"
                )

    return version, "\n".join(lines) + "\n"


def _scope_fields(scope: dict[str, Any] | None) -> tuple[int, int, int, int, int, int, int, int, int]:
    if not isinstance(scope, dict):
        return (0, 0, 0, 0, 0, 0, 0, 0, 0)
    before = int(scope.get("displayBefore", 0))
    after = int(scope.get("displayAfter", 0))
    delta = int(scope.get("displayDelta", 0))
    rank_before = scope.get("rankBefore")
    rank_after = scope.get("rankAfter")
    rb = int(rank_before) if isinstance(rank_before, int) and rank_before > 0 else 0
    ra = int(rank_after) if isinstance(rank_after, int) and rank_after > 0 else 0
    was_prov = 1 if scope.get("wasProvisional", False) else 0
    is_prov = 1 if scope.get("isProvisional", False) else 0
    played_after = int(scope.get("matchesPlayedAfter", 0))
    thresh = int(scope.get("provisionalThreshold", 5))
    return (before, after, delta, rb, ra, was_prov, is_prov, played_after, thresh)


def format_match_result_dat(ingest_resp: dict[str, Any], now_unix: int) -> str:
    """Formats `/api/internal/matches/ingest` JSON into `match_result.dat` text."""
    match_uuid = sanitize_token(ingest_resp.get("matchUuid"), "-")
    region_label = sanitize_token(ingest_resp.get("regionLabel"), "Region")
    map_slug = sanitize_token(ingest_resp.get("map"), "-")
    is_ranked = 1 if ingest_resp.get("isRanked", False) else 0
    reason = sanitize_token(ingest_resp.get("unrankedReason"), "-")

    lines: list[str] = [
        f"RESULT {match_uuid} {int(now_unix)} {region_label} {map_slug} {is_ranked} {reason}"
    ]

    players = ingest_resp.get("players") or []
    if isinstance(players, list):
        for player in players:
            if not isinstance(player, dict):
                continue
            steam_id = sanitize_token(player.get("steamId"), "-")
            raw_name = sanitize_quoted_name(player.get("rawName"), "Player")
            score = int(player.get("score", 0))

            reg = _scope_fields(player.get("overall"))
            map_obj = player.get("map")
            has_map = 1 if isinstance(map_obj, dict) else 0
            mp = _scope_fields(map_obj)

            lines.append(
                f'PLAYER {steam_id} "{raw_name}" {score} '
                f"{reg[0]} {reg[1]} {reg[2]} {reg[3]} {reg[4]} {reg[5]} {reg[6]} {reg[7]} {reg[8]} "
                f"{has_map} {mp[0]} {mp[1]} {mp[2]} {mp[3]} {mp[4]} {mp[5]} {mp[6]} {mp[7]} {mp[8]}"
            )

    achievements = ingest_resp.get("achievements") or []
    if isinstance(achievements, list):
        for ach in achievements:
            if not isinstance(ach, dict):
                continue
            steam_id = sanitize_token(ach.get("steamId"), "-")
            raw_name = sanitize_quoted_name(ach.get("rawName"), "Player")
            tier = sanitize_token(ach.get("tier"), "bronze").lower()
            name = sanitize_quoted_name(ach.get("name"), "Achievement", max_len=64)
            detail = sanitize_quoted_name(ach.get("detail"), "-", max_len=128)
            lines.append(
                f'ACHIEVEMENT {steam_id} "{raw_name}" {tier} "{name}" "{detail}"'
            )

    xp_items = ingest_resp.get("xp") or []
    if isinstance(xp_items, list):
        for item in xp_items:
            if not isinstance(item, dict):
                continue
            steam_id = sanitize_token(item.get("steamId"), "-")
            raw_name = sanitize_quoted_name(item.get("rawName"), "Player")
            raw_gained = item.get("xpGained")
            xp_gained = (
                int(raw_gained)
                if raw_gained is not None and not isinstance(raw_gained, bool)
                else 0
            )
            raw_lvl_before = item.get("levelBefore")
            level_before = (
                int(raw_lvl_before)
                if raw_lvl_before is not None and not isinstance(raw_lvl_before, bool)
                else 1
            )
            raw_lvl_after = item.get("levelAfter")
            level_after = (
                int(raw_lvl_after)
                if raw_lvl_after is not None and not isinstance(raw_lvl_after, bool)
                else 1
            )
            raw_total_after = item.get("totalXpAfter")
            total_xp_after = (
                int(raw_total_after)
                if raw_total_after is not None and not isinstance(raw_total_after, bool)
                else 0
            )
            summary = sanitize_quoted_name(item.get("summary"), "-", max_len=160)
            lines.append(
                f'XP {steam_id} "{raw_name}" {xp_gained} {level_before} {level_after} {total_xp_after} "{summary}"'
            )

    return "\n".join(lines) + "\n"


def format_moderation_dat(snapshot: dict[str, Any]) -> tuple[str, str]:
    """Formats `/api/internal/moderation` JSON into `(version, moderation_dat_text)`."""
    version = sanitize_token(snapshot.get("version"), "0")
    lines: list[str] = [f"VERSION {version}"]

    bans = snapshot.get("bans") or []
    if isinstance(bans, list):
        sorted_bans = sorted(
            (b for b in bans if isinstance(b, dict) and b.get("steamId")),
            key=lambda b: str(b.get("steamId")),
        )
        for ban in sorted_bans:
            steam_id = sanitize_token(ban.get("steamId"), "")
            if not steam_id:
                continue
            raw_exp = ban.get("expiresAt")
            exp_val = int(raw_exp) if isinstance(raw_exp, (int, float)) and int(raw_exp) > 0 else 0
            lines.append(f"BAN {steam_id} {exp_val}")

    allowlist = snapshot.get("allowlist") or []
    if isinstance(allowlist, list):
        for term in sorted(str(t) for t in allowlist if isinstance(t, str) and t.strip()):
            safe_term = sanitize_quoted_name(term, "", max_len=80)
            if safe_term:
                lines.append(f'ALLOW "{safe_term}"')

    slur_rules = snapshot.get("slurRules") or []
    if isinstance(slur_rules, list):
        sorted_rules = sorted(
            (r for r in slur_rules if isinstance(r, dict)),
            key=lambda r: int(r.get("id", 0)),
        )
        for rule in sorted_rules:
            rule_id = int(rule.get("id", 0))
            mode = sanitize_token(rule.get("matchMode"), "substring").lower()
            if mode not in ("substring", "word"):
                mode = "substring"
            norm_term = sanitize_quoted_name(rule.get("normalizedTerm"), "", max_len=80)
            if rule_id > 0 and norm_term:
                lines.append(f'SLUR {rule_id} {mode} "{norm_term}"')

    return version, "\n".join(lines) + "\n"


def format_clip_perms_dat(snapshot: dict[str, Any]) -> tuple[str, str]:
    """Formats `/api/internal/clips/permissions` JSON into `(version, clip_perms_dat_text)`."""
    version = sanitize_token(snapshot.get("version"), "0")
    lines: list[str] = [f"VERSION {version}"]

    raw_allowed = snapshot.get("allowedSteamIds") or []
    if isinstance(raw_allowed, list):
        cleaned_ids = sorted(
            {
                sanitize_token(sid, "")
                for sid in raw_allowed
                if isinstance(sid, str) and sid.strip()
            }
        )
        for steam_id in cleaned_ids:
            if steam_id:
                lines.append(f"ALLOW {steam_id}")

    return version, "\n".join(lines) + "\n"


def format_mappools_dat(snapshot: dict[str, Any]) -> tuple[str, str]:
    """Formats `/api/internal/mappools` JSON into `(version, mappools_dat_text)`."""
    version = sanitize_token(snapshot.get("version"), "0")
    lines: list[str] = [f"VERSION {version}"]

    raw_pools = snapshot.get("pools") or []
    if isinstance(raw_pools, list):
        seen_slugs: set[str] = set()
        for pool in raw_pools:
            if not isinstance(pool, dict):
                continue
            slug = sanitize_token(pool.get("slug"), "").lower()
            if not slug or slug in seen_slugs:
                continue
            seen_slugs.add(slug)

            display_name = sanitize_quoted_name(
                pool.get("displayName"), slug, max_len=64
            )
            raw_maps = pool.get("maps") or []
            cleaned_maps: list[str] = []
            seen_maps: set[str] = set()
            if isinstance(raw_maps, list):
                for raw_map in raw_maps:
                    if not isinstance(raw_map, str):
                        continue
                    map_slug = sanitize_token(raw_map, "").lower()
                    if map_slug and map_slug not in seen_maps:
                        seen_maps.add(map_slug)
                        cleaned_maps.append(map_slug)

            if cleaned_maps:
                lines.append(
                    f'POOL {slug} "{display_name}" ' + " ".join(cleaned_maps)
                )
            else:
                lines.append(f'POOL {slug} "{display_name}"')

    return version, "\n".join(lines) + "\n"


def format_cup_assignment_dat(snapshot: dict[str, Any]) -> tuple[str, str]:
    """Formats `/api/internal/cup-assignment` JSON into `(version, cup_assignment_dat_text)`."""
    version = sanitize_token(snapshot.get("version"), "0")
    lines: list[str] = [f"VERSION {version}"]

    assignment = snapshot.get("assignment")
    if not isinstance(assignment, dict):
        lines.append("NONE")
        return version, "\n".join(lines) + "\n"

    cup_match_id = int(assignment.get("cupMatchId", 0))
    competition_id = int(assignment.get("competitionId", 0))
    best_of = int(assignment.get("bestOf", 3))
    p1_advantage = 1 if int(assignment.get("player1MapAdvantage", 0)) == 1 else 0
    veto_mode = sanitize_token(assignment.get("vetoMode"), "none").lower()
    veto_venue = sanitize_token(assignment.get("vetoVenue"), "either").lower()
    veto_status = sanitize_token(assignment.get("vetoStatus"), "pending").lower()
    p1_steam_id = sanitize_token(assignment.get("player1SteamId"), "-")
    p2_steam_id = sanitize_token(assignment.get("player2SteamId"), "-")

    lines.append(
        f"ASSIGN {cup_match_id} {competition_id} {best_of} {p1_advantage} "
        f"{veto_mode} {veto_venue} {veto_status} {p1_steam_id} {p2_steam_id}"
    )

    def _clean_map_list(raw_list: Any) -> list[str]:
        cleaned: list[str] = []
        seen: set[str] = set()
        if isinstance(raw_list, list):
            for item in raw_list:
                if not isinstance(item, str):
                    continue
                slug = sanitize_token(item, "").lower()
                if slug and slug not in seen:
                    seen.add(slug)
                    cleaned.append(slug)
        return cleaned

    pool_maps = _clean_map_list(assignment.get("poolMaps"))
    picked_maps = _clean_map_list(assignment.get("pickedMaps"))

    lines.append(("POOL " + " ".join(pool_maps)) if pool_maps else "POOL")
    lines.append(("PICKED " + " ".join(picked_maps)) if picked_maps else "PICKED")

    return version, "\n".join(lines) + "\n"


def _is_playable_map_slug(slug: str) -> bool:
    if not _MAP_SLUG_RE.match(slug):
        return False
    return not any(slug.startswith(prefix) for prefix in _EXCLUDED_MAP_PREFIXES)


def discover_installed_maps(basewf_paths: list[Path]) -> list[str]:
    """Scans basewf directories for loose `maps/*.bsp` files and `maps/*.bsp` inside `*.pk3` archives."""
    found: set[str] = set()
    seen_dirs: set[Path] = set()

    for raw_dir in basewf_paths:
        try:
            resolved = raw_dir.resolve()
        except OSError:
            resolved = raw_dir
        if resolved in seen_dirs or not raw_dir.is_dir():
            continue
        seen_dirs.add(resolved)

        # 1. Loose maps/*.bsp
        maps_dir = raw_dir / "maps"
        if maps_dir.is_dir():
            try:
                for entry in os.scandir(maps_dir):
                    if not entry.is_file():
                        continue
                    lower_name = entry.name.lower()
                    if not lower_name.endswith(".bsp"):
                        continue
                    slug = lower_name[:-4]
                    if _is_playable_map_slug(slug):
                        found.add(slug)
            except OSError as exc:
                log.warning("Failed to scan loose maps dir %s: %s", maps_dir, exc)

        # 2. *.pk3 ZIP archives directly inside basewf/
        try:
            pk3_entries = sorted(
                (
                    entry
                    for entry in os.scandir(raw_dir)
                    if entry.is_file()
                    and entry.name.lower().endswith(".pk3")
                    and not entry.name.startswith(".")
                ),
                key=lambda e: e.name.lower(),
            )
        except OSError as exc:
            log.warning("Failed to scan pk3 files in %s: %s", raw_dir, exc)
            continue

        for entry in pk3_entries:
            try:
                with zipfile.ZipFile(entry.path, "r") as zf:
                    for member in zf.namelist():
                        normalized = member.replace("\\", "/").lstrip("/")
                        lower_member = normalized.lower()
                        if not lower_member.startswith("maps/") or not lower_member.endswith(".bsp"):
                            continue
                        rel = lower_member[5:]
                        if "/" in rel:
                            continue
                        slug = rel[:-4]
                        if _is_playable_map_slug(slug):
                            found.add(slug)
            except (zipfile.BadZipFile, OSError, RuntimeError) as exc:
                log.warning("Skipping unreadable pk3 %s: %s", entry.path, exc)

    return sorted(found)[:MAX_SYNCED_SERVER_MAPS]


@dataclass
class RetryState:
    attempts: int = 0
    next_retry_ts: float = 0.0
    partial_attempts: int = 0


def _advance_backoff(state: RetryState, now_mono: float) -> float:
    state.attempts += 1
    delay = min(MAX_BACKOFF_SEC, INITIAL_BACKOFF_SEC * (2 ** (state.attempts - 1)))
    state.next_retry_ts = now_mono + delay
    return delay


@dataclass
class InstanceConfig:
    slug: str
    basewf_path: Path
    api_token: str
    server_basewf_path: Path | None = None


@dataclass
class InstanceRuntime:
    config: InstanceConfig
    etag: str | None = None
    last_sync_ts: float = field(default_factory=lambda: float("-inf"))
    ratings_sync_retry: RetryState = field(default_factory=RetryState)
    mod_etag: str | None = None
    last_mod_sync_ts: float = field(default_factory=lambda: float("-inf"))
    mod_sync_retry: RetryState = field(default_factory=RetryState)
    clip_perms_etag: str | None = None
    last_clip_perms_sync_ts: float = field(default_factory=lambda: float("-inf"))
    clip_perms_sync_retry: RetryState = field(default_factory=RetryState)
    mappools_etag: str | None = None
    last_mappools_sync_ts: float = field(default_factory=lambda: float("-inf"))
    mappools_sync_retry: RetryState = field(default_factory=RetryState)
    cup_assignment_etag: str | None = None
    last_cup_assignment_sync_ts: float = field(default_factory=lambda: float("-inf"))
    cup_assignment_sync_retry: RetryState = field(default_factory=RetryState)
    last_server_maps_sync_ts: float = field(default_factory=lambda: float("-inf"))
    server_maps_sync_retry: RetryState = field(default_factory=RetryState)
    last_synced_maps: list[str] | None = None
    last_veto_events_poll_ts: float = field(default_factory=lambda: float("-inf"))
    veto_event_retries: dict[str, RetryState] = field(default_factory=dict)
    mod_event_retry: RetryState = field(default_factory=RetryState)
    mod_event_partial: dict[str, int] = field(default_factory=dict)
    client_settings_retry: RetryState = field(default_factory=RetryState)
    client_settings_partial: dict[str, int] = field(default_factory=dict)
    sent_files: list[str] = field(default_factory=list)
    sent_set: set[str] = field(default_factory=set)
    retries: dict[str, RetryState] = field(default_factory=dict)

    @property
    def matchlogs_dir(self) -> Path:
        return self.config.basewf_path / "matchlogs"

    @property
    def ranked_dir(self) -> Path:
        return self.config.basewf_path / "ranked"

    @property
    def mod_events_dir(self) -> Path:
        return self.ranked_dir / "mod_events"

    @property
    def client_settings_dir(self) -> Path:
        return self.ranked_dir / "client_settings"

    @property
    def veto_events_dir(self) -> Path:
        return self.ranked_dir / "veto_events"

    @property
    def state_file(self) -> Path:
        return self.ranked_dir / "sidecar_state.json"

    def load_state(self) -> None:
        if not self.state_file.exists():
            return
        try:
            data = json.loads(self.state_file.read_text(encoding="utf-8"))
            raw_sent = data.get("sent_files")
            if isinstance(raw_sent, list):
                present_names = _list_present_matchlog_names(self.matchlogs_dir)
                cleaned = [str(item) for item in raw_sent if isinstance(item, str)]
                trimmed = _prune_sent_list(cleaned, present_names)
                self.sent_files = trimmed
                self.sent_set = set(trimmed)
        except Exception as exc:
            log.warning("[%s] Failed to read sidecar_state.json: %s", self.config.slug, exc)

    def mark_sent(self, filename: str, present_names: set[str] | None = None) -> None:
        if filename in self.sent_set:
            self.retries.pop(filename, None)
            return
        resolved_present = (
            present_names
            if present_names is not None
            else _list_present_matchlog_names(self.matchlogs_dir)
        )
        self.sent_files.append(filename)
        self.sent_files = _prune_sent_list(self.sent_files, resolved_present)
        self.sent_set = set(self.sent_files)
        self.retries.pop(filename, None)
        atomic_write_text(
            self.state_file,
            json.dumps({"sent_files": self.sent_files}, indent=2) + "\n",
        )


@dataclass
class SidecarConfig:
    hub_url: str
    poll_match_interval_ms: int
    sync_ratings_interval_sec: float
    request_timeout_sec: float
    instances: list[InstanceConfig]
    sync_moderation_interval_sec: float = 15.0
    sync_clip_perms_interval_sec: float = 15.0
    sync_mappools_interval_sec: float = 15.0
    sync_cup_assignment_interval_sec: float = 5.0
    sync_server_maps_interval_sec: float = 300.0
    poll_veto_events_interval_sec: float = 1.5
    server_basewf_path: Path | None = None


def load_config(path: Path) -> SidecarConfig:
    raw = json.loads(path.read_text(encoding="utf-8"))
    hub_url = validate_hub_url(str(raw["hubUrl"]))
    poll_ms = max(50, int(raw.get("pollMatchIntervalMs", 250)))
    sync_sec = max(5.0, float(raw.get("syncRatingsIntervalSec", 30.0)))
    sync_mod_sec = max(5.0, float(raw.get("syncModerationIntervalSec", 15.0)))
    sync_clip_sec = max(5.0, float(raw.get("syncClipPermsIntervalSec", 15.0)))
    sync_mappools_sec = max(5.0, float(raw.get("syncMappoolsIntervalSec", 15.0)))
    sync_cup_assign_sec = max(1.0, float(raw.get("syncCupAssignmentIntervalSec", 5.0)))
    sync_server_maps_sec = max(30.0, float(raw.get("syncServerMapsIntervalSec", 300.0)))
    poll_veto_sec = max(0.25, float(raw.get("pollVetoEventsIntervalSec", 1.5)))
    timeout_sec = max(1.0, float(raw.get("requestTimeoutSec", 5.0)))
    raw_global_server_basewf = raw.get("serverBasewfPath")
    global_server_basewf = (
        Path(str(raw_global_server_basewf).strip())
        if isinstance(raw_global_server_basewf, str) and raw_global_server_basewf.strip()
        else None
    )

    instances: list[InstanceConfig] = []
    for item in raw["instances"]:
        raw_inst_server_basewf = item.get("serverBasewfPath")
        inst_server_basewf = (
            Path(str(raw_inst_server_basewf).strip())
            if isinstance(raw_inst_server_basewf, str) and raw_inst_server_basewf.strip()
            else global_server_basewf
        )
        instances.append(
            InstanceConfig(
                slug=str(item["slug"]).strip(),
                basewf_path=Path(str(item["basewfPath"])),
                api_token=str(item["apiToken"]).strip(),
                server_basewf_path=inst_server_basewf,
            )
        )

    if not instances:
        raise ValueError("Config must specify at least one instance.")

    return SidecarConfig(
        hub_url=hub_url,
        poll_match_interval_ms=poll_ms,
        sync_ratings_interval_sec=sync_sec,
        sync_moderation_interval_sec=sync_mod_sec,
        sync_clip_perms_interval_sec=sync_clip_sec,
        sync_mappools_interval_sec=sync_mappools_sec,
        sync_cup_assignment_interval_sec=sync_cup_assign_sec,
        sync_server_maps_interval_sec=sync_server_maps_sec,
        poll_veto_events_interval_sec=poll_veto_sec,
        request_timeout_sec=timeout_sec,
        instances=instances,
        server_basewf_path=global_server_basewf,
    )


class SidecarRunner:
    def __init__(self, config: SidecarConfig) -> None:
        self.hub_url = validate_hub_url(config.hub_url)
        self.config = config
        self._opener = urllib.request.build_opener(_NoRedirectHandler())
        self.runtimes = [InstanceRuntime(config=inst) for inst in config.instances]
        for rt in self.runtimes:
            rt.ranked_dir.mkdir(parents=True, exist_ok=True)
            rt.mod_events_dir.mkdir(parents=True, exist_ok=True)
            rt.client_settings_dir.mkdir(parents=True, exist_ok=True)
            rt.veto_events_dir.mkdir(parents=True, exist_ok=True)
            rt.load_state()

    def _http_request(
        self,
        method: str,
        path: str,
        token: str,
        body: bytes | None = None,
        extra_headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        headers = {
            "Authorization": f"Bearer {token}",
            "User-Agent": USER_AGENT,
        }
        if body is not None:
            headers["Content-Type"] = "application/json; charset=utf-8"
        if extra_headers:
            headers.update(extra_headers)

        req = urllib.request.Request(
            url=f"{self.hub_url}{path}",
            data=body,
            headers=headers,
            method=method,
        )
        max_resp_bytes = 16 * 1024 * 1024
        try:
            with self._opener.open(req, timeout=self.config.request_timeout_sec) as resp:
                if resp.status in _REDIRECT_STATUS_CODES:
                    raise RedirectBlockedError(f"Refusing HTTP {resp.status} redirect response")
                resp_headers = {k.lower(): v for k, v in resp.headers.items()}
                data = resp.read(max_resp_bytes + 1)
                if len(data) > max_resp_bytes:
                    raise ValueError(f"Hub HTTP response exceeded {max_resp_bytes} bytes")
                return resp.status, resp_headers, data
        except urllib.error.HTTPError as err:
            try:
                if err.code in _REDIRECT_STATUS_CODES:
                    raise RedirectBlockedError(f"Refusing HTTP {err.code} redirect response") from err
                resp_headers = {k.lower(): v for k, v in err.headers.items()} if err.headers else {}
                data = err.read(max_resp_bytes)
                return err.code, resp_headers, data
            finally:
                err.close()

    def sync_ratings(self, rt: InstanceRuntime, force: bool = False, now_mono: float | None = None) -> bool:
        now_val = time.monotonic() if now_mono is None else now_mono
        headers: dict[str, str] = {}
        dat_path = rt.ranked_dir / "ratings.dat"
        ver_path = rt.ranked_dir / "ratings.ver"
        files_present = _has_valid_snapshot_files(dat_path, ver_path)
        if not force and files_present:
            if not rt.etag:
                rt.etag = _read_existing_etag(dat_path, ver_path)
            if rt.etag:
                headers["If-None-Match"] = f'"{rt.etag}"'

        try:
            status, _, raw_body = self._http_request(
                "GET",
                "/api/internal/ratings",
                rt.config.api_token,
                extra_headers=headers,
            )
        except Exception as exc:
            delay = _advance_backoff(rt.ratings_sync_retry, now_val)
            log.warning("[%s] Ratings sync failed (%s); retry in %.1fs", rt.config.slug, exc, delay)
            return False

        if status == 304:
            rt.last_sync_ts = now_val
            rt.ratings_sync_retry = RetryState()
            return True

        if status != 200:
            delay = _advance_backoff(rt.ratings_sync_retry, now_val)
            log.warning("[%s] Ratings sync returned HTTP %d; retry in %.1fs", rt.config.slug, status, delay)
            return False

        try:
            snapshot = json.loads(raw_body.decode("utf-8"))
            version, ratings_dat = format_ratings_dat(snapshot)
        except Exception as exc:
            delay = _advance_backoff(rt.ratings_sync_retry, now_val)
            log.error("[%s] Failed to parse ratings snapshot (%s); retry in %.1fs", rt.config.slug, exc, delay)
            return False

        # Write ratings.dat BEFORE ratings.ver so AngelScript never reads stale data.
        try:
            atomic_write_text(dat_path, ratings_dat)
            atomic_write_text(ver_path, f"{version}\n")
        except OSError as exc:
            delay = _advance_backoff(rt.ratings_sync_retry, now_val)
            log.error("[%s] Failed to write ratings files (%s); retry in %.1fs", rt.config.slug, exc, delay)
            return False

        rt.etag = version
        rt.last_sync_ts = now_val
        rt.ratings_sync_retry = RetryState()
        log.info("[%s] Synced ratings snapshot version=%s", rt.config.slug, rt.etag)
        return True

    def sync_all_ratings(self, force: bool = False, now_mono: float | None = None) -> None:
        mono_val = time.monotonic() if now_mono is None else now_mono
        for rt in self.runtimes:
            try:
                self.sync_ratings(rt, force=force, now_mono=mono_val)
            except Exception as exc:
                log.exception("[%s] Unexpected error syncing ratings: %s", rt.config.slug, exc)

    def sync_moderation(self, rt: InstanceRuntime, force: bool = False, now_mono: float | None = None) -> bool:
        now_val = time.monotonic() if now_mono is None else now_mono
        headers: dict[str, str] = {}
        dat_path = rt.ranked_dir / "moderation.dat"
        ver_path = rt.ranked_dir / "moderation.ver"
        files_present = _has_valid_snapshot_files(dat_path, ver_path)
        if not force and files_present:
            if not rt.mod_etag:
                rt.mod_etag = _read_existing_etag(dat_path, ver_path)
            if rt.mod_etag:
                headers["If-None-Match"] = f'"{rt.mod_etag}"'

        try:
            status, _, raw_body = self._http_request(
                "GET",
                "/api/internal/moderation",
                rt.config.api_token,
                extra_headers=headers,
            )
        except Exception as exc:
            delay = _advance_backoff(rt.mod_sync_retry, now_val)
            log.warning("[%s] Moderation sync failed (%s); retry in %.1fs", rt.config.slug, exc, delay)
            return False

        if status == 304:
            rt.last_mod_sync_ts = now_val
            rt.mod_sync_retry = RetryState()
            return True

        if status != 200:
            delay = _advance_backoff(rt.mod_sync_retry, now_val)
            log.warning("[%s] Moderation sync returned HTTP %d; retry in %.1fs", rt.config.slug, status, delay)
            return False

        try:
            snapshot = json.loads(raw_body.decode("utf-8"))
            version, mod_dat = format_moderation_dat(snapshot)
        except Exception as exc:
            delay = _advance_backoff(rt.mod_sync_retry, now_val)
            log.error("[%s] Failed to parse moderation snapshot (%s); retry in %.1fs", rt.config.slug, exc, delay)
            return False

        # Write moderation.dat BEFORE moderation.ver so AngelScript never reads stale data.
        try:
            atomic_write_text(dat_path, mod_dat)
            atomic_write_text(ver_path, f"{version}\n")
        except OSError as exc:
            delay = _advance_backoff(rt.mod_sync_retry, now_val)
            log.error("[%s] Failed to write moderation files (%s); retry in %.1fs", rt.config.slug, exc, delay)
            return False

        rt.mod_etag = version
        rt.last_mod_sync_ts = now_val
        rt.mod_sync_retry = RetryState()
        log.info("[%s] Synced moderation snapshot version=%s", rt.config.slug, rt.mod_etag)
        return True

    def sync_all_moderation(self, force: bool = False, now_mono: float | None = None) -> None:
        mono_val = time.monotonic() if now_mono is None else now_mono
        for rt in self.runtimes:
            try:
                self.sync_moderation(rt, force=force, now_mono=mono_val)
            except Exception as exc:
                log.exception("[%s] Unexpected error syncing moderation: %s", rt.config.slug, exc)

    def sync_clip_perms(self, rt: InstanceRuntime, force: bool = False, now_mono: float | None = None) -> bool:
        now_val = time.monotonic() if now_mono is None else now_mono
        headers: dict[str, str] = {}
        dat_path = rt.ranked_dir / "clip_perms.dat"
        ver_path = rt.ranked_dir / "clip_perms.ver"
        files_present = _has_valid_snapshot_files(dat_path, ver_path)
        if not force and files_present:
            if not rt.clip_perms_etag:
                rt.clip_perms_etag = _read_existing_etag(dat_path, ver_path)
            if rt.clip_perms_etag:
                headers["If-None-Match"] = f'"{rt.clip_perms_etag}"'

        try:
            status, _, raw_body = self._http_request(
                "GET",
                "/api/internal/clips/permissions",
                rt.config.api_token,
                extra_headers=headers,
            )
        except Exception as exc:
            delay = _advance_backoff(rt.clip_perms_sync_retry, now_val)
            log.warning("[%s] Clip permissions sync failed (%s); retry in %.1fs", rt.config.slug, exc, delay)
            return False

        if status == 304:
            rt.last_clip_perms_sync_ts = now_val
            rt.clip_perms_sync_retry = RetryState()
            return True

        if status != 200:
            delay = _advance_backoff(rt.clip_perms_sync_retry, now_val)
            log.warning("[%s] Clip permissions sync returned HTTP %d; retry in %.1fs", rt.config.slug, status, delay)
            return False

        try:
            snapshot = json.loads(raw_body.decode("utf-8"))
            version, clip_perms_dat = format_clip_perms_dat(snapshot)
        except Exception as exc:
            delay = _advance_backoff(rt.clip_perms_sync_retry, now_val)
            log.error("[%s] Failed to parse clip permissions snapshot (%s); retry in %.1fs", rt.config.slug, exc, delay)
            return False

        # Write clip_perms.dat BEFORE clip_perms.ver so AngelScript never reads stale data.
        try:
            atomic_write_text(dat_path, clip_perms_dat)
            atomic_write_text(ver_path, f"{version}\n")
        except OSError as exc:
            delay = _advance_backoff(rt.clip_perms_sync_retry, now_val)
            log.error("[%s] Failed to write clip permissions files (%s); retry in %.1fs", rt.config.slug, exc, delay)
            return False

        rt.clip_perms_etag = version
        rt.last_clip_perms_sync_ts = now_val
        rt.clip_perms_sync_retry = RetryState()
        log.info("[%s] Synced clip permissions snapshot version=%s", rt.config.slug, rt.clip_perms_etag)
        return True

    def sync_all_clip_perms(self, force: bool = False, now_mono: float | None = None) -> None:
        mono_val = time.monotonic() if now_mono is None else now_mono
        for rt in self.runtimes:
            try:
                self.sync_clip_perms(rt, force=force, now_mono=mono_val)
            except Exception as exc:
                log.exception("[%s] Unexpected error syncing clip permissions: %s", rt.config.slug, exc)

    def sync_mappools(self, rt: InstanceRuntime, force: bool = False, now_mono: float | None = None) -> bool:
        now_val = time.monotonic() if now_mono is None else now_mono
        headers: dict[str, str] = {}
        dat_path = rt.ranked_dir / "mappools.dat"
        ver_path = rt.ranked_dir / "mappools.ver"
        files_present = _has_valid_snapshot_files(dat_path, ver_path)
        if not force and files_present:
            if not rt.mappools_etag:
                rt.mappools_etag = _read_existing_etag(dat_path, ver_path)
            if rt.mappools_etag:
                headers["If-None-Match"] = f'"{rt.mappools_etag}"'

        try:
            status, _, raw_body = self._http_request(
                "GET",
                "/api/internal/mappools",
                rt.config.api_token,
                extra_headers=headers,
            )
        except Exception as exc:
            delay = _advance_backoff(rt.mappools_sync_retry, now_val)
            log.warning("[%s] Mappools sync failed (%s); retry in %.1fs", rt.config.slug, exc, delay)
            return False

        if status == 304:
            rt.last_mappools_sync_ts = now_val
            rt.mappools_sync_retry = RetryState()
            return True

        if status != 200:
            delay = _advance_backoff(rt.mappools_sync_retry, now_val)
            log.warning("[%s] Mappools sync returned HTTP %d; retry in %.1fs", rt.config.slug, status, delay)
            return False

        try:
            snapshot = json.loads(raw_body.decode("utf-8"))
            version, mappools_dat = format_mappools_dat(snapshot)
        except Exception as exc:
            delay = _advance_backoff(rt.mappools_sync_retry, now_val)
            log.error("[%s] Failed to parse mappools snapshot (%s); retry in %.1fs", rt.config.slug, exc, delay)
            return False

        # Write mappools.dat BEFORE mappools.ver so AngelScript never reads stale data.
        try:
            atomic_write_text(dat_path, mappools_dat)
            atomic_write_text(ver_path, f"{version}\n")
        except OSError as exc:
            delay = _advance_backoff(rt.mappools_sync_retry, now_val)
            log.error("[%s] Failed to write mappools files (%s); retry in %.1fs", rt.config.slug, exc, delay)
            return False

        rt.mappools_etag = version
        rt.last_mappools_sync_ts = now_val
        rt.mappools_sync_retry = RetryState()
        log.info("[%s] Synced mappools snapshot version=%s", rt.config.slug, rt.mappools_etag)
        return True

    def sync_all_mappools(self, force: bool = False, now_mono: float | None = None) -> None:
        mono_val = time.monotonic() if now_mono is None else now_mono
        for rt in self.runtimes:
            try:
                self.sync_mappools(rt, force=force, now_mono=mono_val)
            except Exception as exc:
                log.exception("[%s] Unexpected error syncing mappools: %s", rt.config.slug, exc)

    def sync_cup_assignment(
        self,
        rt: InstanceRuntime,
        force: bool = False,
        now_mono: float | None = None,
    ) -> bool:
        """Polls `GET /api/internal/cup-assignment` with ETag caching and writes `.dat` before `.ver`."""
        now_val = time.monotonic() if now_mono is None else now_mono
        headers: dict[str, str] = {}
        dat_path = rt.ranked_dir / "cup_assignment.dat"
        ver_path = rt.ranked_dir / "cup_assignment.ver"
        files_present = _has_valid_snapshot_files(dat_path, ver_path)
        if not force and files_present:
            if not rt.cup_assignment_etag:
                rt.cup_assignment_etag = _read_existing_etag(dat_path, ver_path)
            if rt.cup_assignment_etag:
                headers["If-None-Match"] = f'"{rt.cup_assignment_etag}"'

        try:
            status, _, raw_body = self._http_request(
                "GET",
                "/api/internal/cup-assignment",
                rt.config.api_token,
                extra_headers=headers,
            )
        except Exception as exc:
            delay = _advance_backoff(rt.cup_assignment_sync_retry, now_val)
            log.warning("[%s] Cup assignment sync failed (%s); retry in %.1fs", rt.config.slug, exc, delay)
            return False

        if status == 304:
            rt.last_cup_assignment_sync_ts = now_val
            rt.cup_assignment_sync_retry = RetryState()
            return True

        if status != 200:
            delay = _advance_backoff(rt.cup_assignment_sync_retry, now_val)
            log.warning("[%s] Cup assignment sync returned HTTP %d; retry in %.1fs", rt.config.slug, status, delay)
            return False

        try:
            snapshot = json.loads(raw_body.decode("utf-8"))
            version, assign_dat = format_cup_assignment_dat(snapshot)
        except Exception as exc:
            delay = _advance_backoff(rt.cup_assignment_sync_retry, now_val)
            log.error("[%s] Failed to parse cup assignment snapshot (%s); retry in %.1fs", rt.config.slug, exc, delay)
            return False

        # Write cup_assignment.dat BEFORE cup_assignment.ver so AngelScript never reads stale data.
        try:
            atomic_write_text(dat_path, assign_dat)
            atomic_write_text(ver_path, f"{version}\n")
        except OSError as exc:
            delay = _advance_backoff(rt.cup_assignment_sync_retry, now_val)
            log.error("[%s] Failed to write cup assignment files (%s); retry in %.1fs", rt.config.slug, exc, delay)
            return False

        rt.cup_assignment_etag = version
        rt.last_cup_assignment_sync_ts = now_val
        rt.cup_assignment_sync_retry = RetryState()
        log.info("[%s] Synced cup assignment snapshot version=%s", rt.config.slug, rt.cup_assignment_etag)
        return True

    def sync_all_cup_assignments(self, force: bool = False, now_mono: float | None = None) -> None:
        mono_val = time.monotonic() if now_mono is None else now_mono
        for rt in self.runtimes:
            try:
                self.sync_cup_assignment(rt, force=force, now_mono=mono_val)
            except Exception as exc:
                log.exception("[%s] Unexpected error syncing cup assignment: %s", rt.config.slug, exc)

    def poll_veto_events(
        self,
        rt: InstanceRuntime,
        now_mono: float | None = None,
    ) -> int:
        """Scans `<basewf>/ranked/veto_events/*.json` and POSTs each to `/api/internal/competitions/veto-events`."""
        now_val = time.monotonic() if now_mono is None else now_mono
        rt.last_veto_events_poll_ts = now_val

        if not rt.veto_events_dir.is_dir():
            return 0

        files = sorted(
            p for p in rt.veto_events_dir.iterdir()
            if p.is_file() and p.name.lower().endswith(".json") and not p.name.startswith(".")
        )

        present_names = {p.name for p in files}
        for stale_name in list(rt.veto_event_retries.keys()):
            if stale_name not in present_names:
                rt.veto_event_retries.pop(stale_name, None)

        if not files:
            return 0

        forwarded = 0
        for fpath in files:
            filename = fpath.name
            retry = rt.veto_event_retries.get(filename)
            if retry is not None and now_val < retry.next_retry_ts:
                continue

            try:
                if fpath.stat().st_size > MAX_MATCHLOG_BYTES:
                    self._quarantine_file(fpath, rt.veto_events_dir / "rejected")
                    rt.veto_event_retries.pop(filename, None)
                    continue
                with open(fpath, "rb") as fh:
                    raw_bytes = fh.read(MAX_MATCHLOG_BYTES + 1)
                if len(raw_bytes) > MAX_MATCHLOG_BYTES:
                    self._quarantine_file(fpath, rt.veto_events_dir / "rejected")
                    rt.veto_event_retries.pop(filename, None)
                    continue
                parsed = json.loads(raw_bytes.decode("utf-8"))
                if not isinstance(parsed, dict):
                    self._quarantine_file(fpath, rt.veto_events_dir / "rejected")
                    rt.veto_event_retries.pop(filename, None)
                    continue
            except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
                state = retry or RetryState()
                state.partial_attempts += 1
                if state.partial_attempts <= MAX_PARTIAL_JSON_RETRIES:
                    state.next_retry_ts = now_val + PARTIAL_JSON_RETRY_SEC
                    rt.veto_event_retries[filename] = state
                else:
                    delay = _advance_backoff(state, now_val)
                    rt.veto_event_retries[filename] = state
                    log.warning(
                        "[%s] Unreadable veto event %s (%s); retry in %.1fs",
                        rt.config.slug,
                        filename,
                        exc,
                        delay,
                    )
                continue

            body_bytes = json.dumps(
                parsed,
                ensure_ascii=False,
                separators=(",", ":"),
            ).encode("utf-8")

            try:
                status, resp_headers, resp_bytes = self._http_request(
                    "POST",
                    "/api/internal/competitions/veto-events",
                    rt.config.api_token,
                    body=body_bytes,
                )
            except Exception as exc:
                state = retry or RetryState()
                delay = _advance_backoff(state, now_val)
                rt.veto_event_retries[filename] = state
                log.warning(
                    "[%s] Veto event POST failed for %s (%s); retry in %.1fs",
                    rt.config.slug,
                    filename,
                    exc,
                    delay,
                )
                continue

            if 200 <= status < 300:
                try:
                    fpath.unlink(missing_ok=True)
                except OSError:
                    pass
                rt.veto_event_retries.pop(filename, None)
                forwarded += 1
                log.info("[%s] Forwarded veto event %s (HTTP %d)", rt.config.slug, filename, status)
            elif status in (409, 422):
                log.warning(
                    "[%s] Veto event %s permanently rejected with HTTP %d; archiving",
                    rt.config.slug,
                    filename,
                    status,
                )
                self._quarantine_file(fpath, rt.veto_events_dir / "archived")
                rt.veto_event_retries.pop(filename, None)
            elif status in (400, 413) and _extract_hub_json_error(resp_headers, resp_bytes) is not None:
                log.error(
                    "[%s] Veto event %s rejected with HTTP %d; quarantining",
                    rt.config.slug,
                    filename,
                    status,
                )
                self._quarantine_file(fpath, rt.veto_events_dir / "rejected")
                rt.veto_event_retries.pop(filename, None)
            else:
                state = retry or RetryState()
                delay = _advance_backoff(state, now_val)
                rt.veto_event_retries[filename] = state
                log.warning(
                    "[%s] Hub returned HTTP %d for veto event %s; retry in %.1fs",
                    rt.config.slug,
                    status,
                    filename,
                    delay,
                )

        return forwarded

    def flush_moderation_events(
        self,
        rt: InstanceRuntime,
        now_mono: float | None = None,
    ) -> int:
        """Flushes pending moderation event JSON files from `<basewf>/ranked/mod_events/`."""
        now_val = time.monotonic() if now_mono is None else now_mono
        if now_val < rt.mod_event_retry.next_retry_ts:
            return 0

        if not rt.mod_events_dir.is_dir():
            return 0

        files = sorted(
            p for p in rt.mod_events_dir.iterdir()
            if p.is_file() and p.name.lower().endswith(".json") and not p.name.startswith(".")
        )[:MAX_MOD_EVENTS_PER_BATCH]

        if not files:
            return 0

        batch_events: list[dict[str, Any]] = []
        valid_files: list[Path] = []
        corrupt_files: list[Path] = []

        for fpath in files:
            try:
                if fpath.stat().st_size > MAX_MATCHLOG_BYTES:
                    rt.mod_event_partial.pop(fpath.name, None)
                    corrupt_files.append(fpath)
                    continue
                with open(fpath, "rb") as fh:
                    raw_evt_bytes = fh.read(MAX_MATCHLOG_BYTES + 1)
                if len(raw_evt_bytes) > MAX_MATCHLOG_BYTES:
                    rt.mod_event_partial.pop(fpath.name, None)
                    corrupt_files.append(fpath)
                    continue
                try:
                    decoded = raw_evt_bytes.decode("utf-8")
                except UnicodeDecodeError:
                    decoded = raw_evt_bytes.decode("utf-8", errors="replace")
                parsed = json.loads(decoded)
                if isinstance(parsed, dict):
                    rt.mod_event_partial.pop(fpath.name, None)
                    batch_events.append(parsed)
                    valid_files.append(fpath)
                else:
                    rt.mod_event_partial.pop(fpath.name, None)
                    corrupt_files.append(fpath)
            except (OSError, json.JSONDecodeError):
                # S9-08: Allow partial-write retries before quarantining
                attempts = rt.mod_event_partial.get(fpath.name, 0) + 1
                if attempts <= MAX_PARTIAL_JSON_RETRIES:
                    rt.mod_event_partial[fpath.name] = attempts
                else:
                    rt.mod_event_partial.pop(fpath.name, None)
                    corrupt_files.append(fpath)

        for bad in corrupt_files:
            self._quarantine_file(bad, rt.mod_events_dir / "rejected")

        if not batch_events:
            return 0

        body_bytes = json.dumps(
            {"events": batch_events},
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode("utf-8")
        try:
            status, resp_headers, resp_bytes = self._http_request(
                "POST",
                "/api/internal/moderation/events",
                rt.config.api_token,
                body=body_bytes,
            )
        except Exception as exc:
            delay = _advance_backoff(rt.mod_event_retry, now_val)
            log.warning("[%s] Moderation event flush failed (%s); retry in %.1fs", rt.config.slug, exc, delay)
            return 0

        if status == 200:
            for fpath in valid_files:
                try:
                    fpath.unlink(missing_ok=True)
                except OSError:
                    pass
            rt.mod_event_retry = RetryState()
            log.info("[%s] Flushed %d moderation event(s)", rt.config.slug, len(valid_files))
            return len(valid_files)

        hub_err = _extract_hub_json_error(resp_headers, resp_bytes) if status in (400, 413) else None
        if status in (400, 413) and hub_err is not None:
            log.error(
                "[%s] Hub rejected %d moderation event(s) with HTTP %d: %s",
                rt.config.slug,
                len(valid_files),
                status,
                hub_err[:300],
            )
            rejected_dir = rt.mod_events_dir / "rejected"
            if len(valid_files) == 1:
                self._quarantine_file(valid_files[0], rejected_dir)
                rt.mod_event_retry = RetryState()
                return 0

            # Isolate bad event(s) by sending each event individually so valid siblings are preserved
            flushed_individually = 0
            for fpath, evt in zip(valid_files, batch_events):
                single_body = json.dumps(
                    {"events": [evt]},
                    ensure_ascii=False,
                    separators=(",", ":"),
                ).encode("utf-8")
                try:
                    s_status, s_headers, s_bytes = self._http_request(
                        "POST",
                        "/api/internal/moderation/events",
                        rt.config.api_token,
                        body=single_body,
                    )
                except Exception as exc:
                    delay = _advance_backoff(rt.mod_event_retry, now_val)
                    log.warning("[%s] Single-event isolation failed (%s); retry in %.1fs", rt.config.slug, exc, delay)
                    return flushed_individually

                if s_status == 200:
                    try:
                        fpath.unlink(missing_ok=True)
                    except OSError:
                        pass
                    flushed_individually += 1
                elif s_status in (400, 413) and _extract_hub_json_error(s_headers, s_bytes) is not None:
                    self._quarantine_file(fpath, rejected_dir)
                else:
                    delay = _advance_backoff(rt.mod_event_retry, now_val)
                    log.warning(
                        "[%s] Hub returned HTTP %d during event isolation; retry in %.1fs",
                        rt.config.slug,
                        s_status,
                        delay,
                    )
                    return flushed_individually

            rt.mod_event_retry = RetryState()
            return flushed_individually

        delay = _advance_backoff(rt.mod_event_retry, now_val)
        log.warning(
            "[%s] Hub returned HTTP %d for moderation events; retry in %.1fs",
            rt.config.slug,
            status,
            delay,
        )
        return 0

    def flush_client_settings(
        self,
        rt: InstanceRuntime,
        now_mono: float | None = None,
    ) -> int:
        """Flushes pending client settings snapshots from `<basewf>/ranked/client_settings/`."""
        now_val = time.monotonic() if now_mono is None else now_mono
        if now_val < rt.client_settings_retry.next_retry_ts:
            return 0

        if not rt.client_settings_dir.is_dir():
            return 0

        files = sorted(
            p for p in rt.client_settings_dir.iterdir()
            if p.is_file() and p.name.lower().endswith(".json") and not p.name.startswith(".")
        )[:MAX_CLIENT_SETTINGS_PER_BATCH]

        if not files:
            return 0

        batch_snapshots: list[dict[str, Any]] = []
        valid_files: list[Path] = []
        corrupt_files: list[Path] = []

        for fpath in files:
            try:
                if fpath.stat().st_size > MAX_MATCHLOG_BYTES:
                    rt.client_settings_partial.pop(fpath.name, None)
                    corrupt_files.append(fpath)
                    continue
                with open(fpath, "rb") as fh:
                    raw_bytes = fh.read(MAX_MATCHLOG_BYTES + 1)
                if len(raw_bytes) > MAX_MATCHLOG_BYTES:
                    rt.client_settings_partial.pop(fpath.name, None)
                    corrupt_files.append(fpath)
                    continue
                try:
                    decoded = raw_bytes.decode("utf-8")
                except UnicodeDecodeError:
                    decoded = raw_bytes.decode("utf-8", errors="replace")
                parsed = json.loads(decoded)
                if isinstance(parsed, dict):
                    rt.client_settings_partial.pop(fpath.name, None)
                    batch_snapshots.append(parsed)
                    valid_files.append(fpath)
                else:
                    rt.client_settings_partial.pop(fpath.name, None)
                    corrupt_files.append(fpath)
            except (OSError, json.JSONDecodeError):
                attempts = rt.client_settings_partial.get(fpath.name, 0) + 1
                if attempts <= MAX_PARTIAL_JSON_RETRIES:
                    rt.client_settings_partial[fpath.name] = attempts
                else:
                    rt.client_settings_partial.pop(fpath.name, None)
                    corrupt_files.append(fpath)

        for bad in corrupt_files:
            self._quarantine_file(bad, rt.client_settings_dir / "rejected")

        if not batch_snapshots:
            return 0

        body_bytes = json.dumps(
            {"snapshots": batch_snapshots},
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode("utf-8")
        try:
            status, resp_headers, resp_bytes = self._http_request(
                "POST",
                "/api/internal/client-settings",
                rt.config.api_token,
                body=body_bytes,
            )
        except Exception as exc:
            delay = _advance_backoff(rt.client_settings_retry, now_val)
            log.warning("[%s] Client settings flush failed (%s); retry in %.1fs", rt.config.slug, exc, delay)
            return 0

        if status == 200:
            for fpath in valid_files:
                try:
                    fpath.unlink(missing_ok=True)
                except OSError:
                    pass
            rt.client_settings_retry = RetryState()
            log.info("[%s] Flushed %d client settings snapshot(s)", rt.config.slug, len(valid_files))
            return len(valid_files)

        hub_err = _extract_hub_json_error(resp_headers, resp_bytes) if status in (400, 413) else None
        if status in (400, 413) and hub_err is not None:
            log.error(
                "[%s] Hub rejected %d client settings snapshot(s) with HTTP %d: %s",
                rt.config.slug,
                len(valid_files),
                status,
                hub_err[:300],
            )
            rejected_dir = rt.client_settings_dir / "rejected"
            if len(valid_files) == 1:
                self._quarantine_file(valid_files[0], rejected_dir)
                rt.client_settings_retry = RetryState()
                return 0

            flushed_individually = 0
            for fpath, snap in zip(valid_files, batch_snapshots):
                single_body = json.dumps(
                    {"snapshots": [snap]},
                    ensure_ascii=False,
                    separators=(",", ":"),
                ).encode("utf-8")
                try:
                    s_status, s_headers, s_bytes = self._http_request(
                        "POST",
                        "/api/internal/client-settings",
                        rt.config.api_token,
                        body=single_body,
                    )
                except Exception as exc:
                    delay = _advance_backoff(rt.client_settings_retry, now_val)
                    log.warning("[%s] Single client settings isolation failed (%s); retry in %.1fs", rt.config.slug, exc, delay)
                    return flushed_individually

                if s_status == 200:
                    try:
                        fpath.unlink(missing_ok=True)
                    except OSError:
                        pass
                    flushed_individually += 1
                elif s_status in (400, 413) and _extract_hub_json_error(s_headers, s_bytes) is not None:
                    self._quarantine_file(fpath, rejected_dir)
                else:
                    delay = _advance_backoff(rt.client_settings_retry, now_val)
                    log.warning(
                        "[%s] Hub returned HTTP %d during client settings isolation; retry in %.1fs",
                        rt.config.slug,
                        s_status,
                        delay,
                    )
                    return flushed_individually

            rt.client_settings_retry = RetryState()
            return flushed_individually

        delay = _advance_backoff(rt.client_settings_retry, now_val)
        log.warning(
            "[%s] Hub returned HTTP %d for client settings; retry in %.1fs",
            rt.config.slug,
            status,
            delay,
        )
        return 0

    def _quarantine_file(self, src: Path, rejected_dir: Path) -> bool:
        try:
            rejected_dir.mkdir(parents=True, exist_ok=True)
            dest = rejected_dir / src.name
            if dest.exists():
                dest = rejected_dir / f"{src.stem}_{int(time.time())}{src.suffix}"
            os.replace(src, dest)
            return True
        except OSError as exc:
            log.warning("Failed to quarantine %s into %s: %s", src, rejected_dir, exc)
            return False

    def _schedule_backoff(self, rt: InstanceRuntime, filename: str, now_mono: float) -> float:
        state = rt.retries.get(filename) or RetryState()
        delay = _advance_backoff(state, now_mono)
        rt.retries[filename] = state
        return delay

    def _quarantine_matchlog(
        self,
        rt: InstanceRuntime,
        entry: Path,
        present_names: set[str],
        now_mono: float,
    ) -> None:
        filename = entry.name
        if self._quarantine_file(entry, rt.matchlogs_dir / "rejected"):
            present_names.discard(filename)
            rt.retries.pop(filename, None)
        else:
            self._schedule_backoff(rt, filename, now_mono)

    def poll_instance_matchlogs(
        self,
        rt: InstanceRuntime,
        now_mono: float | None = None,
        now_unix: int | None = None,
    ) -> bool:
        """Polls `<basewf>/matchlogs/*.json` for one instance. Returns True if any new match was ingested."""
        now_val = time.monotonic() if now_mono is None else now_mono
        unix_val = int(time.time()) if now_unix is None else now_unix

        if not rt.matchlogs_dir.is_dir():
            return False

        try:
            dir_entries = _select_scanned_matchlogs(rt.matchlogs_dir)
        except OSError as exc:
            log.warning("[%s] Failed to scan matchlogs dir: %s", rt.config.slug, exc)
            return False

        present_names = {de.name for de in dir_entries}

        for stale_name in list(rt.retries.keys()):
            if stale_name not in present_names:
                rt.retries.pop(stale_name, None)

        ingested_any = False

        for de in dir_entries:
            filename = de.name
            if filename in rt.sent_set:
                continue

            retry = rt.retries.get(filename)
            if retry is not None and now_val < retry.next_retry_ts:
                continue

            entry = Path(de.path)
            try:
                st = entry.stat()
                if st.st_size > MAX_MATCHLOG_BYTES:
                    log.error(
                        "[%s] Quarantining oversized matchlog %s (%d bytes > %d bytes)",
                        rt.config.slug,
                        filename,
                        st.st_size,
                        MAX_MATCHLOG_BYTES,
                    )
                    self._quarantine_matchlog(rt, entry, present_names, now_val)
                    continue

                with open(entry, "rb") as fh:
                    raw_bytes = fh.read(MAX_MATCHLOG_BYTES + 1)
                if len(raw_bytes) > MAX_MATCHLOG_BYTES:
                    log.error(
                        "[%s] Quarantining oversized matchlog %s (> %d bytes)",
                        rt.config.slug,
                        filename,
                        MAX_MATCHLOG_BYTES,
                    )
                    self._quarantine_matchlog(rt, entry, present_names, now_val)
                    continue

                try:
                    decoded_text = raw_bytes.decode("utf-8")
                except UnicodeDecodeError:
                    # S9-07: If strict UTF-8 fails after partial-write checks, replace invalid bytes
                    if retry is not None and retry.partial_attempts >= MAX_PARTIAL_JSON_RETRIES:
                        decoded_text = raw_bytes.decode("utf-8", errors="replace")
                    else:
                        raise
                parsed_payload = json.loads(decoded_text)
            except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
                state = retry or RetryState()
                state.partial_attempts += 1
                if state.partial_attempts <= MAX_PARTIAL_JSON_RETRIES:
                    state.next_retry_ts = now_val + PARTIAL_JSON_RETRY_SEC
                    rt.retries[filename] = state
                elif state.partial_attempts >= MAX_PARTIAL_JSON_RETRIES + 5:
                    log.error(
                        "[%s] Quarantining permanently unreadable matchlog %s (%s)",
                        rt.config.slug,
                        filename,
                        exc,
                    )
                    self._quarantine_matchlog(rt, entry, present_names, now_val)
                else:
                    delay = self._schedule_backoff(rt, filename, now_val)
                    log.warning(
                        "[%s] Unreadable matchlog %s (%s); retry in %.1fs",
                        rt.config.slug,
                        filename,
                        exc,
                        delay,
                    )
                continue

            body_bytes = json.dumps(
                parsed_payload,
                ensure_ascii=False,
                separators=(",", ":"),
            ).encode("utf-8")
            if len(body_bytes) > MAX_MATCHLOG_BYTES:
                log.error(
                    "[%s] Quarantining oversized serialized matchlog %s (%d bytes > %d bytes)",
                    rt.config.slug,
                    filename,
                    len(body_bytes),
                    MAX_MATCHLOG_BYTES,
                )
                self._quarantine_matchlog(rt, entry, present_names, now_val)
                continue

            try:
                status, resp_headers, resp_bytes = self._http_request(
                    "POST",
                    "/api/internal/matches/ingest",
                    rt.config.api_token,
                    body=body_bytes,
                )
            except Exception as exc:
                delay = self._schedule_backoff(rt, filename, now_val)
                log.warning(
                    "[%s] Match ingest failed for %s (%s); retry in %.1fs",
                    rt.config.slug,
                    filename,
                    exc,
                    delay,
                )
                continue

            if status == 200:
                try:
                    resp_json = json.loads(resp_bytes.decode("utf-8"))
                except Exception as exc:
                    delay = self._schedule_backoff(rt, filename, now_val)
                    log.warning(
                        "[%s] Invalid JSON from Hub for %s (%s); retry in %.1fs",
                        rt.config.slug,
                        filename,
                        exc,
                        delay,
                    )
                    continue

                resp_status = resp_json.get("status")
                if resp_status == "ingested":
                    is_ranked = bool(resp_json.get("isRanked", False))
                    if is_ranked:
                        # Sync regional ratings BEFORE writing match_result.dat so
                        # AngelScript reloads the updated post-match ratings.dat on
                        # the same intermission tick.
                        self.sync_all_ratings(force=False, now_mono=now_val)
                    result_text = format_match_result_dat(resp_json, unix_val)
                    atomic_write_text(rt.ranked_dir / "match_result.dat", result_text)
                    rt.mark_sent(filename, present_names=present_names)
                    ingested_any = True
                    # S9-06: Force-refresh cup_assignment right after match ingest so
                    # completed cup series clear promptly before the next warmup tick.
                    self.sync_cup_assignment(rt, force=True, now_mono=now_val)
                    log.info(
                        "[%s] Ingested match %s (ranked=%s)",
                        rt.config.slug,
                        resp_json.get("matchUuid", filename),
                        resp_json.get("isRanked"),
                    )
                elif resp_status == "duplicate":
                    rt.mark_sent(filename, present_names=present_names)
                    log.info("[%s] Duplicate matchlog %s marked sent", rt.config.slug, filename)
                else:
                    delay = self._schedule_backoff(rt, filename, now_val)
                    log.warning(
                        "[%s] Unexpected ingest status %r for %s; retry in %.1fs",
                        rt.config.slug,
                        resp_status,
                        filename,
                        delay,
                    )
            elif status in (400, 413):
                hub_err = _extract_hub_json_error(resp_headers, resp_bytes)
                if hub_err is not None:
                    log.error(
                        "[%s] Rejected matchlog %s with HTTP %d: %s",
                        rt.config.slug,
                        filename,
                        status,
                        hub_err[:300],
                    )
                    self._quarantine_matchlog(rt, entry, present_names, now_val)
                else:
                    delay = self._schedule_backoff(rt, filename, now_val)
                    log.warning(
                        "[%s] Non-JSON HTTP %d for %s; retry in %.1fs",
                        rt.config.slug,
                        status,
                        filename,
                        delay,
                    )
            else:
                delay = self._schedule_backoff(rt, filename, now_val)
                log.warning(
                    "[%s] Hub returned HTTP %d for %s; retry in %.1fs",
                    rt.config.slug,
                    status,
                    filename,
                    delay,
                )

        return ingested_any

    def _resolve_map_scan_paths(self, rt: InstanceRuntime) -> list[Path]:
        paths: list[Path] = [rt.config.basewf_path]
        shared = rt.config.server_basewf_path or self.config.server_basewf_path
        if shared is not None:
            paths.append(shared)
        elif DEFAULT_SERVER_BASEWF_PATH.is_dir():
            paths.append(DEFAULT_SERVER_BASEWF_PATH)
        return paths

    def sync_server_maps(
        self,
        rt: InstanceRuntime,
        force: bool = False,
        now_mono: float | None = None,
    ) -> bool:
        now_val = time.monotonic() if now_mono is None else now_mono
        maps_list = discover_installed_maps(self._resolve_map_scan_paths(rt))

        if not force and rt.last_synced_maps is not None and maps_list == rt.last_synced_maps:
            rt.last_server_maps_sync_ts = now_val
            rt.server_maps_sync_retry = RetryState()
            return True

        body_bytes = json.dumps(
            {"maps": maps_list},
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode("utf-8")

        try:
            status, _, _ = self._http_request(
                "POST",
                "/api/internal/server-maps",
                rt.config.api_token,
                body=body_bytes,
            )
        except Exception as exc:
            delay = _advance_backoff(rt.server_maps_sync_retry, now_val)
            log.warning("[%s] Server maps sync failed (%s); retry in %.1fs", rt.config.slug, exc, delay)
            return False

        if 200 <= status < 300:
            rt.last_synced_maps = maps_list
            rt.last_server_maps_sync_ts = now_val
            rt.server_maps_sync_retry = RetryState()
            log.info("[%s] Synced %d installed server map(s)", rt.config.slug, len(maps_list))
            return True

        delay = _advance_backoff(rt.server_maps_sync_retry, now_val)
        log.warning("[%s] Server maps sync returned HTTP %d; retry in %.1fs", rt.config.slug, status, delay)
        return False

    def sync_all_server_maps(self, force: bool = False, now_mono: float | None = None) -> None:
        mono_val = time.monotonic() if now_mono is None else now_mono
        for rt in self.runtimes:
            try:
                self.sync_server_maps(rt, force=force, now_mono=mono_val)
            except Exception as exc:
                log.exception("[%s] Unexpected error syncing server maps: %s", rt.config.slug, exc)

    @staticmethod
    def _is_sync_due(now_mono: float, last_sync_ts: float, interval_sec: float, retry: RetryState) -> bool:
        if retry.attempts > 0:
            return now_mono >= retry.next_retry_ts
        return (now_mono - last_sync_ts) >= interval_sec

    def tick(self, now_mono: float | None = None, now_unix: int | None = None) -> None:
        mono_val = time.monotonic() if now_mono is None else now_mono
        unix_val = int(time.time()) if now_unix is None else now_unix

        for rt in self.runtimes:
            try:
                self.flush_moderation_events(rt, now_mono=mono_val)
            except Exception as exc:
                log.exception("[%s] Unexpected error flushing moderation events: %s", rt.config.slug, exc)
            try:
                self.flush_client_settings(rt, now_mono=mono_val)
            except Exception as exc:
                log.exception("[%s] Unexpected error flushing client settings: %s", rt.config.slug, exc)
            try:
                if (mono_val - rt.last_veto_events_poll_ts) >= self.config.poll_veto_events_interval_sec:
                    self.poll_veto_events(rt, now_mono=mono_val)
            except Exception as exc:
                log.exception("[%s] Unexpected error polling veto events: %s", rt.config.slug, exc)
            try:
                self.poll_instance_matchlogs(rt, now_mono=mono_val, now_unix=unix_val)
            except Exception as exc:
                log.exception("[%s] Unexpected error polling matchlogs: %s", rt.config.slug, exc)

        for rt in self.runtimes:
            if self._is_sync_due(
                mono_val,
                rt.last_sync_ts,
                self.config.sync_ratings_interval_sec,
                rt.ratings_sync_retry,
            ):
                self.sync_ratings(rt, force=False, now_mono=mono_val)
            if self._is_sync_due(
                mono_val,
                rt.last_mod_sync_ts,
                self.config.sync_moderation_interval_sec,
                rt.mod_sync_retry,
            ):
                self.sync_moderation(rt, force=False, now_mono=mono_val)
            if self._is_sync_due(
                mono_val,
                rt.last_clip_perms_sync_ts,
                self.config.sync_clip_perms_interval_sec,
                rt.clip_perms_sync_retry,
            ):
                self.sync_clip_perms(rt, force=False, now_mono=mono_val)
            if self._is_sync_due(
                mono_val,
                rt.last_mappools_sync_ts,
                self.config.sync_mappools_interval_sec,
                rt.mappools_sync_retry,
            ):
                self.sync_mappools(rt, force=False, now_mono=mono_val)
            if self._is_sync_due(
                mono_val,
                rt.last_cup_assignment_sync_ts,
                self.config.sync_cup_assignment_interval_sec,
                rt.cup_assignment_sync_retry,
            ):
                self.sync_cup_assignment(rt, force=False, now_mono=mono_val)
            if self._is_sync_due(
                mono_val,
                rt.last_server_maps_sync_ts,
                self.config.sync_server_maps_interval_sec,
                rt.server_maps_sync_retry,
            ):
                self.sync_server_maps(rt, force=False, now_mono=mono_val)

    def run_forever(self) -> None:
        stop_requested = False

        def handle_signal(signum: int, _frame: Any) -> None:
            nonlocal stop_requested
            log.info("Received signal %d; shutting down.", signum)
            stop_requested = True

        signal.signal(signal.SIGINT, handle_signal)
        signal.signal(signal.SIGTERM, handle_signal)

        self.sync_all_ratings(force=False)
        self.sync_all_moderation(force=False)
        self.sync_all_clip_perms(force=False)
        self.sync_all_mappools(force=False)
        self.sync_all_cup_assignments(force=False)
        self.sync_all_server_maps(force=False)
        interval_sec = self.config.poll_match_interval_ms / 1000.0

        while not stop_requested:
            try:
                self.tick()
            except Exception as exc:
                log.exception("Unhandled error in sidecar tick: %s", exc)
            time.sleep(interval_sec)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Warfork Ranked game-node sidecar daemon")
    parser.add_argument(
        "--config",
        default="/etc/warfork-ranked/sidecar.json",
        help="Path to sidecar JSON config (default: /etc/warfork-ranked/sidecar.json)",
    )
    parser.add_argument(
        "--once",
        action="store_true",
        help="Sync ratings, moderation, clip permissions, and poll matchlogs once, then exit.",
    )
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(message)s",
    )

    config = load_config(Path(args.config))
    runner = SidecarRunner(config)

    if args.once:
        runner.sync_all_ratings(force=False)
        runner.sync_all_moderation(force=False)
        runner.sync_all_clip_perms(force=False)
        runner.sync_all_mappools(force=False)
        runner.sync_all_cup_assignments(force=False)
        runner.sync_all_server_maps(force=False)
        runner.tick()
        return 0

    runner.run_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
