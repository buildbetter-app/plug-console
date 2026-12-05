"""Drive the production poller and history worker with stock-shaped in-memory replies."""

import importlib.util
import io
import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from tests.test_cohort_liveness import VirtualClock
from tests.test_marked_server import (
    EMPTY_ID, ISSUE_ID, MAIN_ID, MARKED_REV, ROOT, SECOND_ID, Call, FakePlug, pin, selector,
    typed_uri, wire_error,
)


HIDDEN = "unreadable-transition-target"
ADDED = MARKED_REV + 1
REMOVED = MARKED_REV + 2


class StockLinkPlug(FakePlug):
    def __init__(self):
        super().__init__(marked=True, listen=False)
        self.history_unavailable = set()
        self.hide_target_at = None
        self.target_visible_from = MARKED_REV
        self.bad_history_revision = None
        self.source_membership_floor = MARKED_REV
        self.link_add, self.link_remove = ADDED, REMOVED
        self.methods_hash = "fixture-marked"

    def records(self, revision):
        rows = super().records(revision)
        source = rows[0]
        source["revision"] = (self.link_remove if revision >= self.link_remove
                              else self.link_add if revision >= self.link_add else MARKED_REV)
        source["links"] = []
        if self.link_add <= revision < self.link_remove:
            source["links"] = [
                {"to": {"id": SECOND_ID}, "kind": "related"},
                {"to": {"id": SECOND_ID, "branch": 2}, "kind": "branched"},
                {"to": {"id": SECOND_ID}, "kind": "external", "targetKind": "external"},
                {"to": {"id": HIDDEN}, "kind": "related"},
            ]
        return rows

    def scoped_records(self, scope_id, revision):
        if scope_id == MAIN_ID:
            return [{**self.records(revision)[0], "links": []}]
        if (scope_id == EMPTY_ID and self.target_visible_from <= revision
                and (self.hide_target_at is None or revision < self.hide_target_at)):
            return [{**self.records(revision)[1], "links": []}]
        return []

    def open(self, request, **_):
        assert request.full_url == "https://plug.fixture.invalid/rpc/v1"
        envelope = json.loads(request.data)
        method, params = envelope["method"], envelope["params"]
        if method == "history.get":
            scope = params["_meta"]["scope"]["id"]
            ident = params["ref"]["id"]
            revision = params["asOf"]["revision"]
            assert (scope, ident) in ((MAIN_ID, ISSUE_ID), (EMPTY_ID, SECOND_ID))
            if ident == ISSUE_ID and revision < self.source_membership_floor:
                reply = wire_error(-32000, "not_found")
            elif revision in self.history_unavailable and ident == ISSUE_ID:
                reply = wire_error(-32000, "history_gone")
            else:
                reply = self.dispatch(method, params)
                if ident == ISSUE_ID and revision == self.bad_history_revision:
                    reply["result"]["body"]["revision"] -= 1
        else:
            reply = self.dispatch(method, params)
        if method == "server.hello":
            reply["result"]["methodsHash"] = self.methods_hash
        self.calls.append(Call(self.phase, method, params, reply.get("error", {}).get("message")))
        if method == "history.query":
            assert all(row["links"] == [] for row in reply["result"]["items"])
        return io.BytesIO(json.dumps({"jsonrpc": "2.0", "id": envelope["id"], **reply}).encode())


class LiveLinkTransitionsTests(unittest.TestCase):
    def setUp(self):
        self.temp = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="live-link-transitions-")))
        self.plug = StockLinkPlug()
        self.inventory = self.temp / "scopes.json"
        self.inventory.write_text(json.dumps([selector(MAIN_ID), selector(EMPTY_ID)]))
        self.publications = []
        self.now = datetime.now(timezone.utc)

    def run_workers(self, seconds, *, updates=(), history=True, history_start=0):
        clock = VirtualClock()
        clock.now = lambda: (self.now + timedelta(milliseconds=clock.ms)).isoformat()
        env = {key: value for key, value in os.environ.items() if not key.startswith("PLUG_CONSOLE_")}
        env.update(PLUG_CONSOLE_STATE=str(self.temp / "state"),
                   PLUG_CONSOLE_SCOPES=str(self.inventory),
                   PLUG_CONSOLE_SCOPE_MODE="auto",
                   PLUG_CONSOLE_DISCOVER_PASEO="0",
                   PLUG_CONSOLE_PLUG_URL="https://plug.fixture.invalid/rpc/v1")
        with patch.dict(os.environ, env, clear=True):
            spec = importlib.util.spec_from_file_location("live_link_console", ROOT / "server.py")
            console = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(console)
            console.time = clock
            console.now_iso = clock.now
            console._opener.open = self.plug.open
            original_swap = console.store._swap_publication

            def swap(snapshot, graph):
                raw = original_swap(snapshot, graph)
                self.publications.append((len(self.plug.calls), json.loads(raw), graph))
                return raw

            def write():
                previous = 0
                for at, revision in updates:
                    clock.sleep(at - previous)
                    self.plug.revision = revision
                    previous = at

            def backfill():
                if history_start:
                    clock.sleep(history_start)
                console.history_loop()

            console.store._swap_publication = swap
            workers = {"poll": console.poll_loop, "write": write}
            if history:
                workers["history"] = backfill
            clock.run(seconds * 1000, **workers)
        self.now += timedelta(seconds=seconds)

    def published(self, revision):
        return [publication for publication in self.publications
                if publication[1]["plug"].get("revision") == revision]

    def assert_links(self, publication, expected):
        _, snapshot, graph = publication
        events = [event for event in snapshot["feed"] if event["kind"] == "link"]
        self.assertCountEqual([(e["revision"], e["op"]) for e in events], expected)
        for event in events:
            self.assertEqual((event["id"], event["to"], event["linkKind"], event["scopeNodes"]),
                             (ISSUE_ID, SECOND_ID, "related", [typed_uri(MAIN_ID)]))
        nodes = [node for node in graph["@graph"] if node["@type"] == "pl:Change" and node.get("pl:kind") == "link"]
        self.assertCountEqual([(n["pl:revision"], n["pl:op"], n["pl:to"]) for n in nodes],
                              [(revision, op, SECOND_ID) for revision, op in expected])
        self.assertNotIn(HIDDEN, json.dumps([snapshot, graph]))

    def test_cross_scope_add_and_remove_follow_nonblocking_poll_publication(self):
        self.run_workers(76, updates=((15, ADDED), (39, REMOVED)))
        for revision in (ADDED, REMOVED):
            calls, snapshot, _ = self.published(revision)[0]
            self.assertEqual(len(snapshot["items"]), 2)
            self.assertFalse(any(call.method == "history.get" and call.params["asOf"] == pin(revision)
                                 for call in self.plug.calls[:calls]))
        self.assert_links(self.published(ADDED)[-1], [(ADDED, "added")])
        self.assert_links(self.published(REMOVED)[-1], [(ADDED, "added"), (REMOVED, "removed")])
        reads = [call for call in self.plug.calls if call.method == "history.get"]
        self.assertCountEqual([(c.scope["id"], c.params["ref"]["id"], c.params["asOf"]["revision"])
                               for c in reads],
                              [(MAIN_ID, ISSUE_ID, v) for v in (MARKED_REV, ADDED, REMOVED)]
                              + [(EMPTY_ID, SECOND_ID, MARKED_REV)])

    def test_external_twin_does_not_remove_or_readd_a_persistent_local_edge(self):
        records = self.plug.records

        def twins(revision):
            rows = records(revision)
            links = [{"kind": "related", "to": {"id": SECOND_ID}}]
            if ADDED <= revision < REMOVED:
                links.append({**links[0], "targetKind": "external"})
            rows[0]["links"] = links
            return rows

        self.plug.records = twins
        self.run_workers(76, updates=((15, ADDED), (39, REMOVED)))
        for revision in (MARKED_REV, ADDED, REMOVED):
            publication = self.published(revision)[-1]
            _, snapshot, graph = publication
            source = next(row for row in snapshot["items"] if row["id"] == ISSUE_ID)
            self.assertEqual([(e["to"], e["kind"]) for e in source["links"]], [(SECOND_ID, "related")])
            edges = [n for n in graph["@graph"] if n.get("pl:source") == "history.query.link"
                     and n["pl:kind"] == "related"]
            self.assertEqual(len(edges), 1)
            self.assert_links(publication, [])

    def test_restart_fills_both_missing_versions_for_superseded_transition(self):
        self.run_workers(49, updates=((15, ADDED), (39, REMOVED)), history=False)
        self.assert_links(self.published(REMOVED)[-1], [])
        self.assertFalse(any(call.method == "history.get" for call in self.plug.calls))
        journal = json.loads((self.temp / "state" / "observed.json").read_text())
        evidence = journal["linkTransitions"]
        self.assertEqual(evidence["authority"]["incarnation"], pin(REMOVED)["incarnation"])
        self.assertEqual(evidence["generation"], self.published(REMOVED)[-1][1]["plug"]["contractGeneration"])
        member_ids = {"project/" + MAIN_ID: [ISSUE_ID], "project/" + EMPTY_ID: [SECOND_ID]}
        for batch, before, after in zip(evidence["batches"], (MARKED_REV, ADDED), (ADDED, REMOVED), strict=True):
            self.assertEqual((batch["before"], batch["after"]), (before, after))
            self.assertEqual((batch["oldMembers"], batch["newMembers"]), (member_ids, member_ids))
            self.assertEqual(batch["records"], [["project/" + MAIN_ID, ISSUE_ID, before, after]])
        self.assertNotIn(HIDDEN, json.dumps(journal))
        self.run_workers(25)
        self.assert_links(self.published(REMOVED)[-1], [(ADDED, "added"), (REMOVED, "removed")])
        self.assertNotIn("linkTransitions", json.loads((self.temp / "state" / "observed.json").read_text()))

    def test_unavailable_exact_version_cannot_prove_removal_or_addition(self):
        self.plug.history_unavailable.add(ADDED)
        self.run_workers(76, updates=((15, ADDED), (39, REMOVED)))
        self.assert_links(self.published(REMOVED)[-1], [])

    def test_delayed_transition_requires_current_target_admission(self):
        self.plug.hide_target_at = REMOVED
        self.run_workers(49, updates=((15, ADDED), (39, REMOVED)), history=False)
        self.run_workers(25)
        self.assert_links(self.published(REMOVED)[-1], [])

    def test_target_admission_at_publication_cannot_replace_collection_membership(self):
        self.plug.target_visible_from = REMOVED
        self.run_workers(49, updates=((15, ADDED), (39, REMOVED)), history=False)
        self.run_workers(25)
        final = self.published(REMOVED)[-1]
        self.assertEqual({row["id"] for row in final[1]["items"]}, {ISSUE_ID, SECOND_ID})
        self.assert_links(final, [])

    def test_membership_change_without_a_new_source_version_creates_no_event(self):
        self.plug.link_add = MARKED_REV
        self.plug.target_visible_from = ADDED
        self.run_workers(50, updates=((15, ADDED),))
        final = self.published(ADDED)[-1]
        self.assertEqual({(row["id"], row["revision"]) for row in final[1]["items"]},
                         {(ISSUE_ID, MARKED_REV), (SECOND_ID, MARKED_REV)})
        self.assert_links(final, [])

    def test_restart_discards_pending_work_from_another_contract_authority(self):
        self.run_workers(37, updates=((15, ADDED),), history=False)
        self.plug.methods_hash = "fixture-replaced-catalog"
        start = len(self.plug.calls)
        self.run_workers(25)
        self.assert_links(self.published(ADDED)[-1], [])
        self.assertFalse(any(call.method == "history.get" and call.params["ref"]["id"] == ISSUE_ID
                             and call.params["asOf"] == pin(MARKED_REV) for call in self.plug.calls[start:]))

    def test_mismatched_exact_history_body_cannot_prove_a_removal(self):
        self.plug.bad_history_revision = REMOVED
        self.run_workers(76, updates=((15, ADDED), (39, REMOVED)))
        self.assert_links(self.published(REMOVED)[-1], [(ADDED, "added")])

    def test_deferred_exact_versions_use_their_source_membership_pins(self):
        before_pin, after_pin = MARKED_REV + 1, MARKED_REV + 4
        self.plug.revision = self.plug.source_membership_floor = before_pin
        self.plug.link_add, self.plug.link_remove = after_pin - 1, after_pin + 1
        self.run_workers(50, updates=((15, after_pin),), history_start=30)
        self.assert_links(self.published(after_pin)[-1], [(after_pin - 1, "added")])
        reads = [call.params["asOf"]["revision"] for call in self.plug.calls
                 if call.method == "history.get" and call.scope["id"] == MAIN_ID]
        self.assertCountEqual(reads, [before_pin, after_pin])
