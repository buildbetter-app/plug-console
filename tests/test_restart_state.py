"""Restart the real console using state written by its normal poller."""

import json
import queue
import socket
import sys
import tempfile
import threading
from contextlib import ExitStack
from datetime import datetime, timezone
from pathlib import Path
import unittest
from unittest.mock import patch

from tests.test_marked_server import (
    ConsoleProcess, EMPTY_ID, FakePlug, INCARNATION, ISSUE_ID, LEGACY_ONLY, LEGACY_PROJECT,
    LEGACY_REV, LEGACY_SESSION, MAIN_ID, MARKED_REV, TOKEN, typed_uri, wire_error,
)


def start_console(stack, root, name, plug, **kwargs):
    temp = root / name
    temp.mkdir()
    console = ConsoleProcess(temp, plug, **kwargs)
    stack.callback(console.close)
    return console


def saved_snapshot(console):
    path = console.state / "last-snapshot.json"
    return console.wait_for("persisted publication", lambda: json.loads(path.read_text()))


class RestartStateTests(unittest.TestCase):
    def setUp(self):
        self.stack = self.enterContext(ExitStack())
        self.temp = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))

    def fake(self, **kwargs):
        plug = FakePlug(**kwargs)
        self.stack.callback(plug.close)
        return plug

    def console(self, plug, name, **kwargs):
        return start_console(self.stack, self.temp, name, plug, **kwargs)

    def offline(self, plug):
        address = plug.httpd.server_address
        plug.close()
        # Reserve the same endpoint without a listener, so hello is refused.
        reservation = self.stack.enter_context(socket.socket())
        reservation.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        reservation.bind(address)

    def interrupt_hello(self, plug, interruption):
        received = queue.Queue()
        release = threading.Event()
        self.stack.callback(release.set)

        def interrupted(handler):
            request = json.loads(handler.rfile.read(int(handler.headers["Content-Length"])))
            if interruption in ("body-timeout", "denied-body"):
                handler.send_response(403 if interruption == "denied-body" else 200)
                handler.send_header("Content-Type", "application/json")
                handler.send_header("Content-Length", "100")
                handler.end_headers()
            received.put((request["method"], request["params"]))
            if interruption != "disconnect":
                # Leave the accepted request open beyond the client's real
                # socket timeout. This fixture never writes a response body.
                release.wait(timeout=8)
            handler.close_connection = True

        self.enterContext(patch.object(plug.httpd.RequestHandlerClass, "do_POST", interrupted))
        return received

    def publication_views(self, console, snapshot):
        graph = console.get("/api/graph")[1]
        heartbeat = console.get("/api/status")[1]
        health = console.get("/api/health")[1]
        self.assertEqual(snapshot["version"], graph["pl:version"])
        self.assertEqual(snapshot["version"], heartbeat["version"])
        self.assertEqual(snapshot["version"], health["version"])
        self.assertEqual(snapshot["plug"]["lastOkAt"], health["lastOkAt"])
        self.assertFalse(health["ok"])
        return snapshot, graph, heartbeat["plug"]

    def failed_hello(self, console):
        def status():
            _, image = console.get("/api/snapshot")
            return image if (image["plug"].get("error") or "").startswith("unreachable:") else None

        snapshot = console.wait_for("initial hello transport failure", status)
        return self.publication_views(console, snapshot)

    def assert_held(self, publication, expected_status="down"):
        snapshot, graph, status = publication
        self.assertEqual(snapshot["items"], [])
        self.assertNotIn(LEGACY_ONLY, json.dumps(graph))
        for freshness in (snapshot["plug"], graph["pl:freshness"], status):
            self.assertEqual(freshness["status"], expected_status)
            self.assertFalse(freshness.get("restored"))

    def assert_restored(self, publication, cached):
        snapshot, graph, status = publication
        self.assertEqual([row["id"] for row in snapshot["items"]],
                         [row["id"] for row in cached["items"]])
        self.assertTrue(any(node["@id"] == "plug://legacy/" + LEGACY_ONLY for node in graph["@graph"]))
        self.assertNotIn(LEGACY_SESSION, json.dumps(graph))
        self.assertEqual(graph["pl:revision"], cached["plug"]["revision"])
        self.assertEqual(graph["pl:incarnation"], cached["plug"]["incarnation"])
        for freshness in (snapshot["plug"], graph["pl:freshness"], status):
            self.assertEqual(freshness["status"], "stale")
            self.assertIs(freshness["restored"], True)
            self.assertEqual(freshness["lastOkAt"], cached["plug"]["lastOkAt"])
            self.assertNotEqual(freshness["bootId"], cached["plug"]["bootId"])
        for field in ("bootId", "contractGeneration", "error", "errorSince", "lastCheckAt"):
            self.assertEqual(snapshot["plug"][field], graph["pl:freshness"][field])
            self.assertEqual(snapshot["plug"][field], status[field])

    def seed_legacy(self, plug):
        legacy = self.console(plug, "before", mode="legacy")
        legacy.publication(LEGACY_REV)
        cached = saved_snapshot(legacy)
        legacy.close()
        return legacy.state, cached

    def test_wire_5_explicit_legacy_offline_restart_serves_saved_stale_board(self):
        plug = self.fake()
        state, cached = self.seed_legacy(plug)
        before_files = {path.name: path.read_bytes() for path in state.glob("*.json")}
        self.offline(plug)

        restart = self.console(plug, "offline", state=state, mode="legacy")
        self.assert_restored(self.failed_hello(restart), cached)
        self.assertEqual(restart.get("/api/issue", id=LEGACY_ONLY, project=LEGACY_PROJECT)[0], 503)
        self.assertEqual({path.name: path.read_bytes() for path in state.glob("*.json")}, before_files)

    def test_hung_hello_serves_saved_stale_board_before_timeout(self):
        plug = self.fake()
        state, cached = self.seed_legacy(plug)
        before_files = {path.name: path.read_bytes() for path in state.glob("*.json")}
        received = self.interrupt_hello(plug, "timeout")
        restart = self.console(plug, "hung-hello", state=state, mode="legacy", rpc_timeout=2)

        self.assertEqual(received.get(timeout=3), ("server.hello", {}))
        pending = restart.wait_for("snapshot while hello is waiting", lambda: restart.get("/api/snapshot")[1])
        self.assertIn("reconnecting", pending["plug"]["error"] or "")
        self.assertIsNone(pending["plug"]["lastCheckAt"])
        self.assert_restored(self.publication_views(restart, pending), cached)
        self.assertEqual(restart.get("/api/issue", id=LEGACY_ONLY, project=LEGACY_PROJECT, lease=1)[0], 503)

        self.assert_restored(self.failed_hello(restart), cached)
        self.assertEqual(restart.get("/api/issue", id=LEGACY_ONLY, project=LEGACY_PROJECT)[0], 503)
        self.assertTrue(received.empty(), "a scoped request reached Plug without a confirmed hello")
        self.assertEqual({path.name: path.read_bytes() for path in state.glob("*.json")}, before_files)

    def test_pre_contract_snapshot_is_immediately_restored_without_a_sidecar(self):
        plug = self.fake()
        state, cached = self.seed_legacy(plug)
        for field in ("scopeMode", "contractGeneration"):
            cached["plug"].pop(field)
        (state / "last-snapshot.json").write_text(json.dumps(cached))
        (state / "scope-contract.json").unlink(missing_ok=True)
        received = self.interrupt_hello(plug, "timeout")
        restart = self.console(plug, "pre-contract", state=state, mode="legacy")

        self.assertEqual(received.get(timeout=3), ("server.hello", {}))
        pending = restart.wait_for("startup HTTP snapshot", lambda: restart.get("/api/snapshot")[1])
        self.assert_restored(self.publication_views(restart, pending), cached)

    def test_disconnected_hello_serves_saved_stale_board(self):
        plug = self.fake()
        state, cached = self.seed_legacy(plug)
        received = self.interrupt_hello(plug, "disconnect")
        restart = self.console(plug, "disconnected-hello", state=state, mode="legacy")

        self.assertEqual(received.get(timeout=3), ("server.hello", {}))
        self.assert_restored(self.failed_hello(restart), cached)

    def test_hello_that_sent_headers_before_a_body_timeout_keeps_board_held(self):
        plug = self.fake()
        state, _ = self.seed_legacy(plug)
        received = self.interrupt_hello(plug, "body-timeout")
        restart = self.console(plug, "hung-body", state=state, mode="legacy", rpc_timeout=1)

        self.assertEqual(received.get(timeout=3), ("server.hello", {}))
        self.assert_held(self.failed_hello(restart))

    def test_hung_hello_respects_restore_fences(self):
        plug = self.fake()
        state, _ = self.seed_legacy(plug)
        for mode in ("auto", "typed"):
            with self.subTest(mode=mode):
                received = self.interrupt_hello(plug, "timeout")
                restart = self.console(plug, f"{mode}-hung-hello", state=state, mode=mode, rpc_timeout=1)
                self.assertEqual(received.get(timeout=3), ("server.hello", {}))
                pending = restart.wait_for("startup HTTP snapshot", lambda: restart.get("/api/snapshot")[1])
                self.assert_held(self.publication_views(restart, pending), expected_status="starting")
                self.assert_held(self.failed_hello(restart))
                restart.close()

        different_endpoint = self.fake()
        received = self.interrupt_hello(different_endpoint, "timeout")
        restart = self.console(different_endpoint, "different-endpoint", state=state,
                               mode="legacy", rpc_timeout=1)
        self.assertEqual(received.get(timeout=3), ("server.hello", {}))
        pending = restart.wait_for("startup HTTP snapshot", lambda: restart.get("/api/snapshot")[1])
        self.assert_held(self.publication_views(restart, pending), expected_status="starting")
        self.assert_held(self.failed_hello(restart))
        restart.close()

        plug.token = TOKEN
        received = self.interrupt_hello(plug, "timeout")
        restart = self.console(plug, "with-token", state=state, mode="legacy", rpc_timeout=1)
        self.assertEqual(received.get(timeout=3), ("server.hello", {}))
        pending = restart.wait_for("startup HTTP snapshot", lambda: restart.get("/api/snapshot")[1])
        self.assert_held(self.publication_views(restart, pending))
        self.assert_held(self.failed_hello(restart))

    def test_legacy_restart_holds_a_snapshot_from_another_rpc_path_at_the_same_address(self):
        plug = self.fake()
        state, _ = self.seed_legacy(plug)
        host, port = plug.httpd.server_address
        received = self.interrupt_hello(plug, "disconnect")
        restart = self.console(plug, "different-path", state=state, mode="legacy",
                               plug_url=f"http://{host}:{port}/rpc/v2")

        self.assertEqual(received.get(timeout=3), ("server.hello", {}))
        self.assert_held(self.failed_hello(restart))

    def test_legacy_restart_checks_the_saved_contract_generation(self):
        plug = self.fake()
        state, cached = self.seed_legacy(plug)
        marker = state / "scope-contract.json"
        for index, (generation, status) in enumerate(((cached["plug"]["contractGeneration"] + 1, "starting"),
                                                       (str(cached["plug"]["contractGeneration"]), "down"))):
            with self.subTest(generation=generation):
                marker.write_text(json.dumps({"mode": "legacy", "generation": generation}))
                received = self.interrupt_hello(plug, "timeout")
                restart = self.console(plug, f"generation-{index}", state=state, mode="legacy")
                self.assertEqual(received.get(timeout=3), ("server.hello", {}))
                pending = restart.wait_for("startup HTTP snapshot", lambda: restart.get("/api/snapshot")[1])
                self.assert_held(self.publication_views(restart, pending), expected_status=status)
                restart.close()

    def test_auto_and_typed_restart_remain_down_while_legacy_image_is_held(self):
        plug = self.fake()
        legacy = self.console(plug, "before")
        legacy.publication(LEGACY_REV)
        saved_snapshot(legacy)
        legacy.close()
        self.offline(plug)

        for mode in ("auto", "typed"):
            with self.subTest(mode=mode):
                restart = self.console(plug, mode, state=legacy.state, mode=mode)
                snapshot, graph, status = self.failed_hello(restart)
                self.assertEqual(snapshot["items"], [])
                self.assertNotIn(LEGACY_ONLY, json.dumps(graph))
                for freshness in (snapshot["plug"], graph["pl:freshness"], status):
                    self.assertEqual(freshness["status"], "down")
                    self.assertFalse(freshness.get("restored"))

    def assert_retired(self, console, cached, error_code):
        def retired():
            image = console.get("/api/snapshot")[1]
            plug = image["plug"]
            return image if plug["lastCheckAt"] and (plug.get("error") or "").startswith(error_code + ":") else None

        image = console.wait_for("withdrawn startup publication", retired, timeout=2)
        self.assert_held(self.publication_views(console, image))
        generation = image["plug"]["contractGeneration"]
        self.assertGreater(generation, cached["plug"]["contractGeneration"])
        self.assertEqual(console.get("/api/issue", id=LEGACY_ONLY, project=LEGACY_PROJECT)[0], 503)
        marker = console.state / "scope-contract.json"
        snapshot = console.state / "last-snapshot.json"
        console.wait_for("durable retirement before the next hello", lambda: (
            marker.exists() and not snapshot.exists() and not list(console.state.glob("projection-*.json"))
        ), timeout=2)
        self.assertEqual(json.loads(marker.read_text()), {"mode": "resetting", "generation": generation})

    def test_legacy_fallback_is_visible_during_hello_and_retired_on_marked_mismatch(self):
        plug = self.fake()
        legacy = self.console(plug, "before", mode="legacy")
        legacy.publication(LEGACY_REV)
        cached = saved_snapshot(legacy)
        legacy.close()

        plug.cutover()
        entered, resume = plug.pause_marked_hello()
        start = len(plug.recorded_calls())
        restart = self.console(plug, "forced-legacy", state=legacy.state, mode="legacy",
                               inventory=[plug.scope(MAIN_ID)])
        try:
            self.assertTrue(entered.wait(timeout=3))
            snapshot = restart.wait_for("startup HTTP snapshot", lambda: restart.get("/api/snapshot")[1])
            self.assert_restored(self.publication_views(restart, snapshot), cached)
        finally:
            resume.set()

        self.assert_retired(restart, cached, "scope_mode_unknown")
        self.assertEqual({call.method for call in plug.recorded_calls()[start:]}, {"server.hello"})

    def test_legacy_fallback_is_retired_on_denial_headers_even_if_body_hangs(self):
        plug = self.fake()
        state, cached = self.seed_legacy(plug)
        received = self.interrupt_hello(plug, "denied-body")
        restart = self.console(plug, "denied-headers", state=state, mode="legacy")

        self.assertEqual(received.get(timeout=3), ("server.hello", {}))
        self.assert_retired(restart, cached, "http_403")

    def test_legacy_fallback_is_retired_on_jsonrpc_denial_after_display(self):
        plug = self.fake()
        state, cached = self.seed_legacy(plug)
        entered, resume = plug.pause_marked_hello()
        plug.cutover()
        start = len(plug.recorded_calls())
        with patch.object(plug, "dispatch", return_value=wire_error(-32001, "unauthenticated")):
            restart = self.console(plug, "denied-rpc", state=state, mode="legacy")
            try:
                self.assertTrue(entered.wait(timeout=3))
                pending = restart.wait_for("startup HTTP snapshot", lambda: restart.get("/api/snapshot")[1])
                self.assert_restored(self.publication_views(restart, pending), cached)
            finally:
                resume.set()
            self.assert_retired(restart, cached, "unauthenticated")
        self.assertEqual([call.method for call in plug.recorded_calls()[start:]], ["server.hello"])

    def test_protected_legacy_image_is_never_restored_offline(self):
        plug = self.fake(token=TOKEN)
        legacy = self.console(plug, "protected", mode="legacy")
        legacy.publication(LEGACY_REV)
        self.assertEqual(saved_snapshot(legacy)["plug"]["authMode"], "token")
        legacy.close()
        self.offline(plug)

        plug.token = None
        restart = self.console(plug, "without-token", state=legacy.state, mode="legacy")
        snapshot, graph, status = self.failed_hello(restart)
        self.assertEqual(snapshot["items"], [])
        self.assertNotIn(LEGACY_ONLY, json.dumps(graph))
        self.assertEqual(status["status"], "down")


class RestartBrowserPlug(FakePlug):
    def __init__(self):
        super().__init__(marked=True, default=MAIN_ID)
        self.created = datetime.now(timezone.utc).isoformat()

    def scoped_records(self, scope_id, revision):
        # Both scopes have distinct members and feed occurrences.
        return [
            {**row, "createdAt": self.created} for row in super().records(revision)
            if (row["id"] == ISSUE_ID and scope_id == MAIN_ID)
            or (row["id"] != ISSUE_ID and scope_id == EMPTY_ID)
        ]

    def ontology(self, main):
        doc = super().ontology(main)
        # Publish the relation used by the stock Group by Project view.
        doc["scope_relations"]["scope"] = doc["scope_relations"].pop("roster")
        return doc


def marked_browser_publications():
    """Capture matching real HTTP pairs across two cold typed handshakes."""
    with ExitStack() as stack:
        root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        plug = RestartBrowserPlug()
        stack.callback(plug.close)
        inventory = [plug.scope(MAIN_ID), plug.scope(EMPTY_ID)]
        before = start_console(stack, root, "before", plug, inventory=inventory)
        initial = before.publication(MARKED_REV)
        cached = saved_snapshot(before)
        before.close()

        entered, resume = plug.pause_marked_hello()
        try:
            restart = start_console(stack, root, "restart", plug, state=before.state, inventory=inventory)
            assert entered.wait(timeout=3), "restart did not start reauthorization"
            start_snapshot = restart.wait_for("startup HTTP snapshot", lambda: restart.get("/api/snapshot")[1])
            starting = (start_snapshot, restart.get("/api/graph")[1])
        finally:
            resume.set()
        assert start_snapshot["items"] == [] and not start_snapshot["plug"].get("restored")
        after = restart.publication(MARKED_REV)
        freshness = after[0]["plug"]
        assert freshness["incarnation"] == cached["plug"]["incarnation"] == INCARNATION
        assert freshness["bootId"] != cached["plug"]["bootId"]
        assert freshness["contractGeneration"] > cached["plug"]["contractGeneration"]
        assert any(node["@id"] == typed_uri(MAIN_ID) for node in after[1]["@graph"])
        saved_snapshot(restart)
        restart.close()

        # A third cold handshake reauthorizes only the other scope.
        with plug.lock:
            plug.default = plug.scope(EMPTY_ID)
            main_name = plug.scope_names.pop(MAIN_ID)
        narrower = start_console(stack, root, "narrower", plug, state=before.state,
                                 inventory=[plug.scope(EMPTY_ID)])
        withdrawn = narrower.publication(MARKED_REV)
        assert not any(node["@id"] == typed_uri(MAIN_ID) for node in withdrawn[1]["@graph"])
        narrower.close()

        with plug.lock:
            plug.scope_names[MAIN_ID] = main_name
            plug.default = plug.scope(MAIN_ID)
        restored = start_console(stack, root, "readmitted", plug, state=before.state, inventory=inventory)
        return {
            "before": initial, "starting": starting, "after": after, "withdrawn": withdrawn,
            "readmitted": restored.publication(MARKED_REV), "main": typed_uri(MAIN_ID),
            "other": typed_uri(EMPTY_ID),
        }


if __name__ == "__main__":
    if sys.argv[1:] == ["marked-browser-publications"]:
        json.dump(marked_browser_publications(), sys.stdout)
    else:
        unittest.main()
