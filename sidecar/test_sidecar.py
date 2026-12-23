import http.server
import json
import tempfile
import threading
import unittest
from pathlib import Path

from sidecar.warfork_ranked_sidecar import (
    InstanceConfig,
    SidecarConfig,
    SidecarRunner,
    atomic_write_text,
    format_clip_perms_dat,
    format_match_result_dat,
    format_moderation_dat,
    format_ratings_dat,
    sanitize_quoted_name,
    sanitize_token,
)


class SidecarFormattingTests(unittest.TestCase):
    def test_sanitize_helpers(self) -> None:
        self.assertEqual(sanitize_token("  EU-West \n"), "EU-West")
        self.assertEqual(sanitize_token("   ", "-"), "-")
        self.assertEqual(sanitize_quoted_name('^1"Evil"\nName\t'), "^1'Evil'Name")
        self.assertEqual(sanitize_quoted_name("   "), "Player")
        self.assertEqual(len(sanitize_quoted_name("A" * 100)), 64)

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


class MockHubState:
    def __init__(self) -> None:
        self.ratings_requests: list[str | None] = []
        self.moderation_requests: list[str | None] = []
        self.clip_perms_requests: list[str | None] = []
        self.moderation_events: list[dict] = []
        self.ingest_requests: list[dict] = []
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


def make_handler(state: MockHubState):
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args) -> None:
            return

        def do_GET(self) -> None:
            if self.path not in (
                "/api/internal/ratings",
                "/api/internal/moderation",
                "/api/internal/clips/permissions",
            ):
                self.send_response(404)
                self.end_headers()
                return
            if self.headers.get("Authorization") != "Bearer wfr_test_token":
                self.send_response(401)
                self.end_headers()
                return
            inm = self.headers.get("If-None-Match")
            if self.path == "/api/internal/moderation":
                state.moderation_requests.append(inm)
                etag = f'"{state.mod_snapshot["version"]}"'
                if inm == etag:
                    self.send_response(304)
                    self.send_header("ETag", etag)
                    self.end_headers()
                    return
                body = json.dumps(state.mod_snapshot).encode("utf-8")
            elif self.path == "/api/internal/clips/permissions":
                state.clip_perms_requests.append(inm)
                etag = f'"{state.clip_perms_snapshot["version"]}"'
                if inm == etag:
                    self.send_response(304)
                    self.send_header("ETag", etag)
                    self.end_headers()
                    return
                body = json.dumps(state.clip_perms_snapshot).encode("utf-8")
            else:
                state.ratings_requests.append(inm)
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
            if self.path not in ("/api/internal/matches/ingest", "/api/internal/moderation/events"):
                self.send_response(404)
                self.end_headers()
                return
            if self.headers.get("Authorization") != "Bearer wfr_test_token":
                self.send_response(401)
                self.end_headers()
                return
            length = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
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
            else:
                state.ingest_requests.append(payload)
                body = json.dumps(state.next_ingest_response).encode("utf-8")
                self.send_response(state.next_ingest_status)
            self.send_header("Content-Type", "application/json")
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


if __name__ == "__main__":
    unittest.main()
