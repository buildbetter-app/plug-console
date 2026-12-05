"""Exercise legacy feed continuity against an isolated synthetic cutover."""

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import tempfile
import unittest

from tests.test_feed_bridge import ABANDONED_REV, LEGACY_TITLE, RevertiblePlug
from tests.test_marked_server import ConsoleProcess, ISSUE_ID, LEGACY_PROJECT, LEGACY_REV, MARKED_REV, MAIN_ID


REOPEN_REV = LEGACY_REV + 1
CLOSE_REASON = "Synthetic prior close"


class ContinuityPlug(RevertiblePlug):
    def __init__(self, *, closed=False):
        super().__init__(scope_names={MAIN_ID: "Synthetic scope"})
        self.closed = closed
        self.closed_at = (datetime.now(timezone.utc) - timedelta(minutes=10)).isoformat().replace("+00:00", "Z")
        self.replacement_title = None

    def ontology(self, main):
        ontology = super().ontology(main)
        ontology["statuses"]["closed"] = {"category": "completed", "outcome": "success"}
        ontology["workflows"]["work"]["statuses"] += ["closed"]
        return ontology

    def records(self, revision):
        rows = super().records(revision)
        # A marked history.get at a retained pin still sees the legacy version.
        if revision == REOPEN_REV and not self.closed:
            title = self.replacement_title or LEGACY_TITLE
            return [{**row, "name": title, "fields": {**row["fields"], "title": title}}
                    if row["id"] == ISSUE_ID else row for row in rows]
        if revision < REOPEN_REV and self.closed:
            return [{**row, "status": "closed", "closedAt": self.closed_at, "closeReason": CLOSE_REASON}
                    if row["id"] == ISSUE_ID else row for row in rows]
        if revision >= MARKED_REV and not self.closed and not self.abandoned_branch:
            title = self.replacement_title or LEGACY_TITLE
            return [{**row, "name": title, "fields": {**row["fields"], "title": title}}
                    if row["id"] == ISSUE_ID else row for row in rows]
        return rows


class FeedCutoverContinuityTests(unittest.TestCase):
    def setUp(self):
        self.temp = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def peer(self, **kwargs):
        plug = ContinuityPlug(**kwargs)
        self.addCleanup(plug.close)
        return plug

    def console(self, plug, name, **kwargs):
        directory = self.temp / name
        directory.mkdir()
        inventory = [{**plug.scope(MAIN_ID), "name": LEGACY_PROJECT}]
        console = ConsoleProcess(directory, plug, inventory=inventory, **kwargs)
        self.addCleanup(console.close)
        return console

    def occurrences(self, publication, kind, *, field=None):
        snap, graph = publication
        snapshot_events = [event for event in snap["feed"] if
                           event.get("id") == ISSUE_ID and event["kind"] == kind and event.get("field") == field]
        graph_events = [node for node in graph["@graph"] if node["@type"] == "pl:Change"
                        and node.get("pl:sourceEvent", {}).get("id") == ISSUE_ID
                        and node["pl:kind"] == kind and node.get("pl:field") == field]
        keys = ("id", "project", "kind", "revision", "time", "field", "from", "to", "text")
        self.assertEqual([[node["pl:sourceEvent"].get(key) for key in keys] for node in graph_events],
                         [[event.get(key) for key in keys] for event in snapshot_events])
        for event in [*snapshot_events, *(node["pl:sourceEvent"] for node in graph_events)]:
            self.assertFalse(event.keys() & {"_previousRevision", "_sourceRevision", "_legacyReplayOrder"})
        return snapshot_events, graph_events

    def await_replay(self, console, revision, *, occurrence=None):
        console.publication(revision)

        def completed():
            journal = json.loads((console.state / "observed.json").read_text())
            if "replay" in journal:
                return None
            publication = console.publication(revision)
            if occurrence and not any(event["id"] == ISSUE_ID and occurrence(event)
                                      for event in publication[0]["feed"]):
                return None
            return publication

        return console.wait_for("published legacy feed replay", completed)

    def save_lagging_legacy_edit(self, plug):
        warm = self.console(plug, "before")
        warm.publication(LEGACY_REV)
        snapshot = warm.state / "last-snapshot.json"
        warm.wait_for("saved r20 snapshot", snapshot.exists)
        plug.switch("legacy", REOPEN_REV)
        edited = warm.publication(REOPEN_REV)
        self.assertEqual([event["to"] for event in self.occurrences(edited, "field", field="title")[0]], [LEGACY_TITLE])
        journal = json.loads((warm.state / "observed.json").read_text())
        self.assertTrue(any(event.get("to") == LEGACY_TITLE and event["revision"] == REOPEN_REV
                            for event in journal["changes"]))
        self.assertEqual(json.loads(snapshot.read_text())["plug"]["revision"], LEGACY_REV)
        warm.close()
        return warm.state

    def test_cold_cutover_replays_qualified_edit_newer_than_saved_snapshot(self):
        plug = self.peer()
        state = self.save_lagging_legacy_edit(plug)
        plug.switch("marked", MARKED_REV, abandoned_branch=False)
        cold = self.console(plug, "after", state=state)
        marked = self.await_replay(cold, MARKED_REV, occurrence=lambda event: event.get("to") == LEGACY_TITLE)
        row = next(row for row in marked[0]["items"] if row["id"] == ISSUE_ID)
        self.assertEqual(row["title"], LEGACY_TITLE)
        self.assertEqual([(event["revision"], event["to"]) for event in self.occurrences(marked, "field", field="title")[0]],
                         [(REOPEN_REV, LEGACY_TITLE)])

    def test_lagging_journal_cannot_replay_edit_from_different_history_at_same_revision(self):
        plug = self.peer()
        state = self.save_lagging_legacy_edit(plug)
        plug.replacement_title = "Synthetic replacement branch edit"
        plug.switch("marked", ABANDONED_REV, abandoned_branch=False)
        cold = self.console(plug, "after", state=state)
        marked = self.await_replay(cold, ABANDONED_REV)
        self.assertEqual(self.occurrences(marked, "field", field="title")[0], [])

    def test_cold_cutover_checks_exact_history_for_lagging_pre_upgrade_journal(self):
        plug = self.peer()
        state = self.save_lagging_legacy_edit(plug)
        self.replace_journal_with_old_format(state)
        plug.switch("marked", MARKED_REV, abandoned_branch=False)
        cold = self.console(plug, "after", state=state)
        marked = self.await_replay(cold, MARKED_REV, occurrence=lambda event: event.get("to") == LEGACY_TITLE)
        self.assertEqual([(event["revision"], event["to"]) for event in self.occurrences(marked, "field", field="title")[0]],
                         [(REOPEN_REV, LEGACY_TITLE)])

    def assert_reopened_close(self, publication, stamp):
        closes, _ = self.occurrences(publication, "closed")
        self.assertEqual([(event["revision"], event["time"], event["text"]) for event in closes],
                         [(LEGACY_REV, stamp, CLOSE_REASON)])
        reopens, _ = self.occurrences(publication, "status")
        self.assertEqual([(event["revision"], event["from"], event["to"]) for event in reopens],
                         [(REOPEN_REV, "closed", "open")])

    def observe_legacy_reopen(self, plug, warm):
        closed = warm.publication(LEGACY_REV)
        _, closed_nodes = self.occurrences(closed, "closed")
        self.assertEqual(len(closed_nodes), 1)
        plug.switch("legacy", REOPEN_REV)
        reopened = warm.publication(REOPEN_REV)
        closes, nodes = self.occurrences(reopened, "closed")
        self.assertEqual([(event.get("revision"), event["time"], event["text"]) for event in closes],
                         [(None, plug.closed_at, CLOSE_REASON)])
        self.assertEqual([node["@id"] for node in nodes], [node["@id"] for node in closed_nodes])
        return reopened

    def test_warm_cutover_keeps_first_seen_close_after_reopen_server_3(self):
        plug = self.peer(closed=True)
        warm = self.console(plug, "warm")
        reopened = self.observe_legacy_reopen(plug, warm)
        plug.cutover()
        self.assert_reopened_close(warm.publication(MARKED_REV, after=reopened[0]["version"]), plug.closed_at)

    def test_cold_cutover_keeps_closure_and_newer_reopen_from_the_saved_journal(self):
        plug = self.peer(closed=True)
        warm = self.console(plug, "before")
        self.observe_legacy_reopen(plug, warm)
        warm.close()
        state = warm.state
        self.assertEqual(json.loads((state / "last-snapshot.json").read_text())["plug"]["revision"], LEGACY_REV)
        plug.cutover()
        cold = self.console(plug, "after", state=state)
        replayed = self.await_replay(cold, MARKED_REV, occurrence=lambda event: event["kind"] == "status")
        self.assert_reopened_close(replayed, plug.closed_at)

    def test_cold_cutover_recovers_close_from_a_pre_upgrade_unpinned_journal(self):
        plug = self.peer(closed=True)
        warm = self.console(plug, "before")
        reopened = self.observe_legacy_reopen(plug, warm)
        warm.close()
        # Model state already written by a prior release after its throttled
        # snapshot save. Strip the journal envelope and observation provenance.
        state = warm.state
        (state / "last-snapshot.json").write_text(json.dumps(reopened[0]))
        self.replace_journal_with_old_format(state)
        plug.cutover()
        cold = self.console(plug, "after", state=state)
        replayed = self.await_replay(cold, MARKED_REV, occurrence=lambda event: event["kind"] == "closed")
        self.assert_reopened_close(replayed, plug.closed_at)

    @staticmethod
    def replace_journal_with_old_format(state):
        journal_path = state / "observed.json"
        journal = json.loads(journal_path.read_text())
        changes = [{key: value for key, value in event.items() if not key.startswith("_")}
                   for event in journal["changes"]]
        journal_path.write_text(json.dumps({"incarnation": journal["incarnation"], "changes": changes}))


if __name__ == "__main__":
    unittest.main()
