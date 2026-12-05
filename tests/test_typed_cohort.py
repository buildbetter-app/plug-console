"""Synthetic moving-head and ontology races at the typed publication boundary."""

import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from tests.test_blocker_fencing import StopPolling
from tests.test_invariants import load_server
from tests.test_marked_server import (
    DeploymentPlug, FakePlug, ISSUE_ID, LEGACY_REV, MAIN_ID, MARKED_REV, pin, typed_uri, wire_error,
)


class OntologyPlug(FakePlug):
    def __init__(self):
        super().__init__(marked=True, scope_names={MAIN_ID: "Synthetic project"})
        self.ontology_revision = 4
        self.on_cohort_read = None
        self.ontology_fault = {}
        self.probed_head = False

    def update_ontology(self):
        self.revision += 2
        self.ontology_revision = self.revision

    def dispatch(self, method, params):
        scope = params.get("_meta", {}).get("scope")
        if method == "view.run" and scope:
            self.probed_head = True
        if method == "ontology.get" and scope and self.probed_head and self.on_cohort_read:
            write, self.on_cohort_read = self.on_cohort_read, None
            head = self.revision
            write()
            if self.revision != head:
                return wire_error(-32603, "internal_error")
        reply = super().dispatch(method, params)
        if method == "ontology.get" and "result" in reply:
            reply["result"]["revision"] = self.ontology_revision
            reply["result"].update(self.ontology_fault)
        return reply

    def ontology(self, main):
        document = super().ontology(main)
        if self.ontology_revision > 4:
            document["statuses"]["open"] = {"category": "done", "outcome": "success"}
            document["types"]["issue"]["ready_eligible"] = False
        return document


class TypedCohortTests(unittest.TestCase):
    def setUp(self):
        self.server = load_server()
        self.boards = []
        self.calls = []

    def poll(self, plug, polls, between_polls):
        server = self.server
        temp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        stage = temp / "inventory.json"
        stage.write_text(json.dumps([plug.scope(ident) for ident in plug.scope_names]))
        self.enterContext(patch.dict(os.environ, {"PLUG_CONSOLE_SCOPES": str(stage)}))
        host, port = plug.httpd.server_address
        self.enterContext(patch.multiple(
            server, STATE=str(temp / "state"), PLUG_URL=f"http://{host}:{port}/rpc/v1",
            SCOPE_MODE="auto", POLL_SECONDS=10, DISCOVERY_SECONDS=600,
        ))
        store = server.Store()
        self.enterContext(patch.object(server, "store", store))
        wall_start = time.time()
        elapsed = 0
        call_offset = 0

        def sleep(interval):
            nonlocal elapsed, call_offset
            self.boards.append((json.loads(store.snapshot), json.loads(store.domain_graph), plug.revision))
            calls = plug.recorded_calls()
            self.calls.append(calls[call_offset:])
            call_offset = len(calls)
            if len(self.boards) == polls:
                raise StopPolling()
            elapsed += interval
            with plug.lock:
                between_polls(len(self.boards), elapsed)

        clock = SimpleNamespace(time=lambda: wall_start + elapsed, monotonic=lambda: elapsed, sleep=sleep)
        with patch.object(server, "time", clock), self.assertRaises(StopPolling):
            server.poll_loop()

    def moving_deployment(self, warm):
        plug = DeploymentPlug()
        self.addCleanup(plug.close)
        if warm:
            plug.phase, plug.revision = "legacy", LEGACY_REV

        def write_every_fifteen_seconds(_poll, elapsed):
            plug.phase = "marked"
            plug.revision = MARKED_REV + int(elapsed // 15)

        self.poll(plug, 15, write_every_fifteen_seconds)
        if warm:
            before, _, _ = self.boards[0]
            self.assertEqual((before["plug"]["scopeMode"], before["plug"]["status"]), ("legacy", "live"))
        publications = {}
        for snapshot, graph, head in self.boards:
            binding = snapshot.get("plug", {})
            if binding.get("scopeMode") == "typed" and binding.get("revision") is not None:
                publications.setdefault(binding["revision"], (snapshot, graph, head))
        self.assertGreaterEqual(len(publications), 2, f"typed publications under writes: {list(publications)}")
        self.assertEqual(list(publications), sorted(publications))

        scope_ids = set(plug.scope_names)
        for revision, (snapshot, graph, head) in publications.items():
            self.assertLessEqual(revision, head)
            self.assertIn(snapshot["plug"]["status"], ("stale", "live") if revision == head else ("stale",))
            self.assertEqual(graph["pl:revision"], revision)
            self.assertEqual({row["name"] for row in snapshot["projects"]},
                             {f"project/{ident}" for ident in scope_ids})
            self.assertEqual({row["id"] for row in snapshot["items"]}, set(plug.memberships))

            history_polls = [
                {call.scope["id"] for call in calls if call.phase == "marked" and call.error is None
                 and call.method == "history.query" and call.params.get("asOf") == pin(revision)}
                for calls in self.calls
            ]
            self.assertEqual(set.union(*history_polls), scope_ids)
            self.assertTrue(all(len(scopes) <= 4 for scopes in history_polls))
            first_history_poll = next(i for i, scopes in enumerate(history_polls) if scopes)
            self.assertEqual(
                {call.scope["id"] for call in self.calls[first_history_poll]
                 if call.phase == "marked" and call.error is None and call.method == "bead.blocked"},
                scope_ids,
            )

    def test_cold_19_scope_board_advances_with_writes_every_15_seconds(self):
        self.moving_deployment(warm=False)

    def test_warm_cutover_19_scope_board_advances_with_writes_every_15_seconds(self):
        self.moving_deployment(warm=True)

    def test_ontology_change_reclassifies_unchanged_records_in_the_published_graph(self):
        plug = OntologyPlug()
        self.addCleanup(plug.close)

        def change_workflow(poll, _elapsed):
            if poll == 1:
                plug.update_ontology()

        self.poll(plug, 2, change_workflow)
        before, after = self.boards
        for (snapshot, graph, head), category, lifecycle, ready in (
                (before, "active", "todo", True), (after, "done", "done", False)):
            self.assertEqual((snapshot["plug"]["status"], graph["pl:revision"]), ("live", head))
            self.assertEqual(sum(row["cls"] == "todo" for row in snapshot["items"]), 2 if ready else 0)
            issue, = (node for node in graph["@graph"] if node["@id"] == typed_uri(ISSUE_ID))
            self.assertEqual(issue["pl:revision"], MARKED_REV)
            self.assertEqual((issue["pl:category"], issue["pl:lifecycle"], issue["pl:readyEligible"]),
                             (category, lifecycle, ready))

    def assert_ontology_read_race(self, plug, expected_head, expected_class):
        self.poll(plug, 3, lambda _poll, _elapsed: None)
        calls = [call for batch in self.calls for call in batch]
        failure = next(i for i, call in enumerate(calls) if call.method == "ontology.get" and call.error == "internal_error")
        checked_head = next(i for i, call in enumerate(calls[failure + 1:], start=failure + 1)
                            if call.method == "view.run" and call.scope and call.error is None)
        first_history = next(i for i, call in enumerate(calls) if call.method == "history.query")
        self.assertLess(checked_head, first_history)
        self.assertTrue(all(call.params.get("asOf") == pin(expected_head)
                            for call in calls if call.method == "history.query"))
        complete = [(snapshot, graph) for snapshot, graph, _ in self.boards if snapshot["items"]]
        self.assertTrue(complete, "a complete publication must recover from the read race")
        for snapshot, graph in complete:
            self.assertEqual((snapshot["plug"]["status"], graph["pl:revision"]), ("live", expected_head))
            self.assertEqual({row["cls"] for row in snapshot["items"]}, {expected_class})

    def test_ontology_change_during_current_reads_discards_the_mixed_pin(self):
        plug = OntologyPlug()
        self.addCleanup(plug.close)
        plug.on_cohort_read = plug.update_ontology
        self.assert_ontology_read_race(plug, MARKED_REV + 2, "done")

    def test_ledger_write_during_ontology_read_restarts_even_with_unchanged_source(self):
        plug = OntologyPlug()
        self.addCleanup(plug.close)

        def advance_head():
            plug.revision += 1

        plug.on_cohort_read = advance_head
        self.assert_ontology_read_race(plug, MARKED_REV + 1, "todo")
        self.assertEqual(plug.ontology_revision, 4)

    def unqualified_ontology(self, fault):
        plug = OntologyPlug()
        self.addCleanup(plug.close)

        def change_report(poll, _elapsed):
            if poll == 1:
                plug.update_ontology()
                plug.ontology_fault = fault
            else:
                plug.ontology_fault = {}

        self.poll(plug, 3, change_report)
        (before, _, _), (withheld, graph, head), (recovered, recovered_graph, _) = self.boards
        self.assertEqual(before["plug"]["status"], "live")
        self.assertEqual((withheld["plug"]["status"], graph["pl:revision"]), ("stale", MARKED_REV))
        self.assertTrue(withheld["plug"]["error"].startswith("scope_ontology_unavailable:"))
        self.assertFalse(any(call.method == "history.query" for call in self.calls[1]))
        self.assertEqual((recovered["plug"]["status"], recovered_graph["pl:revision"]), ("live", head))
        self.assertTrue(all(row["cls"] == "done" for row in recovered["items"]))

    def test_drifted_ontology_with_a_document_cannot_publish_a_new_pin(self):
        self.unqualified_ontology({"drifted": True, "problems": [
            {"code": "synthetic_drift", "path": "beads.synthetic.type", "message": "synthetic integrity problem"},
        ]})

    def test_ontology_without_a_scope_declaration_cannot_publish_a_new_pin(self):
        self.unqualified_ontology({"document": {}})
