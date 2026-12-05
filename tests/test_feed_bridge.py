"""Exercise observation replay through synthetic cutovers and restarts."""

import json
import tempfile
import unittest
from pathlib import Path

from tests.test_marked_server import (
    ConsoleProcess, EMPTY_ID, FakePlug, ISSUE_ID, LEGACY_PROJECT, LEGACY_REV, MARKED_REV, MAIN_ID,
    SECOND_ID, pin, typed_uri, wire_error,
)


LEGACY_TITLE = "Qualified legacy edit"
TYPED_TITLE = "Retained typed edit"
ABANDONED_TITLE = "Edit from the abandoned ledger"
TYPED_EDIT_REV = MARKED_REV + 1
ABANDONED_REV = MARKED_REV + 4


class RevertiblePlug(FakePlug):
    abandoned_branch = True
    hide_issue = False
    hold_typed_inventory = False

    def switch(self, phase, revision, *, abandoned_branch=True, hide_issue=False):
        with self.lock:
            self.phase, self.revision = phase, revision
            self.abandoned_branch, self.hide_issue = abandoned_branch, hide_issue

    def dispatch(self, method, params):
        if self.phase == "legacy" and "scope" in (params.get("_meta") or {}):
            return wire_error(-32602, "invalid_params", hint='params._meta: unknown member "scope"')
        if (self.phase == "marked" and self.hold_typed_inventory and method == "ontology.get"
                and "scope" in (params.get("_meta") or {})):
            return wire_error(-32016, "busy", retryable=True)
        return super().dispatch(method, params)

    def records(self, revision):
        legacy = self.phase == "legacy"
        rows = super().records(min(revision, MARKED_REV - 1) if legacy else revision)
        if not legacy and self.hide_issue:
            return [row for row in rows if row["id"] != ISSUE_ID]
        if revision >= ABANDONED_REV and (legacy or self.abandoned_branch):
            title, record_rev = ABANDONED_TITLE, ABANDONED_REV
        elif not legacy and revision >= TYPED_EDIT_REV:
            title, record_rev = TYPED_TITLE, TYPED_EDIT_REV
        elif legacy and revision > LEGACY_REV:
            title, record_rev = LEGACY_TITLE, LEGACY_REV + 1
        else:
            return rows
        return [{**row, "revision": record_rev, "name": title, "fields": {**row["fields"], "title": title}}
                if row["id"] == ISSUE_ID else row for row in rows]


class FeedBridgeTests(unittest.TestCase):
    def setUp(self):
        self.temp = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def console(self, plug, name, **kwargs):
        directory = self.temp / name
        directory.mkdir()
        console = ConsoleProcess(directory, plug, **kwargs)
        self.addCleanup(console.close)
        return console

    def peer(self, *, marked=False):
        plug = RevertiblePlug(marked=marked, scope_names={MAIN_ID: "Synthetic scope"})
        self.addCleanup(plug.close)
        return plug, [{**plug.scope(MAIN_ID), "name": LEGACY_PROJECT}]

    def assert_titles(self, publication, expected):
        snapshot, graph = publication
        self.assertCountEqual([(e["revision"], e["to"]) for e in snapshot["feed"]
                               if e.get("id") == ISSUE_ID and e.get("field") == "title"], expected)
        self.assertCountEqual([(n["pl:revision"], n["pl:to"]) for n in graph["@graph"]
                               if n["@type"] == "pl:Change" and n.get("pl:field") == "title"], expected)

    def test_rollback_drops_typed_observations_before_recutover(self):
        plug, inventory = self.peer()
        console = self.console(plug, "warm", inventory=inventory)
        first, _ = console.publication(LEGACY_REV)
        plug.switch("legacy", LEGACY_REV + 1)
        legacy = console.publication(LEGACY_REV + 1, after=first["version"])
        self.assert_titles(legacy, [(LEGACY_REV + 1, LEGACY_TITLE)])
        plug.cutover()
        marked = console.publication(MARKED_REV, after=legacy[0]["version"])
        self.assert_titles(marked, [(LEGACY_REV + 1, LEGACY_TITLE)])
        plug.switch("marked", ABANDONED_REV)
        edited = console.publication(ABANDONED_REV, after=marked[0]["version"])
        self.assert_titles(edited, [(LEGACY_REV + 1, LEGACY_TITLE), (ABANDONED_REV, ABANDONED_TITLE)])

        plug.switch("legacy", LEGACY_REV)
        rolled_back = console.publication(LEGACY_REV, after=edited[0]["version"])
        self.assert_titles(rolled_back, [])
        plug.cutover()
        recut = console.publication(MARKED_REV, after=rolled_back[0]["version"])
        self.assertEqual(recut[0]["plug"]["scopeMode"], "typed")
        self.assertGreater(recut[0]["plug"]["contractGeneration"], rolled_back[0]["plug"]["contractGeneration"])
        self.assert_titles(recut, [])

    def test_bridge_drops_observations_above_destination_pin(self):
        plug, inventory = self.peer()
        console = self.console(plug, "cutover", inventory=inventory)
        console.publication(LEGACY_REV)
        plug.switch("legacy", LEGACY_REV + 1)
        console.publication(LEGACY_REV + 1)
        plug.switch("legacy", ABANDONED_REV)
        legacy = console.publication(ABANDONED_REV)
        self.assert_titles(legacy, [(LEGACY_REV + 1, LEGACY_TITLE), (ABANDONED_REV, ABANDONED_TITLE)])

        plug.cutover()
        self.assert_titles(console.publication(MARKED_REV, after=legacy[0]["version"]),
                           [(LEGACY_REV + 1, LEGACY_TITLE)])

    def test_bridge_requires_membership_in_first_typed_cohort(self):
        plug, inventory = self.peer()
        console = self.console(plug, "membership", inventory=inventory)
        console.publication(LEGACY_REV)
        plug.switch("legacy", LEGACY_REV + 1)
        legacy = console.publication(LEGACY_REV + 1)
        self.assert_titles(legacy, [(LEGACY_REV + 1, LEGACY_TITLE)])

        plug.switch("marked", MARKED_REV, hide_issue=True)
        marked = console.publication(MARKED_REV, after=legacy[0]["version"])
        self.assert_titles(marked, [])
        self.assertNotIn(ISSUE_ID, {row["id"] for row in marked[0]["items"]})
        plug.switch("marked", TYPED_EDIT_REV)
        joined = console.publication(TYPED_EDIT_REV, after=marked[0]["version"])
        self.assertIn(ISSUE_ID, {row["id"] for row in joined[0]["items"]})
        self.assert_titles(joined, [])

    def test_warm_bridge_replays_only_proven_cross_project_links(self):
        baseline, addition, removal = LEGACY_REV - 1, LEGACY_REV, LEGACY_REV + 1
        hidden = "unreadable-fixture-link-target"

        class LinkedPlug(RevertiblePlug):
            def records(self, revision):
                rows = super().records(revision)
                for row in rows:
                    if row["id"] == ISSUE_ID and revision == addition:
                        row["revision"] = addition
                        row["links"] = [
                            {"to": {"id": SECOND_ID}, "kind": "related"},
                            {"to": {"id": SECOND_ID, "branch": 2}, "kind": "branched"},
                            {"to": {"id": SECOND_ID}, "kind": "external", "targetKind": "external"},
                            {"to": {"id": hidden}, "kind": "related"},
                        ]
                return rows

            def scoped_records(self, scope_id, revision):
                rows = super().scoped_records(MAIN_ID, revision)
                if self.phase == "legacy":
                    return rows if scope_id == MAIN_ID else []
                ident = ISSUE_ID if scope_id == MAIN_ID else SECOND_ID
                return [row for row in rows if row["id"] == ident]

        plug = LinkedPlug()
        self.addCleanup(plug.close)
        plug.switch("legacy", baseline)
        inventory = [{**plug.scope(MAIN_ID), "name": LEGACY_PROJECT}, plug.scope(EMPTY_ID)]
        console = self.console(plug, "warm-links", inventory=inventory)
        first, _ = console.publication(baseline)
        plug.switch("legacy", addition)
        added, _ = console.publication(addition, after=first["version"])
        self.assertCountEqual([e["linkKind"] for e in added["feed"] if e["kind"] == "link"],
                              ["related", "related", "branched", "external"])
        plug.switch("legacy", removal)
        legacy, _ = console.publication(removal, after=added["version"])
        self.assertCountEqual([e["linkKind"] for e in legacy["feed"] if e.get("op") == "removed"],
                              ["related", "related", "branched", "external"])
        plug.cutover()
        expected = [(addition, "added"), (removal, "removed")]

        def publication_with_links():
            publication = console.publication(MARKED_REV, after=legacy["version"])
            observed = {(e["revision"], e["op"]) for e in publication[0]["feed"] if e["kind"] == "link"}
            if set(expected) <= observed:
                journal = json.loads((console.state / "observed.json").read_text())
                if "replay" not in journal:
                    return publication

        snapshot, graph = console.wait_for("durably replayed cross-project link", publication_with_links)
        events = [event for event in snapshot["feed"] if event["kind"] == "link"]
        self.assertCountEqual([(e["revision"], e["op"]) for e in events], expected)
        for event in events:
            self.assertEqual((event["to"], event["linkKind"], event["scopeNodes"]),
                             (SECOND_ID, "related", [typed_uri(MAIN_ID)]))
        changes = [n for n in graph["@graph"] if n["@type"] == "pl:Change" and n.get("pl:kind") == "link"]
        self.assertCountEqual([(n["pl:revision"], n["pl:op"], n["pl:to"]) for n in changes],
                              [(revision, op, SECOND_ID) for revision, op in expected])
        for change in changes:
            self.assertEqual(change.get("pl:linkTarget"), {"@id": typed_uri(SECOND_ID)})
        self.assertNotIn(hidden, json.dumps([snapshot, graph]))
        verified = {call.params["asOf"]["revision"] for call in plug.recorded_calls()
                    if call.phase == "marked" and call.method == "history.get" and call.scope == plug.scope(MAIN_ID)
                    and call.params.get("ref") == {"id": ISSUE_ID}}
        self.assertTrue({baseline, addition, removal} <= verified)
        self.assertFalse(any(call.method == "history.get" and call.params.get("ref") == {"id": hidden}
                             for call in plug.recorded_calls()))

    def save_legacy_edit(self, plug, inventory):
        console = self.console(plug, "legacy", inventory=inventory, mode="legacy")
        console.publication(LEGACY_REV)
        snapshot = console.state / "last-snapshot.json"
        console.wait_for("saved legacy snapshot", snapshot.exists)
        plug.switch("legacy", LEGACY_REV + 1)
        saved = console.publication(LEGACY_REV + 1)
        self.assert_titles(saved, [(LEGACY_REV + 1, LEGACY_TITLE)])
        console.close()
        # Use a pre-contract snapshot and journal at the same published pin.
        # The console throttles snapshot saves, so install the image just read.
        (console.state / "scope-contract.json").unlink(missing_ok=True)
        for key in ("scopeMode", "contractGeneration"):
            saved[0]["plug"].pop(key)
        snapshot.write_text(json.dumps(saved[0]))
        journal = console.state / "observed.json"
        data = json.loads(journal.read_text())
        data.pop("source")
        journal.write_text(json.dumps(data))
        return console.state

    def interrupt_inventory(self, plug, inventory, state, label):
        plug.hold_typed_inventory = True
        start = len(plug.recorded_calls())
        console = self.console(plug, label, inventory=inventory, state=state)
        try:
            console.wait_for("typed inventory still waiting", lambda: any(
                call.method == "ontology.get" and call.scope == plug.scope(MAIN_ID) and call.error == "busy"
                for call in plug.recorded_calls()[start:]))
            self.assertEqual(console.get("/api/snapshot")[1]["items"], [])
            self.assertEqual(console.get("/api/snapshot")[1]["feed"], [])
            self.assertFalse(console.get("/api/health")[1]["ok"])
            self.assertFalse((state / "last-snapshot.json").exists())
            self.assertEqual(json.loads((state / "scope-contract.json").read_text())["mode"], "typed")
        finally:
            console.close()
            plug.hold_typed_inventory = False

    def test_legacy_edit_survives_two_interrupted_typed_startups(self):
        plug, inventory = self.peer()
        state = self.save_legacy_edit(plug, inventory)
        plug.cutover()
        for attempt in range(2):
            self.interrupt_inventory(plug, inventory, state, f"interrupted-{attempt}")
        recovered = self.console(plug, "recovered", inventory=inventory, state=state)
        self.assert_titles(recovered.publication(MARKED_REV), [(LEGACY_REV + 1, LEGACY_TITLE)])

    def test_native_typed_edit_survives_two_interrupted_startups(self):
        plug, inventory = self.peer(marked=True)
        warm = self.console(plug, "typed", inventory=inventory)
        warm.publication(MARKED_REV)
        plug.switch("marked", TYPED_EDIT_REV)
        self.assert_titles(warm.publication(TYPED_EDIT_REV), [(TYPED_EDIT_REV, TYPED_TITLE)])
        warm.close()
        for attempt in range(2):
            self.interrupt_inventory(plug, inventory, warm.state, f"interrupted-{attempt}")
        recovered = self.console(plug, "recovered", inventory=inventory, state=warm.state)
        self.assert_titles(recovered.publication(TYPED_EDIT_REV), [(TYPED_EDIT_REV, TYPED_TITLE)])

    def test_forced_legacy_refusal_preserves_journal_for_auto_restart(self):
        plug, inventory = self.peer()
        state = self.save_legacy_edit(plug, inventory)
        warm = self.console(plug, "forced-legacy", inventory=inventory, state=state, mode="legacy")
        warm.publication(LEGACY_REV + 1)
        plug.cutover()
        warm.wait_for("forced legacy has fenced the old state", lambda: (
            not (state / "last-snapshot.json").exists()
            and (warm.get("/api/status")[1]["plug"].get("error") or "").startswith("scope_mode_unknown:")))
        self.assertEqual(warm.get("/api/snapshot")[1]["items"], [])
        warm.close()
        self.interrupt_inventory(plug, inventory, state, "interrupted")
        recovered = self.console(plug, "recovered", inventory=inventory, state=state)
        self.assert_titles(recovered.publication(MARKED_REV), [(LEGACY_REV + 1, LEGACY_TITLE)])

    def test_failed_snapshot_save_keeps_source_journal_until_recovery(self):
        self.check_failed_cutover_save("publish-snapshot")

    def test_failed_observation_save_keeps_source_journal_until_recovery(self):
        self.check_failed_cutover_save("publish-observations")

    def check_failed_cutover_save(self, fault):
        plug, inventory = self.peer()
        state = self.save_legacy_edit(plug, inventory)
        plug.cutover()
        failed = self.console(plug, "failed-save", inventory=inventory, state=state, fault=fault)
        failed.wait_for("injected save failure", lambda: (
            f"synthetic retirement failure: {fault}" in failed.log.read_text()))
        journal_path = state / "observed.json"
        self.assertTrue(journal_path.exists(), "the source journal must survive a failed save")
        journal = json.loads(journal_path.read_text())
        self.assertIn(f'"project": "{LEGACY_PROJECT}"', json.dumps(journal))
        failed.close()
        self.interrupt_inventory(plug, inventory, state, "interrupted")
        recovered = self.console(plug, "recovered", inventory=inventory, state=state)
        self.assert_titles(recovered.publication(MARKED_REV), [(LEGACY_REV + 1, LEGACY_TITLE)])
        recovered.wait_for("qualified observations replace the legacy journal", lambda: any(
            event.get("project") == "project/" + MAIN_ID
            for event in json.loads(journal_path.read_text()).get("changes", [])))
        saved = json.loads((state / "last-snapshot.json").read_text())
        self.assertEqual(saved["plug"]["revision"], MARKED_REV)
        self.assertEqual([event["to"] for event in saved["feed"] if event.get("field") == "title"], [LEGACY_TITLE])

    def test_same_typed_restart_keeps_only_observations_at_qualified_pin(self):
        plug, inventory = self.peer(marked=True)
        warm = self.console(plug, "before-restart", inventory=inventory)
        warm.publication(MARKED_REV)
        plug.switch("marked", TYPED_EDIT_REV)
        self.assert_titles(warm.publication(TYPED_EDIT_REV), [(TYPED_EDIT_REV, TYPED_TITLE)])
        plug.switch("marked", ABANDONED_REV)
        self.assert_titles(warm.publication(ABANDONED_REV),
                           [(TYPED_EDIT_REV, TYPED_TITLE), (ABANDONED_REV, ABANDONED_TITLE)])
        warm.close()

        plug.switch("marked", TYPED_EDIT_REV, abandoned_branch=False)
        cold = self.console(plug, "after-restart", inventory=inventory, state=warm.state)
        self.assert_titles(cold.publication(TYPED_EDIT_REV), [(TYPED_EDIT_REV, TYPED_TITLE)])
        plug.switch("marked", ABANDONED_REV, abandoned_branch=False)
        self.assert_titles(cold.publication(ABANDONED_REV), [(TYPED_EDIT_REV, TYPED_TITLE)])
