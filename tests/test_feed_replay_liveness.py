"""Drive the real poller and history worker against retained, stock-shaped wire replies."""

from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from tests.test_blocker_fencing import StopPolling
from tests.test_invariants import load_server
from tests.test_marked_server import DeploymentPlug, INCARNATION, MAIN_ID, wire_error


EDIT = 21
CUTOVER = 22


class JournalPlug(DeploymentPlug):
    def __init__(self, count, *, floor=0, include_older=False):
        self.elapsed = 0
        self.ids = [f"{index + 100:032x}" for index in range(count)]
        self.floor = floor
        self.older_edit = self.ids[-1] if include_older else None
        self.faults = {}
        self.point_reads = Counter()
        self.point_read_times = defaultdict(list)
        self.memberships = {**self.memberships, **dict.fromkeys(self.ids, MAIN_ID)}
        super().__init__()

    def records(self, revision):
        rows = super().records(revision)
        for ident in self.ids:
            title = "Edited" if revision >= EDIT else "Original"
            priority = 1 if ident == self.older_edit and revision < 20 else 2
            baseline = 20 if ident == self.older_edit and revision >= 20 else 1
            record_revision = CUTOVER if revision >= CUTOVER else EDIT if revision >= EDIT else baseline
            row = {"id": ident, "type": "issue", "status": "open", "name": title,
                   "fields": {"title": title, "priority": priority}, "revision": record_revision}
            if revision < CUTOVER:
                row["project"] = "ops"
            rows.append(row)
        return rows

    def dispatch(self, method, params):
        head = self.revision
        reply = super().dispatch(method, params)
        self.elapsed += {"ontology.get": 650, "bead.blocked": 200, "history.query": 300,
                         "history.get": 300, "presence.list": 40}.get(method, 25)
        if head != self.revision and params.get("_meta", {}).get("scope") and "result" in reply:
            if method == "ontology.get":
                return wire_error(-32603, "internal_error")
            if method == "bead.blocked":
                return wire_error(-32018, "cursor_invalid")
        if method != "history.get":
            return reply
        ident, at = params["ref"]["id"], params["asOf"]["revision"]
        self.point_reads[ident, at] += 1
        self.point_read_times[ident, at].append(self.elapsed)
        if at < self.floor:
            return wire_error(-32019, "cursor_expired", details={"floor": self.floor})
        if (ident, at) in self.faults:
            return self.faults[ident, at]
        if "result" in reply:
            reply["result"]["body"]["comments"] = [
                {"body": "Retained comment", "time": datetime.now(timezone.utc).isoformat()},
            ]
        return reply


class FeedReplayLivenessTests(unittest.TestCase):
    def fixture(self, count, *, floor=0, old_journal=False, include_older=False):
        self.plug = JournalPlug(count, floor=floor, include_older=include_older)
        self.addCleanup(self.plug.close)
        self.server = load_server()
        self.temp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        inventory = self.temp / "inventory.json"
        inventory.write_text(json.dumps([
            {**self.plug.scope(ident), "name": name} for ident, name in self.plug.sealed_names.items()
        ]))
        self.enterContext(patch.dict(self.server.os.environ, {"PLUG_CONSOLE_SCOPES": str(inventory)}))
        host, port = self.plug.httpd.server_address
        self.assertEqual(host, "127.0.0.1")
        self.assertNotIn(port, {7788, 7790, 7791, 7792})
        self.state = self.temp / "state"
        self.state.mkdir()
        self.enterContext(patch.multiple(
            self.server, STATE=str(self.state), SCOPE_MODE="auto", PLUG_URL=f"http://{host}:{port}/rpc/v1",
            POLL_SECONDS=10, PRESENCE_SECONDS=30, DISCOVERY_SECONDS=600,
        ))
        now = datetime.now(timezone.utc)
        stamp = (now - timedelta(minutes=1)).isoformat()
        snapshot = {"version": 1, "plug": {"url": f"http://{host}:{port}", "authMode": "anonymous",
                                           "incarnation": INCARNATION, "revision": 19 if include_older else 20,
                                           "status": "live",
                                           "defaultProject": "ops", "lastOkAt": stamp},
                    "items": [], "projects": [], "feed": []}
        events = [{"project": "ops", "id": ident, "kind": "field", "field": "title", "nodeType": "issue",
                   "from": "Original", "to": "Edited", "revision": EDIT, "time": stamp,
                   **({} if old_journal else {"_previousRevision": 1})} for ident in self.plug.ids]
        if include_older:
            events.insert(0, {**events[-1], "field": "priority", "from": 1, "to": 2, "revision": 20})
        journal = {"incarnation": INCARNATION, "changes": events}
        if not old_journal:
            journal["source"] = {"mode": "legacy", "generation": 0, "revision": EDIT}
        (self.state / "last-snapshot.json").write_text(json.dumps(snapshot))
        (self.state / "observed.json").write_text(json.dumps(journal))
        self.start()

    def start(self):
        self.server.adapter = self.server.LegacyPlugAdapter()
        self.server.store = self.server.Store()
        self.server.store.hold_restored = True
        self.server.time = SimpleNamespace(
            time=lambda: 1_800_000_000 + self.plug.elapsed / 1000,
            monotonic=lambda: self.plug.elapsed / 1000,
            sleep=lambda _: None,
        )

    def publish_board(self, *, budget_ms=35_000):
        start = self.plug.elapsed

        def sleep(seconds):
            snapshot = self.snapshot()
            if snapshot.get("plug", {}).get("revision") == self.plug.revision and len(snapshot["projects"]) == 19:
                raise StopPolling()
            if self.plug.elapsed - start >= budget_ms:
                raise StopPolling()
            self.plug.elapsed += round(seconds * 1000)

        with patch.object(self.server.time, "sleep", sleep), self.assertRaises(StopPolling):
            self.server.poll_loop()
        snapshot = self.snapshot()
        self.assertLess(self.plug.elapsed - start, budget_ms)
        self.assertEqual(len(snapshot["projects"]), 19)
        self.assertEqual(snapshot["plug"]["status"], "live")

    def work(self, milliseconds):
        stop = self.plug.elapsed + milliseconds

        def sleep(seconds):
            self.plug.elapsed += round(seconds * 1000)
            if self.plug.elapsed >= stop:
                raise StopPolling()

        with patch.object(self.server.time, "sleep", sleep), self.assertRaises(StopPolling):
            self.server.history_loop()

    def snapshot(self):
        return json.loads(self.server.store.snapshot)

    def titles(self):
        snapshot = self.snapshot()
        graph = json.loads(self.server.store.domain_graph)
        self.assertEqual(snapshot["version"], graph["pl:version"])
        snapshot_ids = {e["id"] for e in snapshot["feed"] if e.get("field") == "title"}
        graph_ids = {node["pl:sourceEvent"]["id"] for node in graph["@graph"]
                     if node["@type"] == "pl:Change" and node.get("pl:field") == "title"}
        self.assertEqual(snapshot_ids, graph_ids)
        return snapshot_ids

    def test_first_board_latency_does_not_scale_with_old_journal(self):
        self.fixture(75, old_journal=True)
        self.publish_board()
        self.assertEqual(self.plug.point_reads.total(), 0)
        self.assertEqual(self.titles(), set())
        self.work(3_000)
        self.assertGreater(len(self.titles()), 0)
        self.assertLess(len(self.titles()), 75)

    def test_repeated_replay_and_backfill_failures_leave_other_feed_occurrences_live(self):
        self.fixture(6, old_journal=True, include_older=True)
        busy = wire_error(-32016, "busy", retryable=True)
        internal = wire_error(-32603, "internal_error")
        busy_id, error_id = self.plug.ids[-1], self.plug.ids[-2]
        busy_record = self.plug.sv2_issue
        self.plug.faults.update({(busy_id, EDIT): busy, (busy_record, CUTOVER): busy, (error_id, 20): internal})
        self.publish_board()
        self.work(4_000)
        self.assertTrue(self.titles())
        feed = self.snapshot()["feed"]
        self.assertTrue(any(e["id"] != busy_record and e["kind"] == "comment" for e in feed))
        self.assertEqual(self.plug.point_reads[busy_id, EDIT], 1)
        self.assertEqual(self.plug.point_reads[busy_record, CUTOVER], 1)
        self.plug.revision += 1
        self.publish_board()
        self.work(40_000)
        self.assertEqual(self.plug.point_reads[busy_id, EDIT], 4)
        self.assertEqual(self.plug.point_reads[busy_record, CUTOVER], 4)
        self.assertEqual(self.titles(), set(self.plug.ids) - {busy_id, error_id})
        self.assertTrue(any(e["id"] == busy_id and e.get("field") == "priority"
                            for e in self.snapshot()["feed"]))

    def test_temporary_history_stays_pending_and_recovers_at_the_same_record_revision(self):
        self.fixture(3)
        retained, empty, still_busy = self.plug.ids
        scope = f"project/{MAIN_ID}"
        busy = wire_error(-32016, "busy", retryable=True)
        self.plug.faults.update({(ident, CUTOVER): busy for ident in self.plug.ids})
        self.publish_board()
        self.work(50_000)
        for ident in self.plug.ids:
            self.assertEqual(self.plug.point_reads[ident, CUTOVER], 4)

        self.plug.revision += 1
        self.publish_board()
        self.work(25_000)
        snapshot = self.snapshot()
        graph = json.loads(self.server.store.domain_graph)
        items = {item["id"]: item for item in snapshot["items"]}
        disk = json.loads((self.state / "history.json").read_text())["entries"]
        for ident in self.plug.ids:
            with self.subTest(pending=ident):
                item = items[ident]
                node = next(node for node in graph["@graph"] if node["@id"] == item["recordId"])
                self.assertEqual(item["revision"], CUTOVER)
                self.assertFalse(item["historyLoaded"])
                self.assertIsNone(item["commentCount"])
                self.assertFalse(node["pl:historyLoaded"])
                self.assertIsNone(node.get("pl:commentCount"))
                self.assertNotIn(self.server.history_key(ident, CUTOVER, scope), disk)
                self.assertEqual(self.plug.point_reads[ident, CUTOVER], 4)
        self.assertEqual(snapshot["plug"]["status"], "live")
        self.assertTrue(any(e["kind"] == "comment" and e["id"] not in self.plug.ids for e in snapshot["feed"]))

        del self.plug.faults[retained, CUTOVER]
        body = next(row for row in self.plug.records(CUTOVER) if row["id"] == empty)
        self.plug.faults[empty, CUTOVER] = {"result": {
            "ref": {"id": empty, "branch": 0}, "revision": CUTOVER, "body": {**body, "comments": []},
        }}
        self.work(155_000)
        snapshot = self.snapshot()
        graph = json.loads(self.server.store.domain_graph)
        items = {item["id"]: item for item in snapshot["items"]}
        for ident, count in ((retained, 1), (empty, 0), (still_busy, None)):
            with self.subTest(recovered=ident):
                item = items[ident]
                node = next(node for node in graph["@graph"] if node["@id"] == item["recordId"])
                self.assertEqual(item["revision"], CUTOVER)
                self.assertIs(item["historyLoaded"], count is not None)
                self.assertEqual(item["commentCount"], count)
                self.assertEqual(node.get("pl:commentCount"), count)
                self.assertEqual(self.plug.point_reads[ident, CUTOVER], 6 if ident == still_busy else 5)
        self.assertEqual([e["text"] for e in snapshot["feed"] if e["id"] == retained and e["kind"] == "comment"],
                         ["Retained comment"])
        late_reads = sorted(t for ident in self.plug.ids for t in self.plug.point_read_times[ident, CUTOVER][4:])
        self.assertTrue(all(b - a >= 15_000 for a, b in zip(late_reads, late_reads[1:])), late_reads)
        for ident in self.plug.ids:
            fourth, fifth, *later = self.plug.point_read_times[ident, CUTOVER][3:]
            self.assertGreaterEqual(fifth - fourth, 60_000)
            if later:
                self.assertGreaterEqual(later[0] - fifth, 60_000)

    def test_floor_repairs_retained_baseline_proof_and_pending_replay_survives_restart(self):
        self.fixture(3, floor=5)
        wrong = self.plug.ids[-1]
        self.plug.faults[wrong, 5] = {"result": {
            "ref": {"id": wrong, "branch": 0}, "revision": 5,
            "body": {"id": wrong, "revision": 5, "type": "issue", "name": "Original"},
        }}
        self.publish_board()
        self.assertEqual(self.titles(), set())
        self.start()
        self.publish_board()
        self.work(5_000)
        self.assertEqual(self.titles(), set(self.plug.ids) - {wrong})
        for ident in self.plug.ids:
            self.assertEqual(self.plug.point_reads[ident, 1], 1)
            self.assertEqual(self.plug.point_reads[ident, 5], 1)
        self.start()
        self.publish_board()
        self.assertEqual(self.titles(), set(self.plug.ids) - {wrong})

    def test_pending_events_are_retired_when_the_record_leaves_the_scope(self):
        self.fixture(2, old_journal=True)
        self.publish_board()
        self.assertEqual(self.plug.point_reads.total(), 0)
        moved, stayed = self.plug.ids
        self.plug.memberships.pop(moved)
        self.plug.revision += 1
        self.publish_board()
        self.plug.memberships[moved] = MAIN_ID
        self.plug.revision += 1
        self.publish_board()
        self.work(6_000)
        self.assertEqual(self.titles(), {stayed})
        self.assertEqual(self.plug.point_reads[moved, EDIT], 0)
