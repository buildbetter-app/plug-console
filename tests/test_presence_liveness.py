"""Check the typed presence publication against synthetic JSON-RPC replies."""

import gzip
import importlib.util
import io
import json
import os
import tempfile
import unittest
from contextlib import closing
from datetime import datetime, timezone
from http.client import HTTPConnection
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from tests.test_cohort_liveness import loopback
from tests.test_marked_server import (
    EMPTY_ID, FakePlug, ISSUE_ID, MAIN_ID, MARKED_REV, TYPED_SESSION, WRONG_SESSION,
    request, typed_uri, wire_error,
)


MAIN = "project/" + MAIN_ID
EMPTY = "project/" + EMPTY_ID


class StopPolling(BaseException):
    pass


class TypedPresenceLivenessTests(unittest.TestCase):
    def setUp(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory(dir=Path.cwd())))
        self.plug = FakePlug(marked=True, listen=False)
        self.elapsed = 0
        self.calls = []
        self.burst = False
        self.inventory_errors = 0
        self.presence_error = False
        self.presence_busy = False
        self.hello_hash = "fixture-marked"
        self.inventory = directory / "scopes.json"
        self.inventory.write_text(json.dumps([self.plug.scope(ident) for ident in self.plug.scope_names]))
        self.enterContext(patch.dict(os.environ, {
            **{key: value for key, value in os.environ.items() if not key.startswith("PLUG_CONSOLE_")},
            "PLUG_CONSOLE_STATE": str(directory / "state"),
            "PLUG_CONSOLE_SCOPES": str(self.inventory),
            "PLUG_CONSOLE_PLUG_URL": "http://127.0.0.1:1/rpc/v1",
            "PLUG_CONSOLE_DISCOVER_PASEO": "0",
            "PLUG_CONSOLE_POLL": "10",
            "PLUG_CONSOLE_PRESENCE": "10",
        }, clear=True))
        spec = importlib.util.spec_from_file_location("presence_liveness_server", "server.py")
        self.server = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.server)
        self.store = self.server.store
        self.enterContext(patch.multiple(
            self.server,
            time=SimpleNamespace(time=lambda: 1_800_000_000 + self.elapsed,
                                 monotonic=lambda: self.elapsed, sleep=self.sleep),
            now_iso=lambda: self.server.iso(datetime.fromtimestamp(self.server.time.time(), timezone.utc)),
        ))
        self.enterContext(patch.object(self.server._opener, "open", side_effect=self.exchange))

    def exchange(self, request, *, timeout):
        envelope = json.loads(request.data)
        method, params = envelope["method"], envelope["params"]
        scope = params.get("_meta", {}).get("scope")
        self.assertEqual(envelope["jsonrpc"], "2.0")
        self.assertEqual(request.full_url, self.server.PLUG_URL)
        self.assertEqual(request.get_header("Plug-rpc"), "1")
        revision = self.plug.revision
        self.sleep(2.25 if self.burst and 10 <= self.elapsed < 70 and method == "bead.blocked" else 0)
        if method == "bead.blocked" and self.plug.revision != revision:
            reply = wire_error(-32018, "cursor_invalid")
        elif (self.burst and method == "ontology.get" and scope
              and getattr(self.server._read_context, "inventory_probe", False) and not self.inventory_errors):
            self.assertGreater(revision, MARKED_REV)
            self.inventory_errors += 1
            reply = wire_error(-32603, "internal_error")
        elif method == "presence.list" and self.presence_error:
            reply = wire_error(-32603, "internal_error")
        elif method == "presence.list" and scope == self.plug.scope(MAIN_ID) and self.presence_busy:
            self.presence_busy = False
            reply = wire_error(-32016, "busy", retryable=True, hint="session changed during presence read")
        else:
            reply = self.plug.dispatch(method, params)
        if method == "server.hello":
            reply["result"]["methodsHash"] = self.hello_hash
        self.calls.append((method, scope, reply.get("error", {}).get("code")))
        return io.BytesIO(json.dumps({"jsonrpc": "2.0", "id": envelope["id"], **reply}).encode())

    def sleep(self, seconds):
        self.elapsed += seconds
        if self.burst and self.elapsed >= 10:
            self.plug.revision = MARKED_REV + 1 + int((min(self.elapsed, 68) - 10) // 2)

    def poll(self, after_sleep):
        def sleep(seconds):
            self.sleep(seconds)
            after_sleep()

        with patch.object(self.server.time, "sleep", side_effect=sleep), self.assertRaises(StopPolling):
            self.server.poll_loop()

    def boot(self):
        def stop():
            raise StopPolling()

        self.poll(stop)
        self.assertEqual(self.store.global_rev, MARKED_REV)
        pair = self.publication()
        self.assert_session(*pair)
        return pair

    def publication(self):
        return json.loads(self.store.snapshot), json.loads(self.store.domain_graph)

    def rows(self, snapshot, graph, key=MAIN):
        snap_row = next(row for row in snapshot["projects"] if row["name"] == key)
        graph_row = next(node for node in graph["@graph"] if node["@id"] == typed_uri(key.split("/", 1)[1]))
        return snap_row, graph_row

    def assert_session(self, snapshot, graph):
        row, node = self.rows(snapshot, graph)
        self.assertEqual((row["presenceOk"], node["pl:presenceOk"]), (True, True))
        self.assertEqual(row["presenceAt"], node["pl:presenceAt"])
        self.assertEqual([item["sessionId"] for item in row["presence"]], [TYPED_SESSION])
        self.assertEqual(node["pl:presence"], [{"title": TYPED_SESSION, "sessionId": TYPED_SESSION,
                                               "workingOn": [typed_uri(ISSUE_ID)]}])
        return row["presenceAt"]

    def assert_unknown(self, snapshot, graph):
        row, node = self.rows(snapshot, graph)
        self.assertIs(row["presenceOk"], False)
        self.assertIs(node["pl:presenceOk"], False)
        self.assertEqual(row["presence"], [])
        self.assertEqual(node["pl:presence"], [])

    def test_stock_inventory_error_during_write_burst_preserves_fresh_samples(self):
        self.server.PRESENCE_SECONDS = self.server.TYPED_EMPTY_PRESENCE_SECONDS = 12
        publications = []
        swap = self.store._swap_publication

        def observe(snapshot, graph):
            if snapshot["projects"]:
                publications.append((snapshot, graph))
            return swap(snapshot, graph)

        def drive_burst():
            if not self.burst:
                self.burst = True
                self.store.inventory_at -= self.server.DISCOVERY_SECONDS
                self.sleep(0)  # First write at t=10, before the next inventory pass.
            if self.elapsed >= 90:
                raise StopPolling()

        with patch.object(self.store, "_swap_publication", side_effect=observe):
            self.poll(drive_burst)

        first, first_graph = publications[0]
        self.assertEqual(first["plug"]["status"], "live")
        original_at = self.assert_session(first, first_graph)
        self.assertEqual(self.inventory_errors, 1)
        self.assertEqual(self.calls.count(("ontology.get", self.plug.scope(MAIN_ID), -32603)), 1)
        self.assertGreater(sum(code == -32018 for _, _, code in self.calls), 1)
        last, last_graph = publications[-1]
        self.assertEqual(last["plug"]["status"], "live")
        self.assertEqual(last_graph["pl:revision"], MARKED_REV + 30)
        stale_samples = set()
        for snapshot, graph in publications:
            with self.subTest(version=snapshot["version"], status=snapshot["plug"]["status"]):
                self.assertEqual(snapshot["plug"]["contractGeneration"], first["plug"]["contractGeneration"])
                self.assertEqual(graph["pl:freshness"]["status"], snapshot["plug"]["status"])
                row, _ = self.rows(snapshot, graph)
                self.assertLessEqual(
                    (self.server.parse_time(snapshot["generatedAt"])
                     - self.server.parse_time(row["presenceAt"])).total_seconds(), 24,
                )
                if "internal_error" in (snapshot["plug"]["error"] or ""):
                    self.assertEqual(snapshot["plug"]["status"], "stale")
                    self.assertEqual(snapshot["items"], first["items"])
                    self.assertEqual(graph["pl:revision"], MARKED_REV)
                    stale_samples.add(row["presenceAt"])
                self.assert_session(snapshot, graph)
                quiet, quiet_node = self.rows(snapshot, graph, EMPTY)
                self.assertEqual((quiet["presenceOk"], quiet["presence"]), (True, []))
                self.assertEqual((quiet_node["pl:presenceOk"], quiet_node["pl:presence"]), (True, []))

        self.assertIn(original_at, stale_samples)
        self.assertGreaterEqual(len(stale_samples), 3)

    def test_generic_presence_failure_retains_samples_until_expiry(self):
        publications = []

        def drive_expiry():
            publications.append(self.publication())
            self.presence_error = self.elapsed < 40
            if self.elapsed >= 50:
                raise StopPolling()

        self.poll(drive_expiry)
        initial, first_failure, ttl_boundary, expired, renewed = publications
        before = self.assert_session(*initial)
        self.assertEqual(self.assert_session(*first_failure), before)
        self.assertEqual(self.assert_session(*ttl_boundary), before)
        self.assert_unknown(*expired)
        self.assertLess(before, self.assert_session(*renewed))
        self.assertEqual(sum(method == "presence.list" and code == -32603 for method, _, code in self.calls), 6)
        self.assertTrue(all(snapshot["plug"]["status"] == "live" for snapshot, _ in publications))

    def test_stock_busy_presence_keeps_an_idle_board_live_and_on_cadence(self):
        observed = []

        def drive_busy():
            observed.append((self.elapsed, self.store.plug_status(), self.publication()))
            if len(observed) == 1:
                self.presence_busy = True
            if len(observed) == 3:
                raise StopPolling()

        self.poll(drive_busy)
        self.assertEqual(self.calls.count(("presence.list", self.plug.scope(MAIN_ID), -32016)), 1)
        initial_at = self.assert_session(*observed[0][2])
        for _, status, (snapshot, graph) in observed:
            self.assertEqual((status["status"], snapshot["plug"]["status"], graph["pl:freshness"]["status"]),
                             ("live", "live", "live"))
            self.assertEqual(status["revision"], MARKED_REV)
        self.assertEqual([elapsed for elapsed, _, _ in observed], [10, 20, 30])
        self.assertEqual(self.assert_session(*observed[1][2]), initial_at)
        self.assertLess(initial_at, self.assert_session(*observed[2][2]))

    def test_public_snapshot_and_graph_expire_without_a_publication(self):
        snapshot, graph = self.boot()
        observed_at = self.assert_session(snapshot, graph)
        paths = ("/api/snapshot", "/api/graph")
        version = self.store.version
        calls = list(self.calls)
        with loopback(self.server.Server, self.server.Handler) as address:
            with closing(HTTPConnection(*address, timeout=3)) as conn:
                before = {}
                for path in paths:
                    conn.request("GET", path)
                    with conn.getresponse() as response:
                        self.assertEqual(response.status, 200)
                        before[path] = response.getheader("ETag")
                        response.read()
                for time_since_sample, expected in ((20, 304), (20.001, 200)):
                    self.elapsed = time_since_sample
                    current = []
                    for path in paths:
                        conn.request("GET", path, headers={"If-None-Match": before[path], "Accept-Encoding": "gzip"})
                        with conn.getresponse() as response:
                            self.assertEqual(response.status, expected, path)
                            body = response.read()
                            if expected == 200:
                                self.assertNotEqual(response.getheader("ETag"), before[path])
                                self.assertEqual(response.getheader("Content-Encoding"), "gzip")
                                current.append(json.loads(gzip.decompress(body)))
                self.assert_unknown(*current)
                row, node = self.rows(*current)
                self.assertEqual((row["presenceAt"], node["pl:presenceAt"]), (observed_at, observed_at))
                self.assertEqual(node["pl:fields"]["presence"], [])
                self.assertIs(node["pl:fields"]["presenceOk"], False)
                snapshot_after, graph_after = current
                self.assertEqual(snapshot_after["items"], snapshot["items"])
                self.assertEqual(snapshot_after["generatedAt"], snapshot["generatedAt"])
                self.assertEqual(snapshot_after["plug"], snapshot["plug"])
                self.assertEqual(graph_after["pl:freshness"], graph["pl:freshness"])
                self.assertEqual((snapshot_after["version"], graph_after["pl:version"]), (version, version))
        self.assertEqual(self.store.version, version)
        self.assertEqual(self.calls, calls)

    def test_graph_read_after_expiry_identifies_the_snapshot_it_matches(self):
        self.boot()
        with loopback(self.server.Server, self.server.Handler) as address, \
             closing(HTTPConnection(*address, timeout=3)) as conn, self.store.publication_lock, \
             patch.object(self.store, "_encode_publication", wraps=self.store._encode_publication) as encode:
            def get(path, headers=None):
                conn.request("GET", path, headers=headers or {})
                with conn.getresponse() as response:
                    body = response.read()
                    return response.status, response.headers, json.loads(body) if body else None

            self.elapsed = 20
            _, before_headers, before = get("/api/snapshot")
            _, _, before_graph = get("/api/graph")
            self.assert_session(before, before_graph)
            encode.assert_not_called()

            self.elapsed = 20.001
            _, graph_headers, graph = get("/api/graph")
            _, after_headers, after = get("/api/snapshot")
            self.assert_unknown(after, graph)
            self.assertEqual(encode.call_count, 2)
            self.assertEqual((after["version"], after["plug"]), (before["version"], before["plug"]))
            self.assertEqual(graph["pl:version"], before["version"])
            self.assertEqual(graph["pl:revision"], before["plug"]["revision"])
            self.assertEqual(before_headers["Plug-Snapshot-ETag"], before_headers["ETag"])
            self.assertEqual(after_headers["Plug-Snapshot-ETag"], after_headers["ETag"])
            self.assertEqual(graph_headers["Plug-Snapshot-ETag"], after_headers["ETag"])
            self.assertNotEqual(graph_headers["Plug-Snapshot-ETag"], before_headers["ETag"])
            for path, headers in (("/api/snapshot", after_headers), ("/api/graph", graph_headers)):
                status, stable, body = get(path, {"If-None-Match": headers["ETag"]})
                self.assertEqual((status, body), (304, None))
                self.assertEqual(stable["Plug-Snapshot-ETag"], after_headers["ETag"])
            self.assertEqual(encode.call_count, 2)

    def test_stream_announces_same_version_when_presence_expires(self):
        self.boot()
        version = self.store.version
        with loopback(self.server.Server, self.server.Handler) as address, \
             closing(HTTPConnection(*address, timeout=3)) as conn:
            conn.request("GET", "/api/stream")
            with conn.getresponse() as response:
                self.assertEqual(response.status, 200)
                self.assertEqual(response.readline(), b"retry: 3000\n")
                self.assertEqual(response.readline(), b"\n")
                self.assertEqual(response.readline(), b"event: snapshot\n")
                notice = response.readline()
                self.assertEqual(notice, f"data: {version}\n".encode())
                with self.store.lock:
                    self.elapsed = 20.001
                    self.store.cond.notify_all()
                while (line := response.readline()) and line != b"event: snapshot\n":
                    pass
                self.assertEqual(response.readline(), notice)
        self.assertEqual(self.store.version, version)
        self.assert_unknown(*self.publication())

    def test_inventory_echo_mismatch_withdraws_only_the_requested_sample(self):
        # The first fresh report anchors the anonymous inventory cache. Make
        # the active scope a subsequent candidate with a presence admission probe.
        self.inventory.write_text(json.dumps([self.plug.scope(EMPTY_ID), self.plug.scope(MAIN_ID)]))
        snapshot, _ = self.boot()
        first = len(self.calls)
        self.plug.mismatch = True
        self.server.refresh_inventory()
        calls = self.calls[first:]
        probe = ("presence.list", self.plug.scope(MAIN_ID), None)
        self.assertEqual(calls.count(probe), 1)
        self.assertIn(("ontology.get", self.plug.scope(MAIN_ID), None), calls[calls.index(probe) + 1:])
        with loopback(self.server.Server, self.server.Handler) as address:
            snap_status, withdrawn = request(address, "GET", "/api/snapshot")
            graph_status, graph = request(address, "GET", "/api/graph")
        self.assertEqual((snap_status, graph_status), (200, 200))
        self.assert_unknown(withdrawn, graph)
        self.assertNotIn(WRONG_SESSION, json.dumps((withdrawn, graph)))
        self.assertEqual(withdrawn["items"], snapshot["items"])
        self.assertEqual(withdrawn["plug"], snapshot["plug"])
        self.assertEqual(withdrawn["plug"]["status"], "live")
        quiet, quiet_node = self.rows(withdrawn, graph, EMPTY)
        self.assertEqual((quiet["presenceOk"], quiet_node["pl:presenceOk"]), (True, True))

    def test_stock_busy_inventory_probe_keeps_board_live(self):
        self.inventory.write_text(json.dumps([self.plug.scope(EMPTY_ID), self.plug.scope(MAIN_ID)]))
        self.server.PRESENCE_SECONDS = self.server.TYPED_EMPTY_PRESENCE_SECONDS = 45
        observed = []

        def drive_inventory_busy():
            observed.append(self.publication())
            if len(observed) == 1:
                self.presence_busy = True
                self.store.inventory_at -= self.server.DISCOVERY_SECONDS
            else:
                raise StopPolling()

        self.poll(drive_inventory_busy)
        self.assertEqual(self.calls.count(("presence.list", self.plug.scope(MAIN_ID), -32016)), 1)
        self.assertEqual(self.store.inventory_at, 10)
        self.assertEqual(self.assert_session(*observed[1]), self.assert_session(*observed[0]))
        self.assertEqual(self.store.plug_status()["status"], "live")

    def test_wrong_selector_echo_withdraws_the_sample_without_retiring_the_scope(self):
        snapshot, _ = self.boot()
        self.plug.mismatch = True
        self.server.sample_visible_presence({MAIN: 0, EMPTY: 0})
        withdrawn, graph = self.publication()
        self.assert_unknown(withdrawn, graph)
        self.assertEqual(withdrawn["items"], snapshot["items"])
        self.assertEqual(withdrawn["plug"]["contractGeneration"], snapshot["plug"]["contractGeneration"])

    def test_admission_denial_withdraws_the_denied_scope_from_both_projections(self):
        snapshot, _ = self.boot()
        del self.plug.scope_names[MAIN_ID]
        with self.assertRaisesRegex(self.server.PlugError, "not_found"):
            self.server.sample_visible_presence({MAIN: 0, EMPTY: 0})
        withdrawn, graph = self.publication()
        self.assertEqual([row["name"] for row in withdrawn["projects"]], [EMPTY])
        self.assertFalse(any(node["@id"] == typed_uri(MAIN_ID) for node in graph["@graph"]))
        self.assertNotIn(TYPED_SESSION, json.dumps([withdrawn, graph]))
        self.assertGreater(withdrawn["plug"]["contractGeneration"], snapshot["plug"]["contractGeneration"])
        quiet, quiet_node = self.rows(withdrawn, graph, EMPTY)
        self.assertEqual((quiet["presenceOk"], quiet_node["pl:presenceOk"]), (True, True))

    def test_down_projection_preserves_presence(self):
        snapshot, _ = self.boot()
        down = {**snapshot, "plug": {**snapshot["plug"], "status": "down"}}
        adapter = self.server.adapter
        self.assert_session(adapter.redact_snapshot(down), adapter.project_domain_graph(down))

    def test_restored_projection_withdraws_presence(self):
        self.boot()
        restored = self.server.Store()
        self.assertIsNotNone(restored.persisted_projection)
        restored.rebuild()
        self.assert_unknown(json.loads(restored.snapshot), json.loads(restored.domain_graph))
        self.assertTrue(json.loads(restored.snapshot)["plug"]["restored"])

    def test_contract_change_retires_old_presence_even_with_same_incarnation(self):
        snapshot, _ = self.boot()
        self.hello_hash = "new-typed-contract"
        self.server.handshake()
        withdrawn, graph = self.publication()
        self.assertEqual(self.store.incarnation, snapshot["plug"]["incarnation"])
        self.assertGreater(withdrawn["plug"]["contractGeneration"], snapshot["plug"]["contractGeneration"])
        self.assertEqual(withdrawn["plug"]["status"], "down")
        self.assertEqual(withdrawn["projects"], [])
        self.assertTrue(all(node["@type"] == "pl:NodeType" for node in graph["@graph"]))
        self.assertNotIn(TYPED_SESSION, json.dumps([withdrawn, graph]))


if __name__ == "__main__":
    unittest.main()
