import http.server
import json
import tempfile
import threading
import unittest
import zipfile
from pathlib import Path
from unittest import mock

import sidecar.warfork_ranked_sidecar as sidecar_mod
from sidecar.warfork_ranked_sidecar import (
    MAX_MATCHLOG_BYTES,
    InstanceConfig,
    RedirectBlockedError,
    SidecarConfig,
    SidecarRunner,
    atomic_write_text,
    discover_installed_maps,
    format_clip_perms_dat,
    format_cup_assignment_dat,
    format_mappools_dat,
    format_match_result_dat,
    format_moderation_dat,
    format_ratings_dat,
    load_config,
    sanitize_quoted_name,
    sanitize_token,
    validate_hub_url,
)


class SidecarFormattingTests(unittest.TestCase):
    def test_sanitize_helpers(self) -> None:
        self.assertEqual(sanitize_token("  EU-West \n"), "EU-West")
        self.assertEqual(sanitize_token("   ", "-"), "-")
        self.assertEqual(sanitize_quoted_name('^1"Evil"\nName\t'), "^1'Evil'Name")
        self.assertEqual(sanitize_quoted_name("   "), "Player")
        self.assertEqual(len(sanitize_quoted_name("A" * 100)), 64)

    def test_p1b12_3_sanitize_token_strips_com_parse_comments(self) -> None:
        # Qfusion COM_ParseExt2_r treats unquoted `//` and `/*` as comment starts.
        self.assertEqual(sanitize_token("//line_comment"), "line_comment")
        self.assertEqual(sanitize_token("/*block_comment*/"), "block_comment")
        self.assertEqual(sanitize_token("///", "-"), "-")
        self.assertEqual(sanitize_token("/**/", "-"), "-")
        self.assertEqual(sanitize_token("wfdm12//injected"), "wfdm12injected")
        self.assertEqual(sanitize_token("EU/*mid*/West"), "EUmidWest")

        _, ratings_text = format_ratings_dat(
            {
                "version": "v1//drop",
                "regionLabel": "/*EU*/",
                "players": {
                    "76561198000000001//x": {
                        "overall": {
                            "displayRating": 1500,
                            "rank": 1,
                            "isProvisional": False,
                            "matchesPlayed": 5,
                            "provisionalThreshold": 5,
                        },
                        "maps": {
                            "//wfdm12": {
                                "displayRating": 1510,
                                "rank": 1,
                                "isProvisional": False,
                                "matchesPlayed": 3,
                                "provisionalThreshold": 3,
                            }
                        },
                    }
                },
            }
        )
        self.assertNotIn("//", ratings_text)
        self.assertNotIn("/*", ratings_text)

        result_text = format_match_result_dat(
            {
                "matchUuid": "m1//evil",
                "regionLabel": "/*NA*/",
                "map": "//wfdm12",
                "isRanked": False,
                "unrankedReason": "//too_short",
                "players": [],
            },
            1787851200,
        )
        self.assertNotIn("//", result_text)
        self.assertNotIn("/*", result_text)

    def test_format_ratings_dat_sorted_and_complete(self) -> None:
        snapshot = {
            "version": "abc123def4560001",
            "regionLabel": "EU",
            "players": {
                "76561198000000002": {
                    "overall": {
                        "displayRating": 1580,
                        "rank": None,
                        "isProvisional": True,
                        "matchesPlayed": 2,
                        "provisionalThreshold": 5,
                    },
                    "maps": {},
                },
                "76561198000000001": {
                    "overall": {
                        "displayRating": 1642,
                        "rank": 4,
                        "isProvisional": False,
                        "matchesPlayed": 12,
                        "provisionalThreshold": 5,
                    },
                    "maps": {
                        "wfdm12": {
                            "displayRating": 1710,
                            "rank": 2,
                            "isProvisional": False,
                            "matchesPlayed": 7,
                            "provisionalThreshold": 3,
                        }
                    },
                    "achievements": {
                        "unlockedCount": 12,
                        "totalCount": 58,
                        "title": "Giant Killer",
                        "recent": ["Giant Killer", "Electrobolt Surgeon"],
                    },
                },
            },
        }
        ver, text = format_ratings_dat(snapshot)
        self.assertEqual(ver, "abc123def4560001")
        lines = text.strip().splitlines()
        self.assertEqual(lines[0], "VERSION abc123def4560001 EU")
        self.assertEqual(lines[1], "P 76561198000000001 all 1642 4 0 12 5")
        self.assertEqual(lines[2], "P 76561198000000001 wfdm12 1710 2 0 7 3")
        self.assertEqual(
            lines[3],
            'A 76561198000000001 12 58 "Giant Killer" "Giant Killer | Electrobolt Surgeon"',
        )
        self.assertEqual(lines[4], "P 76561198000000002 all 1580 0 1 2 5")

    def test_format_match_result_dat_ranked_and_unranked(self) -> None:
        ranked_resp = {
            "matchUuid": "1787850600_duel_wfdm12_a4f9c2",
            "regionLabel": "EU",
            "map": "wfdm12",
            "isRanked": True,
            "unrankedReason": None,
            "players": [
                {
                    "steamId": "76561198000000001",
                    "rawName": '^1"ESCAPE"^7 twinks',
                    "score": 14,
                    "overall": {
                        "displayBefore": 1642,
                        "displayAfter": 1661,
                        "displayDelta": 19,
                        "rankBefore": 4,
                        "rankAfter": 3,
                        "wasProvisional": False,
                        "isProvisional": False,
                        "matchesPlayedAfter": 13,
                        "provisionalThreshold": 5,
                    },
                    "map": {
                        "displayBefore": 1710,
                        "displayAfter": 1724,
                        "displayDelta": 14,
                        "rankBefore": 2,
                        "rankAfter": 2,
                        "wasProvisional": False,
                        "isProvisional": False,
                        "matchesPlayedAfter": 8,
                        "provisionalThreshold": 3,
                    },
                }
            ],
            "achievements": [
                {
                    "steamId": "76561198000000001",
                    "rawName": '^1"ESCAPE"^7 twinks',
                    "tier": "gold",
                    "name": "Giant Killer",
                    "detail": 'Defeated a +240 "pro" opponent',
                }
            ],
        }
        out = format_match_result_dat(ranked_resp, 1787851200)
        lines = out.strip().splitlines()
        self.assertEqual(
            lines[0],
            "RESULT 1787850600_duel_wfdm12_a4f9c2 1787851200 EU wfdm12 1 -",
        )
        self.assertEqual(
            lines[1],
            'PLAYER 76561198000000001 "^1\'ESCAPE\'^7 twinks" 14 1642 1661 19 4 3 0 0 13 5 1 1710 1724 14 2 2 0 0 8 3',
        )
        self.assertEqual(
            lines[2],
            'ACHIEVEMENT 76561198000000001 "^1\'ESCAPE\'^7 twinks" gold "Giant Killer" "Defeated a +240 \'pro\' opponent"',
        )

        unranked_out = format_match_result_dat(
            {
                "matchUuid": "1787850700_duel_wfdm12_112233",
                "regionLabel": "EU",
                "map": "wfdm12",
                "isRanked": False,
                "unrankedReason": "too_short",
                "players": [],
            },
            1787851205,
        )
        self.assertEqual(
            unranked_out.strip(),
            "RESULT 1787850700_duel_wfdm12_112233 1787851205 EU wfdm12 0 too_short",
        )

    def test_format_ratings_dat_xp_lines(self) -> None:
        snapshot = {
            "version": "xpver001",
            "regionLabel": "EU",
            "players": {
                "76561198000000001": {
                    "overall": {
                        "displayRating": 1642,
                        "rank": 4,
                        "isProvisional": False,
                        "matchesPlayed": 12,
                        "provisionalThreshold": 5,
                    },
                    "maps": {},
                    "xp": {
                        "level": 24,
                        "totalXp": 10650,
                        "xpIntoLevel": 330,
                        "xpToNextLevel": 770,
                        "rank": 7,
                    },
                },
                "76561198000000002": {
                    "overall": {
                        "displayRating": 1500,
                        "rank": None,
                        "isProvisional": True,
                        "matchesPlayed": 1,
                        "provisionalThreshold": 5,
                    },
                    "maps": {},
                    "xp": {
                        "level": 2,
                        "totalXp": 280,
                        "xpIntoLevel": 30,
                        "xpToNextLevel": 260,
                        "rank": None,
                    },
                },
                "76561198000000003": {
                    "overall": None,
                    "maps": {},
                    "xp": {
                        "level": 10,
                        "totalXp": 2760,
                        "xpIntoLevel": 0,
                        "xpToNextLevel": 390,
                        "rank": 42,
                    },
                },
            },
        }
        ver, text = format_ratings_dat(snapshot)
        self.assertEqual(ver, "xpver001")
        lines = text.strip().splitlines()
        self.assertEqual(lines[0], "VERSION xpver001 EU")
        self.assertEqual(lines[1], "P 76561198000000001 all 1642 4 0 12 5")
        self.assertEqual(lines[2], "X 76561198000000001 24 10650 330 770 7")
        self.assertEqual(lines[3], "P 76561198000000002 all 1500 0 1 1 5")
        self.assertEqual(lines[4], "X 76561198000000002 2 280 30 260 0")
        self.assertEqual(lines[5], "X 76561198000000003 10 2760 0 390 42")

    def test_format_match_result_dat_xp_lines(self) -> None:
        resp_with_xp = {
            "matchUuid": "1787850900_duel_wfdm12_xp1234",
            "regionLabel": "EU",
            "map": "wfdm12",
            "isRanked": True,
            "unrankedReason": None,
            "players": [],
            "xp": [
                {
                    "steamId": "76561198000000001",
                    "rawName": '^1"Winner"\n\tPlayer',
                    "xpGained": 320,
                    "levelBefore": 9,
                    "levelAfter": 10,
                    "totalXpAfter": 2800,
                    "summary": 'Duel +100, Win +50, "Midair" +20\n\x07New Map +100',
                },
                {
                    "steamId": "76561198000000002",
                    "rawName": "Forfeiter",
                    "xpGained": 0,
                    "levelBefore": 5,
                    "levelAfter": 5,
                    "totalXpAfter": 1200,
                    "summary": "",
                },
            ],
        }
        out = format_match_result_dat(resp_with_xp, 1787851300)
        lines = out.strip().splitlines()
        self.assertEqual(
            lines[0],
            "RESULT 1787850900_duel_wfdm12_xp1234 1787851300 EU wfdm12 1 -",
        )
        self.assertEqual(
            lines[1],
            'XP 76561198000000001 "^1\'Winner\'Player" 320 9 10 2800 "Duel +100, Win +50, \'Midair\' +20New Map +100"',
        )
        self.assertEqual(
            lines[2],
            'XP 76561198000000002 "Forfeiter" 0 5 5 1200 "-"',
        )

        # Missing xp field is handled gracefully
        out_missing_xp = format_match_result_dat(
            {
                "matchUuid": "1787850901_duel_wfdm12_noxp00",
                "regionLabel": "NA",
                "map": "wfdm5",
                "isRanked": True,
                "unrankedReason": None,
                "players": [],
            },
            1787851305,
        )
        self.assertEqual(
            out_missing_xp.strip(),
            "RESULT 1787850901_duel_wfdm12_noxp00 1787851305 NA wfdm5 1 -",
        )

    def test_format_moderation_dat_sorted_and_complete(self) -> None:
        snapshot = {
            "version": "a1b2c3d4e5f60718",
            "bans": [
                {"steamId": "76561198000000002", "expiresAt": 1798000000},
                {"steamId": "76561198000000001", "expiresAt": None},
            ],
            "slurRules": [
                {"id": 5, "normalizedTerm": "kys", "matchMode": "word"},
                {"id": 1, "normalizedTerm": "badwordtest", "matchMode": "substring"},
            ],
            "allowlist": ["snigger", "retardant"],
        }
        ver, text = format_moderation_dat(snapshot)
        self.assertEqual(ver, "a1b2c3d4e5f60718")
        lines = text.strip().splitlines()
        self.assertEqual(lines[0], "VERSION a1b2c3d4e5f60718")
        self.assertEqual(lines[1], "BAN 76561198000000001 0")
        self.assertEqual(lines[2], "BAN 76561198000000002 1798000000")
        self.assertEqual(lines[3], 'ALLOW "retardant"')
        self.assertEqual(lines[4], 'ALLOW "snigger"')
        self.assertEqual(lines[5], 'SLUR 1 substring "badwordtest"')
        self.assertEqual(lines[6], 'SLUR 5 word "kys"')

    def test_format_clip_perms_dat_sorted_and_deduped(self) -> None:
        snapshot = {
            "version": "1122334455667788",
            "allowedSteamIds": [
                "76561198000000002",
                "76561198000000001",
                "76561198000000002",
            ],
        }
        ver, text = format_clip_perms_dat(snapshot)
        self.assertEqual(ver, "1122334455667788")
        lines = text.strip().splitlines()
        self.assertEqual(lines[0], "VERSION 1122334455667788")
        self.assertEqual(lines[1], "ALLOW 76561198000000001")
        self.assertEqual(lines[2], "ALLOW 76561198000000002")
        self.assertEqual(len(lines), 3)

    def test_format_mappools_dat_and_comment_sanitization(self) -> None:
        snapshot = {
            "version": "mpver1//drop",
            "pools": [
                {
                    "slug": "default",
                    "displayName": 'Default "Ranked" Duel',
                    "source": "default",
                    "maps": ["wfdm2", "wfdm5", "wfdm2", "#q3dm6", "wfdm12//x"],
                },
                {
                    "slug": "winter-cup-1",
                    "displayName": "Winter Cup #1",
                    "source": "competition",
                    "maps": ["wfdm2", "wfdm5", "wfdm12"],
                },
                {
                    "slug": "winter-cup-1",
                    "displayName": "Duplicate Ignored",
                    "source": "pickup",
                    "maps": ["wfdm6"],
                },
                {
                    "slug": "classic",
                    "displayName": "Classic",
                    "source": "pickup",
                    "maps": [],
                },
            ],
        }
        ver, text = format_mappools_dat(snapshot)
        self.assertEqual(ver, "mpver1drop")
        self.assertNotIn("//", text)
        self.assertNotIn("/*", text)
        lines = text.strip().splitlines()
        self.assertEqual(lines[0], "VERSION mpver1drop")
        self.assertEqual(
            lines[1],
            'POOL default "Default \'Ranked\' Duel" wfdm2 wfdm5 #q3dm6 wfdm12x',
        )
        self.assertEqual(
            lines[2],
            'POOL winter-cup-1 "Winter Cup #1" wfdm2 wfdm5 wfdm12',
        )
        self.assertEqual(lines[3], 'POOL classic "Classic"')
        self.assertEqual(len(lines), 4)

    def test_format_ratings_dat_openskill_mu_sigma_tokens(self) -> None:
        snapshot = {
            "version": "osver1",
            "regionLabel": "EU",
            "players": {
                "76561198000000001": {
                    "overall": {
                        "displayRating": 1642,
                        "rank": 4,
                        "isProvisional": False,
                        "matchesPlayed": 12,
                        "provisionalThreshold": 5,
                        "mu": 28.55,
                        "sigma": 2.91234,
                    },
                    "maps": {
                        "wfdm12": {
                            "displayRating": 1710,
                            "rank": 2,
                            "isProvisional": False,
                            "matchesPlayed": 7,
                            "provisionalThreshold": 3,
                            "mu": 30.25,
                            "sigma": 3.1,
                        }
                    },
                },
                "76561198000000002": {
                    "overall": {
                        "displayRating": 1500,
                        "rank": None,
                        "isProvisional": True,
                        "matchesPlayed": 1,
                        "provisionalThreshold": 5,
                    },
                    "maps": {},
                },
            },
        }
        ver, text = format_ratings_dat(snapshot)
        self.assertEqual(ver, "osver1")
        lines = text.strip().splitlines()
        self.assertEqual(lines[0], "VERSION osver1 EU")
        self.assertEqual(lines[1], "P 76561198000000001 all 1642 4 0 12 5 28.5500 2.9123")
        self.assertEqual(lines[2], "P 76561198000000001 wfdm12 1710 2 0 7 3 30.2500 3.1000")
        self.assertEqual(lines[3], "P 76561198000000002 all 1500 0 1 1 5")

    def test_format_cup_assignment_dat_active_and_none(self) -> None:
        ver, text = format_cup_assignment_dat({"version": "assign_none_1", "assignment": None})
        self.assertEqual(ver, "assign_none_1")
        self.assertEqual(text.strip().splitlines(), ["VERSION assign_none_1", "NONE"])

        ver2, text2 = format_cup_assignment_dat(
            {
                "version": "assign_42//v1",
                "assignment": {
                    "cupMatchId": 42,
                    "competitionId": 7,
                    "bestOf": 5,
                    "player1MapAdvantage": 1,
                    "vetoMode": "ban_first",
                    "vetoVenue": "either",
                    "vetoStatus": "completed",
                    "player1SteamId": "76561198000000001",
                    "player2SteamId": "76561198000000002",
                    "poolMaps": ["wfdm1", "wfdm2", "wfdm5", "wfdm6", "wfdm12"],
                    "pickedMaps": ["wfdm12", "wfdm5", "wfdm1", "wfdm2"],
                },
            }
        )
        self.assertEqual(ver2, "assign_42v1")
        lines = text2.strip().splitlines()
        self.assertEqual(lines[0], "VERSION assign_42v1")
        self.assertEqual(
            lines[1],
            "ASSIGN 42 7 5 1 ban_first either completed 76561198000000001 76561198000000002",
        )
        self.assertEqual(lines[2], "POOL wfdm1 wfdm2 wfdm5 wfdm6 wfdm12")
        self.assertEqual(lines[3], "PICKED wfdm12 wfdm5 wfdm1 wfdm2")


class MockHubState:
    def __init__(self) -> None:
        self.ratings_requests: list[str | None] = []
        self.moderation_requests: list[str | None] = []
        self.clip_perms_requests: list[str | None] = []
        self.mappools_requests: list[str | None] = []
        self.cup_assignment_requests: list[str | None] = []
        self.veto_events: list[dict] = []
        self.moderation_events: list[dict] = []
        self.ingest_requests: list[dict] = []
        self.cup_assignment_snapshot: dict = {
            "version": "assign_v1",
            "assignment": {
                "cupMatchId": 42,
                "competitionId": 7,
                "bestOf": 5,
                "player1MapAdvantage": 1,
                "vetoMode": "ban_first",
                "vetoVenue": "either",
                "vetoStatus": "pending",
                "player1SteamId": "76561198000000001",
                "player2SteamId": "76561198000000002",
                "poolMaps": ["wfdm1", "wfdm2", "wfdm5", "wfdm6", "wfdm12"],
                "pickedMaps": [],
            },
        }
        self.next_cup_assignment_status = 200
        self.next_veto_events_status = 200
        self.mappools_snapshot = {
            "version": "mpver1",
            "generatedAt": "2026-12-25T17:00:00Z",
            "pools": [
                {
                    "slug": "default",
                    "displayName": "Default Ranked Duel",
                    "source": "default",
                    "maps": ["wfdm2", "wfdm5", "wfdm12"],
                },
                {
                    "slug": "winter-cup-1",
                    "displayName": "Winter Cup #1",
                    "source": "competition",
                    "maps": ["wfdm2", "wfdm12"],
                },
            ],
        }
        self.clip_perms_snapshot = {
            "version": "clipver1",
            "generatedAt": "2026-12-22T01:00:00Z",
            "allowedSteamIds": ["76561198000000001"],
        }
        self.mod_snapshot = {
            "version": "modver1",
            "generatedAt": "2026-12-21T19:00:00Z",
            "bans": [{"steamId": "76561198000000099", "expiresAt": None}],
            "slurRules": [{"id": 1, "normalizedTerm": "badwordtest", "matchMode": "substring"}],
            "allowlist": ["retardant"],
        }
        self.next_mod_events_status = 200
        self.reject_mod_event_if_invalid = False
        self.snapshot = {
            "version": "ver1",
            "region": "eu-west",
            "regionLabel": "EU",
            "gametype": "duel",
            "seasonId": "all-time",
            "registeredMaps": ["wfdm12"],
            "players": {
                "76561198000000001": {
                    "overall": {
                        "displayRating": 1500,
                        "rank": 1,
                        "isProvisional": False,
                        "matchesPlayed": 5,
                        "provisionalThreshold": 5,
                    },
                    "maps": {},
                }
            },
        }
        self.next_ingest_status = 200
        self.next_ingest_response: dict = {}
        self.next_ingest_raw_body: bytes | None = None
        self.next_ingest_content_type = "application/json; charset=utf-8"
        self.next_ratings_status = 200
        self.next_mod_status = 200
        self.next_clip_perms_status = 200
        self.next_mappools_status = 200
        self.redirect_status: int | None = None
        self.redirect_location: str | None = None


def make_handler(state: MockHubState):
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args) -> None:
            return

        def _maybe_redirect(self) -> bool:
            if state.redirect_status is None:
                return False
            self.send_response(state.redirect_status)
            if state.redirect_location is not None:
                self.send_header("Location", state.redirect_location)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return True

        def do_GET(self) -> None:
            if self.path not in (
                "/api/internal/ratings",
                "/api/internal/moderation",
                "/api/internal/clips/permissions",
                "/api/internal/mappools",
                "/api/internal/cup-assignment",
            ):
                self.send_response(404)
                self.end_headers()
                return
            if self.headers.get("Authorization") not in (
                "Bearer wfr_test_token",
                "Bearer wfr_test_token_2",
            ):
                self.send_response(401)
                self.end_headers()
                return
            if self._maybe_redirect():
                return
            inm = self.headers.get("If-None-Match")
            if self.path == "/api/internal/moderation":
                state.moderation_requests.append(inm)
                if state.next_mod_status != 200:
                    err_body = json.dumps({"error": "mod unavailable"}).encode("utf-8")
                    self.send_response(state.next_mod_status)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(err_body)))
                    self.end_headers()
                    self.wfile.write(err_body)
                    return
                etag = f'"{state.mod_snapshot["version"]}"'
                if inm == etag:
                    self.send_response(304)
                    self.send_header("ETag", etag)
                    self.end_headers()
                    return
                body = json.dumps(state.mod_snapshot).encode("utf-8")
            elif self.path == "/api/internal/clips/permissions":
                state.clip_perms_requests.append(inm)
                if state.next_clip_perms_status != 200:
                    err_body = json.dumps({"error": "clip perms unavailable"}).encode("utf-8")
                    self.send_response(state.next_clip_perms_status)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(err_body)))
                    self.end_headers()
                    self.wfile.write(err_body)
                    return
                etag = f'"{state.clip_perms_snapshot["version"]}"'
                if inm == etag:
                    self.send_response(304)
                    self.send_header("ETag", etag)
                    self.end_headers()
                    return
                body = json.dumps(state.clip_perms_snapshot).encode("utf-8")
            elif self.path == "/api/internal/mappools":
                state.mappools_requests.append(inm)
                if state.next_mappools_status != 200:
                    err_body = json.dumps({"error": "mappools unavailable"}).encode("utf-8")
                    self.send_response(state.next_mappools_status)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(err_body)))
                    self.end_headers()
                    self.wfile.write(err_body)
                    return
                etag = f'"{state.mappools_snapshot["version"]}"'
                if inm == etag:
                    self.send_response(304)
                    self.send_header("ETag", etag)
                    self.end_headers()
                    return
                body = json.dumps(state.mappools_snapshot).encode("utf-8")
            elif self.path == "/api/internal/cup-assignment":
                state.cup_assignment_requests.append(inm)
                if state.next_cup_assignment_status != 200:
                    err_body = json.dumps({"error": "cup assignment unavailable"}).encode("utf-8")
                    self.send_response(state.next_cup_assignment_status)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(err_body)))
                    self.end_headers()
                    self.wfile.write(err_body)
                    return
                etag = f'"{state.cup_assignment_snapshot["version"]}"'
                if inm == etag:
                    self.send_response(304)
                    self.send_header("ETag", etag)
                    self.end_headers()
                    return
                body = json.dumps(state.cup_assignment_snapshot).encode("utf-8")
            else:
                state.ratings_requests.append(inm)
                if state.next_ratings_status != 200:
                    err_body = json.dumps({"error": "ratings unavailable"}).encode("utf-8")
                    self.send_response(state.next_ratings_status)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(err_body)))
                    self.end_headers()
                    self.wfile.write(err_body)
                    return
                etag = f'"{state.snapshot["version"]}"'
                if inm == etag:
                    self.send_response(304)
                    self.send_header("ETag", etag)
                    self.end_headers()
                    return
                body = json.dumps(state.snapshot).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("ETag", etag)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self) -> None:
            if self.path not in (
                "/api/internal/matches/ingest",
                "/api/internal/moderation/events",
                "/api/internal/competitions/veto-events",
            ):
                self.send_response(404)
                self.end_headers()
                return
            if self.headers.get("Authorization") not in (
                "Bearer wfr_test_token",
                "Bearer wfr_test_token_2",
            ):
                self.send_response(401)
                self.end_headers()
                return
            length = int(self.headers.get("Content-Length", "0"))
            raw_req = self.rfile.read(length)
            if self._maybe_redirect():
                return
            payload = json.loads(raw_req.decode("utf-8"))
            if self.path == "/api/internal/competitions/veto-events":
                state.veto_events.append(payload)
                if state.next_veto_events_status >= 400:
                    body = json.dumps({"error": f"veto status {state.next_veto_events_status}"}).encode("utf-8")
                else:
                    body = json.dumps({"status": "ok"}).encode("utf-8")
                self.send_response(state.next_veto_events_status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/api/internal/moderation/events":
                state.moderation_events.append(payload)
                events = payload.get("events", [])
                if state.reject_mod_event_if_invalid and any(
                    e.get("eventType") == "INVALID_TYPE" for e in events
                ):
                    body = json.dumps({"error": "Invalid eventType"}).encode("utf-8")
                    self.send_response(400)
                else:
                    body = json.dumps({"status": "recorded", "count": len(events)}).encode("utf-8")
                    self.send_response(state.next_mod_events_status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            state.ingest_requests.append(payload)
            if state.next_ingest_raw_body is not None:
                body = state.next_ingest_raw_body
            else:
                body = json.dumps(state.next_ingest_response).encode("utf-8")
            self.send_response(state.next_ingest_status)
            self.send_header("Content-Type", state.next_ingest_content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    return Handler


class SidecarIntegrationTests(unittest.TestCase):
    def test_sync_etag_ingest_duplicate_and_backoff(self) -> None:
        hub_state = MockHubState()
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(hub_state))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_address[1]

        try:
            with tempfile.TemporaryDirectory() as tmpdir:
                basewf = Path(tmpdir) / "basewf"
                (basewf / "matchlogs").mkdir(parents=True)
                cfg = SidecarConfig(
                    hub_url=f"http://127.0.0.1:{port}",
                    poll_match_interval_ms=250,
                    sync_ratings_interval_sec=30.0,
                    request_timeout_sec=5.0,
                    instances=[
                        InstanceConfig(
                            slug="eu-duel-1",
                            basewf_path=basewf,
                            api_token="wfr_test_token",
                        )
                    ],
                )
                runner = SidecarRunner(cfg)
                rt = runner.runtimes[0]

                # 1. Initial sync writes ratings.dat and ratings.ver
                self.assertTrue(runner.sync_ratings(rt, force=True))
                self.assertEqual((rt.ranked_dir / "ratings.ver").read_text().strip(), "ver1")
                self.assertIn("VERSION ver1 EU", (rt.ranked_dir / "ratings.dat").read_text())

                # 2. Subsequent non-forced sync sends If-None-Match and receives 304
                self.assertTrue(runner.sync_ratings(rt, force=False))
                self.assertEqual(hub_state.ratings_requests[-1], '"ver1"')

                # 3. 5xx error applies backoff and does not mark file sent
                match_file_1 = rt.matchlogs_dir / "1787850600_duel_wfdm12_a4f9c2.json"
                atomic_write_text(match_file_1, json.dumps({"matchUuid": "m1"}))
                hub_state.next_ingest_status = 500
                hub_state.next_ingest_response = {"error": "boom"}
                self.assertFalse(runner.poll_instance_matchlogs(rt, now_mono=100.0, now_unix=1000))
                self.assertNotIn(match_file_1.name, rt.sent_set)
                self.assertIn(match_file_1.name, rt.retries)
                # Still in backoff at 100.5s
                self.assertFalse(runner.poll_instance_matchlogs(rt, now_mono=100.5, now_unix=1001))
                self.assertEqual(len(hub_state.ingest_requests), 1)

                # 4. Retry after backoff succeeds and writes match_result.dat + syncs ratings
                hub_state.next_ingest_status = 200
                hub_state.next_ingest_response = {
                    "status": "ingested",
                    "matchUuid": "m1",
                    "regionLabel": "EU",
                    "map": "wfdm12",
                    "isRanked": True,
                    "unrankedReason": None,
                    "players": [],
                }
                hub_state.snapshot["version"] = "ver2"
                self.assertTrue(runner.poll_instance_matchlogs(rt, now_mono=102.0, now_unix=1002))
                self.assertIn(match_file_1.name, rt.sent_set)
                self.assertTrue(match_file_1.exists())  # Never deleted
                self.assertIn("RESULT m1 1002 EU wfdm12 1 -", (rt.ranked_dir / "match_result.dat").read_text())

                # 5. Duplicate response marks sent without overwriting match_result.dat
                match_file_2 = rt.matchlogs_dir / "1787850700_duel_wfdm12_b5e1a0.json"
                atomic_write_text(match_file_2, json.dumps({"matchUuid": "m2"}))
                hub_state.next_ingest_response = {"status": "duplicate", "matchUuid": "m2", "matchId": 2}
                self.assertFalse(runner.poll_instance_matchlogs(rt, now_mono=103.0, now_unix=1003))
                self.assertIn(match_file_2.name, rt.sent_set)
                self.assertIn("RESULT m1", (rt.ranked_dir / "match_result.dat").read_text())

                # 6. Moderation sync writes moderation.dat/moderation.ver and respects 304 ETag
                self.assertTrue(runner.sync_moderation(rt, force=True, now_mono=110.0))
                self.assertEqual((rt.ranked_dir / "moderation.ver").read_text().strip(), "modver1")
                self.assertIn("BAN 76561198000000099 0", (rt.ranked_dir / "moderation.dat").read_text())
                self.assertTrue(runner.sync_moderation(rt, force=False, now_mono=125.0))
                self.assertEqual(hub_state.moderation_requests[-1], '"modver1"')

                # 7. Moderation event flush posts batch and deletes acknowledged event files
                evt_file = rt.mod_events_dir / "1798000001_1_abcdef.json"
                atomic_write_text(
                    evt_file,
                    json.dumps(
                        {
                            "eventType": "slur_chat_kick",
                            "steamId": "76561198000000099",
                            "playerNameRaw": "^1Toxic",
                            "playerNameClean": "Toxic",
                            "channel": "say",
                            "offendingText": "badwordtest",
                            "matchedRuleId": 1,
                            "matchedTerm": "badwordtest",
                            "occurredAt": "2026-12-21T19:00:01Z",
                        }
                    ),
                )
                hub_state.next_mod_events_status = 500
                self.assertEqual(runner.flush_moderation_events(rt, now_mono=130.0), 0)
                self.assertTrue(evt_file.exists())

                hub_state.next_mod_events_status = 200
                self.assertEqual(runner.flush_moderation_events(rt, now_mono=135.0), 1)
                self.assertFalse(evt_file.exists())
                self.assertEqual(len(hub_state.moderation_events), 2)

                # 8. Clip permissions sync writes clip_perms.dat/ver, respects 304, and updates on version change
                self.assertTrue(runner.sync_clip_perms(rt, force=True, now_mono=140.0))
                self.assertEqual((rt.ranked_dir / "clip_perms.ver").read_text().strip(), "clipver1")
                self.assertIn("ALLOW 76561198000000001", (rt.ranked_dir / "clip_perms.dat").read_text())

                self.assertTrue(runner.sync_clip_perms(rt, force=False, now_mono=155.0))
                self.assertEqual(hub_state.clip_perms_requests[-1], '"clipver1"')

                hub_state.clip_perms_snapshot = {
                    "version": "clipver2",
                    "generatedAt": "2026-12-22T01:05:00Z",
                    "allowedSteamIds": ["76561198000000001", "76561198000000002"],
                }
                self.assertTrue(runner.sync_clip_perms(rt, force=False, now_mono=170.0))
                self.assertEqual((rt.ranked_dir / "clip_perms.ver").read_text().strip(), "clipver2")
                self.assertIn("ALLOW 76561198000000002", (rt.ranked_dir / "clip_perms.dat").read_text())

                # 9. Self-heal if clip_perms.dat is deleted externally (does not send If-None-Match)
                (rt.ranked_dir / "clip_perms.dat").unlink()
                self.assertTrue(runner.sync_clip_perms(rt, force=False, now_mono=190.0))
                self.assertIsNone(hub_state.clip_perms_requests[-1])
                self.assertTrue((rt.ranked_dir / "clip_perms.dat").exists())

                # 10. HTTP 403 (temporarily retired server) backs off instead of dropping matchlogs or mod events
                match_file_403 = rt.matchlogs_dir / "1787850800_duel_wfdm12_403test.json"
                atomic_write_text(match_file_403, json.dumps({"matchUuid": "m403"}))
                hub_state.next_ingest_status = 403
                hub_state.next_ingest_response = {"error": "Server inactive"}
                self.assertFalse(runner.poll_instance_matchlogs(rt, now_mono=200.0, now_unix=2000))
                self.assertNotIn(match_file_403.name, rt.sent_set)
                self.assertTrue(match_file_403.exists())
                self.assertIn(match_file_403.name, rt.retries)

                evt_403 = rt.mod_events_dir / "1798000010_1_403evt.json"
                atomic_write_text(evt_403, json.dumps({"eventType": "ban_kick"}))
                hub_state.next_mod_events_status = 403
                self.assertEqual(runner.flush_moderation_events(rt, now_mono=200.0), 0)
                self.assertTrue(evt_403.exists())

                # 11. HTTP 400 on matchlog quarantines into matchlogs/rejected/
                match_file_400 = rt.matchlogs_dir / "1787850900_duel_wfdm12_400test.json"
                atomic_write_text(match_file_400, json.dumps({"matchUuid": "m400"}))
                hub_state.next_ingest_status = 400
                hub_state.next_ingest_response = {"error": "Invalid payload"}
                self.assertFalse(runner.poll_instance_matchlogs(rt, now_mono=210.0, now_unix=2010))
                self.assertFalse(match_file_400.exists())
                self.assertTrue((rt.matchlogs_dir / "rejected" / match_file_400.name).exists())

                # 12. HTTP 400 on mixed moderation batch isolates bad event to rejected/ while flushing valid sibling
                evt_bad = rt.mod_events_dir / "1798000011_2_badevt.json"
                atomic_write_text(evt_bad, json.dumps({"eventType": "INVALID_TYPE"}))
                hub_state.next_mod_events_status = 200
                hub_state.reject_mod_event_if_invalid = True
                flushed = runner.flush_moderation_events(rt, now_mono=220.0)
                self.assertEqual(flushed, 1)
                self.assertFalse(evt_403.exists())
                self.assertFalse(evt_bad.exists())
                self.assertTrue((rt.mod_events_dir / "rejected" / evt_bad.name).exists())
        finally:
            server.shutdown()
            server.server_close()

    def test_p1b01_no_reingest_storm_with_over_200_unarchived_matchlogs(self) -> None:
        hub_state = MockHubState()
        hub_state.next_ingest_status = 200
        hub_state.next_ingest_response = {"status": "duplicate", "matchUuid": "dup", "matchId": 1}
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(hub_state))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_address[1]

        try:
            with tempfile.TemporaryDirectory() as tmpdir:
                basewf = Path(tmpdir) / "basewf"
                matchlogs_dir = basewf / "matchlogs"
                matchlogs_dir.mkdir(parents=True)

                # Populate 250 unarchived matchlogs (exceeding the legacy 200 cap).
                for idx in range(250):
                    fname = f"178785{idx:04d}_duel_wfdm12_{idx:06x}.json"
                    (matchlogs_dir / fname).write_text(
                        json.dumps({"matchUuid": f"m_{idx}"}),
                        encoding="utf-8",
                    )

                cfg = SidecarConfig(
                    hub_url=f"http://127.0.0.1:{port}",
                    poll_match_interval_ms=250,
                    sync_ratings_interval_sec=30.0,
                    request_timeout_sec=5.0,
                    instances=[
                        InstanceConfig(
                            slug="community-duel-1",
                            basewf_path=basewf,
                            api_token="wfr_test_token",
                        )
                    ],
                )
                runner = SidecarRunner(cfg)
                rt = runner.runtimes[0]

                # First poll processes each of the 250 unarchived files once.
                runner.poll_instance_matchlogs(rt, now_mono=10.0, now_unix=1000)
                self.assertEqual(len(hub_state.ingest_requests), 250)
                self.assertEqual(len(rt.sent_set), 250)

                # Subsequent 250ms ticks must make ZERO re-POSTs and ZERO state fsync writes.
                orig_atomic_write = sidecar_mod.atomic_write_text
                state_writes = 0

                def spy_atomic_write(target: Path, content: str) -> None:
                    nonlocal state_writes
                    if target == rt.state_file:
                        state_writes += 1
                    orig_atomic_write(target, content)

                with mock.patch.object(sidecar_mod, "atomic_write_text", side_effect=spy_atomic_write):
                    for tick_idx in range(5):
                        runner.poll_instance_matchlogs(
                            rt,
                            now_mono=10.25 * (tick_idx + 1),
                            now_unix=1001 + tick_idx,
                        )

                self.assertEqual(len(hub_state.ingest_requests), 250)
                self.assertEqual(state_writes, 0)

                # Reloading sidecar_state.json on restart preserves all 250 on-disk matchlogs.
                runner_restarted = SidecarRunner(cfg)
                rt_restarted = runner_restarted.runtimes[0]
                self.assertEqual(len(rt_restarted.sent_set), 250)
                runner_restarted.poll_instance_matchlogs(rt_restarted, now_mono=20.0, now_unix=1010)
                self.assertEqual(len(hub_state.ingest_requests), 250)

                # Simulate SFTP archiving the oldest 240 files, then 1 new file arriving:
                # absent files are pruned down to MAX_RETAINED_ABSENT_SENT_FILES (200) while
                # all 11 on-disk files remain tracked.
                all_sorted = sorted(p.name for p in matchlogs_dir.iterdir() if p.is_file())
                for archived_name in all_sorted[:240]:
                    (matchlogs_dir / archived_name).unlink()
                on_disk_remaining = set(all_sorted[240:])

                new_fname = "1787859999_duel_wfdm12_999999.json"
                (matchlogs_dir / new_fname).write_text(
                    json.dumps({"matchUuid": "m_new"}),
                    encoding="utf-8",
                )
                on_disk_remaining.add(new_fname)

                runner_restarted.poll_instance_matchlogs(rt_restarted, now_mono=25.0, now_unix=1020)
                self.assertEqual(len(hub_state.ingest_requests), 251)
                self.assertTrue(on_disk_remaining.issubset(rt_restarted.sent_set))
                self.assertEqual(len(rt_restarted.sent_files), 200 + len(on_disk_remaining))

                # Even if directory holds more files than MAX_SENT_FILES, bounded scan window
                # (< MAX_SENT_FILES) prevents any FIFO eviction cascade across ticks.
                with (
                    mock.patch.object(sidecar_mod, "MAX_SENT_FILES", 15),
                    mock.patch.object(sidecar_mod, "MAX_MATCHLOG_SCAN_FILES", 12),
                ):
                    for extra_idx in range(30):
                        ef = f"178786{extra_idx:04d}_duel_wfdm12_{extra_idx:06x}.json"
                        (matchlogs_dir / ef).write_text(
                            json.dumps({"matchUuid": f"m_extra_{extra_idx}"}),
                            encoding="utf-8",
                        )
                    runner_capped = SidecarRunner(cfg)
                    rt_capped = runner_capped.runtimes[0]
                    runner_capped.poll_instance_matchlogs(rt_capped, now_mono=30.0, now_unix=1030)
                    count_after_first = len(hub_state.ingest_requests)
                    self.assertLessEqual(len(rt_capped.sent_files), 15)

                    runner_capped.poll_instance_matchlogs(rt_capped, now_mono=30.25, now_unix=1031)
                    runner_capped.poll_instance_matchlogs(rt_capped, now_mono=30.50, now_unix=1032)
                    self.assertEqual(len(hub_state.ingest_requests), count_after_first)
        finally:
            server.shutdown()
            server.server_close()

    def test_p1b08_postmatch_ratings_order_inm_and_short_sync_backoff(self) -> None:
        hub_state = MockHubState()
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(hub_state))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_address[1]

        try:
            with tempfile.TemporaryDirectory() as tmpdir:
                basewf_1 = Path(tmpdir) / "duel-1" / "basewf"
                basewf_2 = Path(tmpdir) / "duel-2" / "basewf"
                (basewf_1 / "matchlogs").mkdir(parents=True)
                (basewf_2 / "matchlogs").mkdir(parents=True)

                cfg = SidecarConfig(
                    hub_url=f"http://127.0.0.1:{port}",
                    poll_match_interval_ms=250,
                    sync_ratings_interval_sec=30.0,
                    sync_moderation_interval_sec=15.0,
                    sync_clip_perms_interval_sec=15.0,
                    request_timeout_sec=5.0,
                    instances=[
                        InstanceConfig(
                            slug="na-east-duel-1",
                            basewf_path=basewf_1,
                            api_token="wfr_test_token",
                        ),
                        InstanceConfig(
                            slug="na-east-duel-2",
                            basewf_path=basewf_2,
                            api_token="wfr_test_token_2",
                        ),
                    ],
                )
                runner = SidecarRunner(cfg)
                rt1, rt2 = runner.runtimes

                # Initial sync at t=0.0 populates ver1 for ratings, modver1, clipver1.
                runner.sync_all_ratings(force=False, now_mono=0.0)
                runner.sync_all_moderation(force=False, now_mono=0.0)
                runner.sync_all_clip_perms(force=False, now_mono=0.0)
                self.assertEqual((rt1.ranked_dir / "ratings.ver").read_text().strip(), "ver1")
                self.assertEqual((rt2.ranked_dir / "ratings.ver").read_text().strip(), "ver1")

                # At t=20.0 (moderation & clip_perms due at >=15s, ratings not yet due at <30s),
                # a ranked match finishes on duel-1 and bumps Hub ratings snapshot to ver2.
                ranked_file = rt1.matchlogs_dir / "1787850600_duel_wfdm12_ranked1.json"
                atomic_write_text(ranked_file, json.dumps({"matchUuid": "m_ranked_1"}))
                hub_state.snapshot["version"] = "ver2"
                hub_state.mod_snapshot["version"] = "modver2"
                hub_state.clip_perms_snapshot["version"] = "clipver2"
                hub_state.next_ingest_status = 200
                hub_state.next_ingest_response = {
                    "status": "ingested",
                    "matchUuid": "m_ranked_1",
                    "regionLabel": "EU",
                    "map": "wfdm12",
                    "isRanked": True,
                    "unrankedReason": None,
                    "players": [],
                }

                orig_atomic_write = sidecar_mod.atomic_write_text
                observed_vers_at_match_result_write: tuple[str, str] | None = None

                def spy_atomic_write(target: Path, content: str) -> None:
                    nonlocal observed_vers_at_match_result_write
                    if target.name == "match_result.dat":
                        v1 = (rt1.ranked_dir / "ratings.ver").read_text().strip()
                        v2 = (rt2.ranked_dir / "ratings.ver").read_text().strip()
                        observed_vers_at_match_result_write = (v1, v2)
                    orig_atomic_write(target, content)

                ratings_req_before = len(hub_state.ratings_requests)
                with mock.patch.object(sidecar_mod, "atomic_write_text", side_effect=spy_atomic_write):
                    runner.tick(now_mono=20.0, now_unix=2000)

                # 1. ratings.dat/ratings.ver were updated to ver2 BEFORE match_result.dat was written.
                self.assertEqual(observed_vers_at_match_result_write, ("ver2", "ver2"))
                # 2. Post-match ratings sync sent If-None-Match: "ver1" and was NOT duplicated in tick().
                new_ratings_inm = hub_state.ratings_requests[ratings_req_before:]
                self.assertEqual(new_ratings_inm, ['"ver1"', '"ver1"'])
                # 3. tick() did NOT return early: due moderation and clip_perms syncs ran at t=20.0.
                self.assertEqual((rt1.ranked_dir / "moderation.ver").read_text().strip(), "modver2")
                self.assertEqual((rt1.ranked_dir / "clip_perms.ver").read_text().strip(), "clipver2")

                # 4. Unranked match at t=22.0 does NOT trigger an immediate ratings sync.
                unranked_file = rt1.matchlogs_dir / "1787850610_duel_wfdm12_unranked1.json"
                atomic_write_text(unranked_file, json.dumps({"matchUuid": "m_unranked_1"}))
                hub_state.next_ingest_response = {
                    "status": "ingested",
                    "matchUuid": "m_unranked_1",
                    "regionLabel": "EU",
                    "map": "wfdm12",
                    "isRanked": False,
                    "unrankedReason": "too_short",
                    "players": [],
                }
                ratings_req_before_unranked = len(hub_state.ratings_requests)
                runner.tick(now_mono=22.0, now_unix=2002)
                self.assertEqual(len(hub_state.ratings_requests), ratings_req_before_unranked)
                self.assertIn(
                    "RESULT m_unranked_1 2002 EU wfdm12 0 too_short",
                    (rt1.ranked_dir / "match_result.dat").read_text(),
                )

                # 5. Failed post-match sync_ratings writes match_result.dat and retries in 1.0s (not 30.0s).
                ranked_file_2 = rt1.matchlogs_dir / "1787850620_duel_wfdm12_ranked2.json"
                atomic_write_text(ranked_file_2, json.dumps({"matchUuid": "m_ranked_2"}))
                hub_state.snapshot["version"] = "ver3"
                hub_state.next_ratings_status = 503
                hub_state.next_ingest_response = {
                    "status": "ingested",
                    "matchUuid": "m_ranked_2",
                    "regionLabel": "EU",
                    "map": "wfdm12",
                    "isRanked": True,
                    "unrankedReason": None,
                    "players": [],
                }
                runner.tick(now_mono=25.0, now_unix=2005)
                self.assertIn(
                    "RESULT m_ranked_2 2005 EU wfdm12 1 -",
                    (rt1.ranked_dir / "match_result.dat").read_text(),
                )
                self.assertEqual((rt1.ranked_dir / "ratings.ver").read_text().strip(), "ver2")
                self.assertEqual(rt1.ratings_sync_retry.attempts, 1)
                self.assertAlmostEqual(rt1.ratings_sync_retry.next_retry_ts, 26.0)

                # At t=25.5s, still in 1.0s backoff.
                req_after_fail = len(hub_state.ratings_requests)
                runner.tick(now_mono=25.5, now_unix=2005)
                self.assertEqual(len(hub_state.ratings_requests), req_after_fail)

                # At t=26.0s (1.0s later, well within intermission and <30s interval), retry succeeds!
                hub_state.next_ratings_status = 200
                runner.tick(now_mono=26.0, now_unix=2006)
                self.assertEqual((rt1.ranked_dir / "ratings.ver").read_text().strip(), "ver3")
                self.assertEqual((rt2.ranked_dir / "ratings.ver").read_text().strip(), "ver3")
                self.assertEqual(rt1.ratings_sync_retry.attempts, 0)

                # 6. Failed periodic moderation & clip_perms syncs also apply 1.0s short backoff.
                hub_state.next_mod_status = 502
                hub_state.next_clip_perms_status = 502
                hub_state.mod_snapshot["version"] = "modver3"
                hub_state.clip_perms_snapshot["version"] = "clipver3"
                runner.tick(now_mono=36.0, now_unix=2016)
                self.assertEqual(rt1.mod_sync_retry.attempts, 1)
                self.assertAlmostEqual(rt1.mod_sync_retry.next_retry_ts, 37.0)
                self.assertEqual(rt1.clip_perms_sync_retry.attempts, 1)
                self.assertAlmostEqual(rt1.clip_perms_sync_retry.next_retry_ts, 37.0)

                hub_state.next_mod_status = 200
                hub_state.next_clip_perms_status = 200
                runner.tick(now_mono=37.0, now_unix=2017)
                self.assertEqual((rt1.ranked_dir / "moderation.ver").read_text().strip(), "modver3")
                self.assertEqual((rt1.ranked_dir / "clip_perms.ver").read_text().strip(), "clipver3")
        finally:
            server.shutdown()
            server.server_close()

    def test_p1b10_hub_url_https_validation(self) -> None:
        self.assertEqual(validate_hub_url("https://warforkranked.com/"), "https://warforkranked.com")
        self.assertEqual(validate_hub_url("http://127.0.0.1:4322/"), "http://127.0.0.1:4322")
        self.assertEqual(validate_hub_url("http://localhost:4322"), "http://localhost:4322")
        self.assertEqual(validate_hub_url("http://[::1]:4322"), "http://[::1]:4322")

        for insecure_or_bad in (
            "http://warforkranked.com",
            "http://139.99.40.18:4322",
            "http://127.0.0.1.evil.example",
            "http://localhost.evil.example",
            "http://localhost@evil.example",
            "https://user:pass@warforkranked.com",
            "https://warforkranked.com?foo=bar",
            "ftp://warforkranked.com",
            "warforkranked.com",
        ):
            with self.subTest(url=insecure_or_bad):
                with self.assertRaises(ValueError):
                    validate_hub_url(insecure_or_bad)

        with tempfile.TemporaryDirectory() as tmpdir:
            cfg_path = Path(tmpdir) / "sidecar.json"
            cfg_path.write_text(
                json.dumps(
                    {
                        "hubUrl": "http://warforkranked.com",
                        "instances": [
                            {
                                "slug": "eu-duel-1",
                                "basewfPath": str(Path(tmpdir) / "basewf"),
                                "apiToken": "wfr_test_token",
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            with self.assertRaises(ValueError):
                load_config(cfg_path)

    def test_p1b10_oversized_file_json_413_proxy_400_and_redirect_blocking(self) -> None:
        hub_state = MockHubState()
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(hub_state))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_address[1]

        spy_requests: list[tuple[str, str, str | None]] = []

        class SpyRedirectTarget(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args) -> None:
                return

            def do_GET(self) -> None:
                spy_requests.append(("GET", self.path, self.headers.get("Authorization")))
                self.send_response(200)
                self.end_headers()

            def do_POST(self) -> None:
                spy_requests.append(("POST", self.path, self.headers.get("Authorization")))
                self.send_response(200)
                self.end_headers()

        spy_server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SpyRedirectTarget)
        spy_thread = threading.Thread(target=spy_server.serve_forever, daemon=True)
        spy_thread.start()
        spy_port = spy_server.server_address[1]

        try:
            with tempfile.TemporaryDirectory() as tmpdir:
                basewf = Path(tmpdir) / "basewf"
                matchlogs_dir = basewf / "matchlogs"
                matchlogs_dir.mkdir(parents=True)

                cfg = SidecarConfig(
                    hub_url=f"http://127.0.0.1:{port}",
                    poll_match_interval_ms=250,
                    sync_ratings_interval_sec=30.0,
                    request_timeout_sec=5.0,
                    instances=[
                        InstanceConfig(
                            slug="eu-duel-1",
                            basewf_path=basewf,
                            api_token="wfr_test_token",
                        )
                    ],
                )
                runner = SidecarRunner(cfg)
                rt = runner.runtimes[0]

                # 1. Oversized matchlog (> 256 KB) is quarantined locally before reading/uploading.
                oversized_file = matchlogs_dir / "1787850100_duel_wfdm12_oversized.json"
                oversized_file.write_bytes(b'{"padding":"' + (b"x" * (MAX_MATCHLOG_BYTES + 100)) + b'"}')
                runner.poll_instance_matchlogs(rt, now_mono=10.0, now_unix=1000)
                self.assertEqual(len(hub_state.ingest_requests), 0)
                self.assertFalse(oversized_file.exists())
                self.assertTrue((matchlogs_dir / "rejected" / oversized_file.name).exists())

                # 2. Non-JSON proxy HTTP 400 / 413 and JSON without "error" string apply backoff (never quarantine).
                valid_file = matchlogs_dir / "1787850200_duel_wfdm12_proxy400.json"
                atomic_write_text(valid_file, json.dumps({"matchUuid": "m_proxy_test"}))

                hub_state.next_ingest_status = 400
                hub_state.next_ingest_content_type = "text/html; charset=utf-8"
                hub_state.next_ingest_raw_body = b"<html><body>400 Bad Request (edge proxy)</body></html>"
                runner.poll_instance_matchlogs(rt, now_mono=20.0, now_unix=1020)
                self.assertTrue(valid_file.exists())
                self.assertFalse((matchlogs_dir / "rejected" / valid_file.name).exists())
                self.assertIn(valid_file.name, rt.retries)

                hub_state.next_ingest_status = 413
                hub_state.next_ingest_content_type = "text/html"
                hub_state.next_ingest_raw_body = b"<html>413 Request Entity Too Large</html>"
                runner.poll_instance_matchlogs(rt, now_mono=21.5, now_unix=1022)
                self.assertTrue(valid_file.exists())
                self.assertFalse((matchlogs_dir / "rejected" / valid_file.name).exists())

                hub_state.next_ingest_status = 400
                hub_state.next_ingest_content_type = "application/json"
                hub_state.next_ingest_raw_body = b'{"message":"not a hub error object"}'
                runner.poll_instance_matchlogs(rt, now_mono=24.0, now_unix=1024)
                self.assertTrue(valid_file.exists())
                self.assertFalse((matchlogs_dir / "rejected" / valid_file.name).exists())

                # 3. Genuine Hub JSON 413 with {"error": "..."} quarantines the file and clears retry state.
                hub_state.next_ingest_status = 413
                hub_state.next_ingest_content_type = "application/json; charset=utf-8"
                hub_state.next_ingest_raw_body = json.dumps(
                    {"error": "Request body exceeds 262144 bytes"}
                ).encode("utf-8")
                runner.poll_instance_matchlogs(rt, now_mono=30.0, now_unix=1030)
                self.assertFalse(valid_file.exists())
                self.assertTrue((matchlogs_dir / "rejected" / valid_file.name).exists())
                self.assertNotIn(valid_file.name, rt.retries)

                # 4. 3xx redirects are rejected without following Location or leaking Authorization header.
                hub_state.redirect_status = 302
                hub_state.redirect_location = f"http://127.0.0.1:{spy_port}/capture"
                with self.assertRaises(RedirectBlockedError):
                    runner._http_request("GET", "/api/internal/ratings", "wfr_test_token")

                hub_state.redirect_status = 307
                redir_match = matchlogs_dir / "1787850300_duel_wfdm12_redir.json"
                atomic_write_text(redir_match, json.dumps({"matchUuid": "m_redir"}))
                self.assertFalse(runner.sync_ratings(rt, now_mono=40.0))
                self.assertFalse(runner.poll_instance_matchlogs(rt, now_mono=40.0, now_unix=1040))
                self.assertTrue(redir_match.exists())
                self.assertNotIn(redir_match.name, rt.sent_set)
                self.assertIn(redir_match.name, rt.retries)
                self.assertEqual(spy_requests, [])
        finally:
            server.shutdown()
            server.server_close()
            spy_server.shutdown()
            spy_server.server_close()

    def test_sync_mappools_etag_atomic_write_and_self_heal(self) -> None:
        hub_state = MockHubState()
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(hub_state))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_address[1]

        try:
            with tempfile.TemporaryDirectory() as tmpdir:
                basewf = Path(tmpdir) / "basewf"
                (basewf / "matchlogs").mkdir(parents=True)
                cfg = SidecarConfig(
                    hub_url=f"http://127.0.0.1:{port}",
                    poll_match_interval_ms=250,
                    sync_ratings_interval_sec=30.0,
                    sync_mappools_interval_sec=15.0,
                    request_timeout_sec=5.0,
                    instances=[
                        InstanceConfig(
                            slug="eu-duel-1",
                            basewf_path=basewf,
                            api_token="wfr_test_token",
                        )
                    ],
                )
                runner = SidecarRunner(cfg)
                rt = runner.runtimes[0]

                # 1. Initial sync writes mappools.dat strictly BEFORE mappools.ver.
                write_order: list[str] = []
                orig_atomic_write = sidecar_mod.atomic_write_text

                def spy_atomic_write(target: Path, content: str) -> None:
                    if target.name in ("mappools.dat", "mappools.ver"):
                        write_order.append(target.name)
                    orig_atomic_write(target, content)

                with mock.patch.object(sidecar_mod, "atomic_write_text", side_effect=spy_atomic_write):
                    self.assertTrue(runner.sync_mappools(rt, force=True, now_mono=0.0))

                self.assertEqual(write_order, ["mappools.dat", "mappools.ver"])
                self.assertEqual((rt.ranked_dir / "mappools.ver").read_text().strip(), "mpver1")
                dat_text = (rt.ranked_dir / "mappools.dat").read_text()
                self.assertIn("VERSION mpver1", dat_text)
                self.assertIn('POOL winter-cup-1 "Winter Cup #1" wfdm2 wfdm12', dat_text)

                # 2. Non-forced sync within 15s is skipped by tick(), and at 15s sends If-None-Match -> 304 without rewriting files.
                write_order.clear()
                req_before_304 = len(hub_state.mappools_requests)
                with mock.patch.object(sidecar_mod, "atomic_write_text", side_effect=spy_atomic_write):
                    runner.tick(now_mono=10.0, now_unix=1010)
                    self.assertEqual(len(hub_state.mappools_requests), req_before_304)
                    runner.tick(now_mono=15.0, now_unix=1015)

                self.assertEqual(hub_state.mappools_requests[-1], '"mpver1"')
                self.assertEqual(write_order, [])

                # 3. Version update triggers atomic rewrite with mappools.dat before mappools.ver.
                hub_state.mappools_snapshot = {
                    "version": "mpver2",
                    "generatedAt": "2026-12-25T17:05:00Z",
                    "pools": [
                        {
                            "slug": "default",
                            "displayName": "Default Ranked Duel",
                            "source": "default",
                            "maps": ["wfdm2", "wfdm5", "wfdm12"],
                        },
                        {
                            "slug": "retro",
                            "displayName": "Retro Duel",
                            "source": "pickup",
                            "maps": ["acidwdm2", "36dm22"],
                        },
                    ],
                }
                write_order.clear()
                with mock.patch.object(sidecar_mod, "atomic_write_text", side_effect=spy_atomic_write):
                    self.assertTrue(runner.sync_mappools(rt, force=False, now_mono=30.0))

                self.assertEqual(write_order, ["mappools.dat", "mappools.ver"])
                self.assertEqual((rt.ranked_dir / "mappools.ver").read_text().strip(), "mpver2")
                self.assertIn('POOL retro "Retro Duel" acidwdm2 36dm22', (rt.ranked_dir / "mappools.dat").read_text())

                # 4. External deletion of mappools.dat self-heals (omits If-None-Match).
                (rt.ranked_dir / "mappools.dat").unlink()
                self.assertTrue(runner.sync_mappools(rt, force=False, now_mono=45.0))
                self.assertIsNone(hub_state.mappools_requests[-1])
                self.assertTrue((rt.ranked_dir / "mappools.dat").exists())

                # 5. HTTP 502 triggers 1.0s backoff and recovers on retry.
                hub_state.next_mappools_status = 502
                self.assertFalse(runner.sync_mappools(rt, force=False, now_mono=60.0))
                self.assertEqual(rt.mappools_sync_retry.attempts, 1)
                self.assertAlmostEqual(rt.mappools_sync_retry.next_retry_ts, 61.0)

                hub_state.next_mappools_status = 200
                hub_state.mappools_snapshot["version"] = "mpver3"
                runner.tick(now_mono=61.0, now_unix=1061)
                self.assertEqual((rt.ranked_dir / "mappools.ver").read_text().strip(), "mpver3")
                self.assertEqual(rt.mappools_sync_retry.attempts, 0)
        finally:
            server.shutdown()
            server.server_close()

    def test_sync_cup_assignment_poll_veto_events_and_dm_matchlog_ingest(self) -> None:
        hub_state = MockHubState()
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(hub_state))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_address[1]

        try:
            with tempfile.TemporaryDirectory() as tmpdir:
                basewf = Path(tmpdir) / "basewf"
                (basewf / "matchlogs").mkdir(parents=True)
                cfg = SidecarConfig(
                    hub_url=f"http://127.0.0.1:{port}",
                    poll_match_interval_ms=250,
                    sync_ratings_interval_sec=30.0,
                    sync_cup_assignment_interval_sec=5.0,
                    poll_veto_events_interval_sec=1.5,
                    request_timeout_sec=5.0,
                    instances=[
                        InstanceConfig(
                            slug="eu-duel-1",
                            basewf_path=basewf,
                            api_token="wfr_test_token",
                        )
                    ],
                )
                runner = SidecarRunner(cfg)
                rt = runner.runtimes[0]

                # 1. sync_cup_assignment writes cup_assignment.dat strictly BEFORE cup_assignment.ver.
                write_order: list[str] = []
                orig_atomic_write = sidecar_mod.atomic_write_text

                def spy_atomic_write(target: Path, content: str) -> None:
                    if target.name in ("cup_assignment.dat", "cup_assignment.ver"):
                        write_order.append(target.name)
                    orig_atomic_write(target, content)

                with mock.patch.object(sidecar_mod, "atomic_write_text", side_effect=spy_atomic_write):
                    self.assertTrue(runner.sync_cup_assignment(rt, force=True, now_mono=0.0))

                self.assertEqual(write_order, ["cup_assignment.dat", "cup_assignment.ver"])
                self.assertEqual((rt.ranked_dir / "cup_assignment.ver").read_text().strip(), "assign_v1")
                dat_text = (rt.ranked_dir / "cup_assignment.dat").read_text()
                self.assertIn("VERSION assign_v1", dat_text)
                self.assertIn(
                    "ASSIGN 42 7 5 1 ban_first either pending 76561198000000001 76561198000000002",
                    dat_text,
                )

                # 2. Subsequent sync sends If-None-Match -> 304 without rewriting files.
                write_order.clear()
                with mock.patch.object(sidecar_mod, "atomic_write_text", side_effect=spy_atomic_write):
                    self.assertTrue(runner.sync_cup_assignment(rt, force=False, now_mono=5.0))
                self.assertEqual(hub_state.cup_assignment_requests[-1], '"assign_v1"')
                self.assertEqual(write_order, [])

                # 3. poll_veto_events: 5xx retains file & retries after backoff, 2xx deletes file.
                evt_started = rt.veto_events_dir / "1798000001_42_started.json"
                atomic_write_text(
                    evt_started,
                    json.dumps(
                        {
                            "eventType": "veto_started",
                            "cupMatchId": 42,
                            "coinTossWinnerSteamId": "76561198000000001",
                            "firstActorSteamId": "76561198000000001",
                            "secondActorSteamId": "76561198000000002",
                            "occurredAt": "2026-12-25T23:00:01Z",
                        }
                    ),
                )
                hub_state.next_veto_events_status = 503
                self.assertEqual(runner.poll_veto_events(rt, now_mono=10.0), 0)
                self.assertTrue(evt_started.exists())
                self.assertIn(evt_started.name, rt.veto_event_retries)

                # Still in backoff at 10.5s
                self.assertEqual(runner.poll_veto_events(rt, now_mono=10.5), 0)
                self.assertEqual(len(hub_state.veto_events), 1)

                # Retry at 11.5s succeeds with 200 and deletes file
                hub_state.next_veto_events_status = 200
                self.assertEqual(runner.poll_veto_events(rt, now_mono=11.5), 1)
                self.assertFalse(evt_started.exists())
                self.assertNotIn(evt_started.name, rt.veto_event_retries)

                # 4. poll_veto_events: 409 Conflict archives file out of veto_events/ without retrying.
                evt_conflict = rt.veto_events_dir / "1798000002_42_started.json"
                atomic_write_text(
                    evt_conflict,
                    json.dumps(
                        {
                            "eventType": "veto_started",
                            "cupMatchId": 42,
                            "coinTossWinnerSteamId": "76561198000000002",
                            "firstActorSteamId": "76561198000000002",
                            "secondActorSteamId": "76561198000000001",
                        }
                    ),
                )
                hub_state.next_veto_events_status = 409
                self.assertEqual(runner.poll_veto_events(rt, now_mono=13.0), 0)
                self.assertFalse(evt_conflict.exists())
                self.assertTrue((rt.veto_events_dir / "archived" / evt_conflict.name).exists())
                self.assertNotIn(evt_conflict.name, rt.veto_event_retries)

                # 5. *_dm_*.json matchlog is ingested cleanly identically to *_duel_*.json.
                dm_match_file = rt.matchlogs_dir / "1798000100_dm_wfdm2_a1b2c3d4e5f6.json"
                atomic_write_text(
                    dm_match_file,
                    json.dumps(
                        {
                            "schemaVersion": 1,
                            "matchUuid": "1798000100_dm_wfdm2_a1b2c3d4e5f6",
                            "serverSlug": "eu-duel-1",
                            "gametype": "dm",
                            "gametypeVariant": "dm_ranked",
                            "map": "wfdm2",
                            "teams": [{"teamIndex": 0, "score": 25, "players": []}],
                        }
                    ),
                )
                hub_state.next_ingest_status = 200
                hub_state.next_ingest_response = {
                    "status": "ingested",
                    "matchUuid": "1798000100_dm_wfdm2_a1b2c3d4e5f6",
                    "regionLabel": "EU",
                    "map": "wfdm2",
                    "isRanked": False,
                    "unrankedReason": "unsupported_gametype",
                    "players": [],
                }
                self.assertTrue(runner.poll_instance_matchlogs(rt, now_mono=15.0, now_unix=1798000105))
                self.assertIn(dm_match_file.name, rt.sent_set)
                self.assertEqual(hub_state.ingest_requests[-1]["gametype"], "dm")
                self.assertEqual(hub_state.ingest_requests[-1]["gametypeVariant"], "dm_ranked")
        finally:
            server.shutdown()
            server.server_close()


class SidecarServerMapsTests(unittest.TestCase):
    def test_discover_installed_maps_scans_pk3_and_loose_bsp_across_dirs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            inst_basewf = root / "instance_basewf"
            shared_basewf = root / "server_basewf"
            (inst_basewf / "maps").mkdir(parents=True)
            shared_basewf.mkdir(parents=True)

            # Loose BSPs in instance basewf
            (inst_basewf / "maps" / "big_ffa_1.bsp").write_bytes(b"IBSP")
            (inst_basewf / "maps" / "UI_Background.bsp").write_bytes(b"IBSP")
            (inst_basewf / "maps" / "bad name!.bsp").write_bytes(b"IBSP")

            # Valid stock/custom pk3 in shared server basewf
            with zipfile.ZipFile(shared_basewf / "data0_21.pk3", "w") as zf:
                zf.writestr("maps/wfdm2.bsp", b"IBSP")
                zf.writestr("maps/WFDM17.bsp", b"IBSP")
                zf.writestr("maps/wftutorial1.bsp", b"IBSP")
                zf.writestr("maps/nested/submap.bsp", b"IBSP")
                zf.writestr("textures/wall.tga", b"TGA")

            # Corrupt pk3 should be skipped gracefully
            (shared_basewf / "corrupt.pk3").write_bytes(b"not a zip")

            maps = discover_installed_maps([inst_basewf, shared_basewf])
            self.assertEqual(maps, ["big_ffa_1", "wfdm17", "wfdm2"])

    def test_sync_server_maps_posts_deduped_and_skips_unchanged_and_backs_off(self) -> None:
        received: list[dict[str, object]] = []
        next_status = [200]

        class MapsHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                return

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length > 0 else b"{}"
                if self.path == "/api/internal/server-maps":
                    received.append(json.loads(raw.decode("utf-8")))
                    code = next_status[0]
                    body = json.dumps({"ok": code == 200}).encode("utf-8")
                    self.send_response(code)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.end_headers()

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MapsHandler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        try:
            with tempfile.TemporaryDirectory() as tmp:
                basewf = Path(tmp) / "basewf"
                (basewf / "maps").mkdir(parents=True)
                (basewf / "maps" / "wfdm17.bsp").write_bytes(b"IBSP")

                cfg = SidecarConfig(
                    hub_url=f"http://127.0.0.1:{port}",
                    poll_match_interval_ms=100,
                    sync_ratings_interval_sec=30.0,
                    request_timeout_sec=5.0,
                    instances=[
                        InstanceConfig(
                            slug="eu-duel-1",
                            basewf_path=basewf,
                            api_token="tok_server_maps",
                        )
                    ],
                )
                runner = SidecarRunner(cfg)
                rt = runner.runtimes[0]

                # 1. Initial sync posts discovered maps
                self.assertTrue(runner.sync_server_maps(rt, now_mono=10.0))
                self.assertEqual(len(received), 1)
                self.assertEqual(received[0], {"maps": ["wfdm17"]})

                # 2. Unchanged subsequent sync skips HTTP POST
                self.assertTrue(runner.sync_server_maps(rt, now_mono=400.0))
                self.assertEqual(len(received), 1)

                # 3. Adding a new map triggers POST; HTTP 500 triggers retry backoff
                (basewf / "maps" / "wfca1.bsp").write_bytes(b"IBSP")
                next_status[0] = 500
                self.assertFalse(runner.sync_server_maps(rt, now_mono=800.0))
                self.assertEqual(len(received), 2)
                self.assertEqual(rt.server_maps_sync_retry.attempts, 1)

                # 4. Succeeds on retry
                next_status[0] = 200
                self.assertTrue(runner.sync_server_maps(rt, now_mono=805.0))
                self.assertEqual(len(received), 3)
                self.assertEqual(received[2], {"maps": ["wfca1", "wfdm17"]})
                self.assertEqual(rt.server_maps_sync_retry.attempts, 0)
        finally:
            server.shutdown()
            server.server_close()


class SidecarClientSettingsTests(unittest.TestCase):
    def test_flush_client_settings_batch_partial_retry_isolation_and_backoff(self) -> None:
        received_batches: list[dict[str, object]] = []
        next_status = [200]
        reject_invalid = [False]

        class ClientSettingsHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                return

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length > 0 else b"{}"
                if self.path == "/api/internal/client-settings":
                    payload = json.loads(raw.decode("utf-8"))
                    received_batches.append(payload)
                    snaps = payload.get("snapshots", [])
                    if reject_invalid[0] and any(s.get("steamId") == "bad" for s in snaps):
                        body = json.dumps({"error": "Invalid SteamID64"}).encode("utf-8")
                        self.send_response(400)
                    else:
                        code = next_status[0]
                        if code == 200:
                            body = json.dumps({"status": "recorded", "count": len(snaps)}).encode("utf-8")
                        else:
                            body = json.dumps({"error": "server error"}).encode("utf-8")
                        self.send_response(code)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.end_headers()

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), ClientSettingsHandler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        try:
            with tempfile.TemporaryDirectory() as tmp:
                basewf = Path(tmp) / "basewf"
                (basewf / "matchlogs").mkdir(parents=True)

                cfg = SidecarConfig(
                    hub_url=f"http://127.0.0.1:{port}",
                    poll_match_interval_ms=100,
                    sync_ratings_interval_sec=30.0,
                    request_timeout_sec=5.0,
                    instances=[
                        InstanceConfig(
                            slug="eu-duel-1",
                            basewf_path=basewf,
                            api_token="tok_cs",
                        )
                    ],
                )
                runner = SidecarRunner(cfg)
                rt = runner.runtimes[0]
                self.assertTrue(rt.client_settings_dir.is_dir())

                # 1. Batch limit (25 per flush) and 500 backoff
                for i in range(27):
                    fpath = rt.client_settings_dir / f"17988300{i:02d}_0_aa{i:04x}.json"
                    atomic_write_text(
                        fpath,
                        json.dumps({
                            "steamId": f"765611980000000{i:02d}",
                            "playerNameRaw": f"Player{i}",
                            "playerNameClean": f"Player{i}",
                            "cvars": {"sensitivity": "2.4"},
                            "collectedAt": "2027-01-01T19:50:00Z",
                        }),
                    )

                next_status[0] = 500
                self.assertEqual(runner.flush_client_settings(rt, now_mono=10.0), 0)
                self.assertEqual(len(received_batches[-1]["snapshots"]), 25)
                self.assertEqual(rt.client_settings_retry.attempts, 1)
                # Still in backoff at 10.5s
                self.assertEqual(runner.flush_client_settings(rt, now_mono=10.5), 0)
                self.assertEqual(len(received_batches), 1)

                # Retry at 11.5s flushes 25, then remaining 2
                next_status[0] = 200
                self.assertEqual(runner.flush_client_settings(rt, now_mono=11.5), 25)
                self.assertEqual(runner.flush_client_settings(rt, now_mono=12.0), 2)
                self.assertEqual(list(rt.client_settings_dir.glob("*.json")), [])

                # 2. Partial-write retry tolerance before quarantining corrupt JSON
                partial_file = rt.client_settings_dir / "1798830100_0_partial.json"
                partial_file.write_text('{"steamId": "76561198', encoding="utf-8")
                for step in range(4):
                    self.assertEqual(runner.flush_client_settings(rt, now_mono=20.0 + step), 0)
                    self.assertTrue(partial_file.exists())
                # 5th attempt quarantines permanently invalid JSON
                self.assertEqual(runner.flush_client_settings(rt, now_mono=25.0), 0)
                self.assertFalse(partial_file.exists())
                self.assertTrue((rt.client_settings_dir / "rejected" / partial_file.name).exists())

                # 3. Mixed batch HTTP 400 isolates bad item to rejected/ and keeps valid sibling
                good_file = rt.client_settings_dir / "1798830200_0_good.json"
                bad_file = rt.client_settings_dir / "1798830201_1_bad.json"
                atomic_write_text(
                    good_file,
                    json.dumps({
                        "steamId": "76561198000000001",
                        "playerNameRaw": "Good",
                        "playerNameClean": "Good",
                        "cvars": {"fov": "110"},
                        "collectedAt": "2027-01-01T19:51:00Z",
                    }),
                )
                atomic_write_text(
                    bad_file,
                    json.dumps({
                        "steamId": "bad",
                        "playerNameRaw": "Bad",
                        "playerNameClean": "Bad",
                        "cvars": {},
                        "collectedAt": "2027-01-01T19:51:00Z",
                    }),
                )
                reject_invalid[0] = True
                # Suppress periodic GET syncs during tick() test
                rt.last_sync_ts = 30.0
                rt.last_mod_sync_ts = 30.0
                rt.last_clip_perms_sync_ts = 30.0
                rt.last_mappools_sync_ts = 30.0
                rt.last_cup_assignment_sync_ts = 30.0
                rt.last_server_maps_sync_ts = 30.0
                runner.tick(now_mono=30.0, now_unix=3000)

                self.assertFalse(good_file.exists())
                self.assertFalse(bad_file.exists())
                self.assertTrue((rt.client_settings_dir / "rejected" / bad_file.name).exists())
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
