"""Change feed contracts, exercised entirely from synthetic inputs and state."""

from datetime import datetime, timedelta, timezone
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


ONTOLOGY = {
    "types": {"incident": {"fields": {
        "severity": {"type": "enum", "label": "Impact severity", "values": ["low", "critical"]},
        "service": {"type": "node_ref", "label": "Affected service"},
        "count": {"type": "integer"},
        "note": {"type": "string"},
        "internal": {"type": "string"},
    }}},
    "statuses": {"open": {"category": "unstarted"}, "closed": {"category": "completed"}},
}
EXPORT_FIELDS = {"incident": ["severity", "service", "count", "note"]}


def observed_status(record_id, project, revision, at, before="open", after="closed", cls="done"):
    return {
        "id": record_id, "project": project, "revision": revision, "time": at,
        "kind": "status", "from": before, "to": after, "toClass": cls,
    }


class FeedHistoryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        state = tempfile.TemporaryDirectory(prefix="plug-console-feed-")
        cls.addClassCleanup(state.cleanup)
        with patch.dict(os.environ, {"PLUG_CONSOLE_STATE": state.name, "PLUG_CONSOLE_EXPORT_FIELDS": "{}"}):
            path = Path(__file__).resolve().parents[1] / "server.py"
            spec = importlib.util.spec_from_file_location("plug_console_test_feed_history", path)
            cls.server = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(cls.server)

    def setUp(self):
        self.store = self.server.Store()
        self.store.incarnation = "fixture"
        now = datetime.now(timezone.utc).replace(microsecond=0)
        self.first, self.reopened, self.second = (
            self.server.iso(now - timedelta(hours=h)) for h in (3, 2, 1)
        )

    def graph_nodes(self, feed):
        snapshot = {"projects": [{"name": "west"}], "items": [], "feed": feed}
        return self.server.project_domain_graph(snapshot)["@graph"]

    def test_retention_keeps_newest_instants_at_the_800_event_boundary(self):
        second = self.first.removesuffix("Z")
        times = [self.first, second + ".000100Z", second + ".000101Z"] + [self.second] * 798
        rows = [{"id": str(i), "project": "west", "createdAt": stamp}
                for i, stamp in enumerate(times)]
        feed = self.store.build_feed(rows)
        self.assertEqual(len(feed), 800)
        self.assertEqual([event["id"] for event in feed[-2:]], ["2", "1"])

    def test_last_comment_and_activity_agree_with_the_newest_feed_comment(self):
        later = self.first.removesuffix("Z") + ".000101Z"
        raw = {"id": "a", "project": "west", "revision": 12}
        key = self.server.history_key("a", 12, "west")
        self.store.hist[key] = {"inc": self.store.incarnation, "comments": [
            {"time": self.first, "body": "earlier"}, {"time": later, "body": "later"},
        ]}
        row = self.store.normalize(raw, "west", {}, {})
        newest = self.store.build_feed([row])[0]
        self.assertEqual(row["lastActivity"], later)
        self.assertEqual(row["lastComment"]["time"], newest["time"])
        self.assertEqual(row["lastComment"]["text"], "later")

    def test_reopen_then_close_preserves_the_earlier_transition(self):
        self.store.observed = [
            observed_status("a", "west", 10, self.first),
            observed_status("a", "west", 11, self.reopened, "closed", "open", "todo"),
            observed_status("a", "west", 12, self.second),
        ]
        current = {"id": "a", "project": "west", "revision": 12, "cls": "done",
                   "closedAt": self.second, "closeReason": "shipped"}
        feed = self.store.build_feed([current])
        closes = [event for event in feed if event["kind"] == "closed"]
        self.assertEqual([event["time"] for event in closes], [self.second, self.first])
        self.assertEqual([event["observed"] for event in closes], [False, True])
        self.assertEqual(closes[0]["text"], "shipped")
        self.assertEqual([event["to"] for event in feed if event["kind"] == "status"], ["open"])

    def test_reopen_retains_first_seen_closed_from_record_or_history(self):
        for source in ["record", "history"]:
            with self.subTest(source=source):
                self.store.observed.clear()
                self.store.hist.clear()
                old = {"id": "a", "type": "incident", "status": "closed", "revision": 10}
                canonical = {"closedAt": self.first, "closeReason": "earlier closure"}
                if source == "record":
                    old.update(canonical)
                else:
                    self.store.hist["a@10"] = {"inc": self.store.incarnation, **canonical}
                reopened = {"id": "a", "type": "incident", "status": "open", "revision": 11}
                with patch.object(self.server, "save_json"):
                    self.store.diff("west", [old], [reopened], ONTOLOGY)
                self.store.hist.clear()  # Reopen retires the old pin.
                feed = self.store.build_feed([{**reopened, "project": "west", "cls": "todo"}])
                self.assertEqual([(e["time"], e["text"]) for e in feed if e["kind"] == "closed"],
                                 [(self.first, "earlier closure")])
                self.assertEqual([(e["from"], e["to"]) for e in feed if e["kind"] == "status"],
                                 [("closed", "open")])

    def test_an_older_observation_without_native_time_cannot_replace_a_new_closure(self):
        self.store.observed = [observed_status("a", "west", 10, self.first)]
        current = {"id": "a", "project": "west", "revision": 12, "cls": "done", "closedAt": self.second}
        feed = self.store.build_feed([current])
        self.assertEqual([(e["time"], e["observed"]) for e in feed if e["kind"] == "closed"],
                         [(self.second, False), (self.first, True)])

    def test_equal_native_timestamps_do_not_merge_distinct_terminal_revisions(self):
        self.store.observed = [
            {**observed_status("a", "west", 10, self.first), "closedAt": self.first, "closeReason": "first close"},
            observed_status("a", "west", 11, self.reopened, "closed", "open", "todo"),
            {**observed_status("a", "west", 12, self.second), "closedAt": self.first, "closeReason": "second close"},
        ]
        before = self.store.build_feed([])
        old_ids = {n["@id"] for n in self.graph_nodes(before) if n.get("pl:kind") == "closed"}
        self.assertEqual(len(old_ids), 2)
        for current_pin in (12, 13):
            with self.subTest(current_pin=current_pin):
                latest = {"id": "a", "project": "west", "revision": current_pin, "cls": "done",
                          "closedAt": self.first, "closeReason": "latest reason"}
                after = self.store.build_feed([latest])
                closed = [(e["revision"], e["time"], e["text"]) for e in after if e["kind"] == "closed"]
                self.assertCountEqual(closed, [(10, self.first, "first close"), (12, self.first, "latest reason")])
                self.assertEqual({n["@id"] for n in self.graph_nodes(after) if n.get("pl:kind") == "closed"}, old_ids)

    def test_backfilled_transition_keeps_its_observed_change_id(self):
        self.store.observed = [observed_status("a", "west", 10, self.second)]
        current = {"id": "a", "project": "west", "revision": 10, "cls": "done"}
        before = self.store.build_feed([current])
        self.assertEqual([(e["time"], e["observed"]) for e in before], [(self.second, True)])
        old_id, = [n["@id"] for n in self.graph_nodes(before) if n["@type"] == "pl:Change"]
        for same_pin in [True, False]:
            with self.subTest(same_pin=same_pin):
                # Even if the current record has since changed, the original
                # pin's cached close time can establish transition identity.
                history = {} if same_pin else {"a@10": {"closedAt": self.first, "inc": "fixture"}}
                enriched = {**current, "revision": 10 if same_pin else 12,
                            "closedAt": self.first, "closeReason": "verified"}
                after = self.store.build_feed([enriched], history=history)
                self.assertEqual([(e["time"], e["text"], e["observed"]) for e in after],
                                 [(self.first, "verified", False)])
                new_id, = [n["@id"] for n in self.graph_nodes(after) if n["@type"] == "pl:Change"]
                self.assertEqual(new_id, old_id)

    def test_both_equal_time_closures_survive_two_reopens_and_restart(self):
        common = {"id": "a", "type": "incident"}
        records = [
            {**common, "revision": 9, "status": "open"},
            {**common, "revision": 10, "status": "closed"},
            {**common, "revision": 11, "status": "open"},
            {**common, "revision": 12, "status": "closed"},
            {**common, "revision": 13, "status": "open"},
        ]
        reasons = {10: "first close", 12: "second close"}
        with tempfile.TemporaryDirectory() as state, patch.object(self.server, "STATE", state):
            store = self.server.Store()
            store.incarnation = "fixture"
            for previous, current in zip(records, records[1:]):
                pin = previous["revision"]
                if pin in reasons:
                    store.hist[f"a@{pin}"] = {"inc": "fixture", "closedAt": self.first, "closeReason": reasons[pin]}
                store.diff("west", [previous], [current], ONTOLOGY)
                store.hist.clear()
            restarted = self.server.Store()
            feed = restarted.build_feed([{**records[-1], "project": "west", "cls": "todo"}])
        closes = [(e["revision"], e["time"], e["text"], e["observed"]) for e in feed if e["kind"] == "closed"]
        self.assertCountEqual(closes, [(10, self.first, "first close", False), (12, self.first, "second close", False)])
        self.assertCountEqual([e["revision"] for e in feed if e["kind"] == "status" and e["to"] == "open"], [11, 13])
        close_ids = {n["@id"] for n in self.graph_nodes(feed) if n.get("pl:kind") == "closed"}
        self.assertEqual(len(close_ids), 2)

    def test_same_record_id_in_two_scopes_is_not_deduplicated(self):
        self.store.observed = [observed_status("shared", project, 10, self.first) for project in ("west", "east")]
        current = [{"id": "shared", "project": project, "revision": 10, "cls": "todo"} for project in ("west", "east")]
        closes = [e for e in self.store.build_feed(current) if e["kind"] == "closed"]
        self.assertCountEqual([(e["project"], e["id"]) for e in closes], [("west", "shared"), ("east", "shared")])

    def test_generic_typed_field_observations_follow_current_policy(self):
        common = {"id": "i-1", "type": "incident", "status": "open"}
        old = {**common, "revision": 10, "fields": {
            "severity": "low", "service": {"id": "svc-2"}, "count": 1, "note": "previous", "internal": "secret",
        }}
        new = {**common, "revision": 11, "fields": {
            "severity": "critical", "service": {"id": "svc-1", "private": "extra"}, "count": 0, "internal": "new secret",
        }}
        with patch.object(self.server, "_EXPORT_FIELD_POLICY", EXPORT_FIELDS), patch.object(self.server, "save_json"):
            self.store.diff("west", [old], [new], ONTOLOGY)
            self.assertCountEqual([e["field"] for e in self.store.observed], ["severity", "service", "count", "note"])
            self.assertEqual({e["field"]: e["fieldType"] for e in self.store.observed},
                             {"severity": "enum", "service": "node_ref", "count": "integer", "note": "string"})
            feed = self.store.build_feed([])
        fields = {e["field"]: (e["fieldLabel"], e["from"], e["to"]) for e in feed}
        self.assertEqual(fields, {
            "severity": ("Impact severity", "low", "critical"),
            "service": ("Affected service", {"@id": "plug://legacy/svc-2"}, {"@id": "plug://legacy/svc-1"}),
            "count": ("Count", 1, 0), "note": ("Note", "previous", None),
        })
        self.assertTrue(all(e["nodeType"] == "incident" for e in feed))
        self.assertEqual(self.store.build_feed([]), [])  # Policy was revoked after collection.

    def test_unapproved_event_fields_are_not_public(self):
        event = {
            "id": "i-1", "project": "west", "nodeType": "incident", "kind": "field",
            "field": "secret", "fieldType": "string", "fieldLabel": "Secret", "from": "a", "to": "b",
            "metadata": {"internal": True}, "raw": {"token": "do-not-export"},
        }
        self.assertIsNone(self.server.public_feed_event(event))
        public = self.server.public_feed_event({**event, "kind": "status", "field": "status"})
        self.assertEqual(public["field"], "status")
        self.assertNotIn("metadata", public)
        self.assertNotIn("raw", public)
        self.assertNotIn("token", json.dumps(public))

    def test_saved_custom_event_needs_a_declared_datatype(self):
        legacy = {"id": "i-1", "project": "west", "nodeType": "incident", "kind": "field",
                  "field": "severity", "fieldLabel": "Impact severity", "from": "low", "to": "critical"}
        with patch.object(self.server, "_EXPORT_FIELD_POLICY", EXPORT_FIELDS):
            self.assertIsNone(self.server.public_feed_event(legacy))
            self.assertIsNotNone(self.server.public_feed_event({**legacy, "fieldType": "enum"}))

    def test_projected_change_id_and_scope_edge_are_stable_when_events_are_prepended(self):
        change = {"id": "i-1", "project": "west", "kind": "field", "nodeType": "incident", "field": "severity", "fieldType": "enum",
                  "fieldLabel": "Impact severity", "from": "low", "to": "critical", "time": self.first, "revision": 7}
        later = {"id": "other", "project": "west", "kind": "created", "time": self.second}
        with patch.object(self.server, "_EXPORT_FIELD_POLICY", EXPORT_FIELDS):
            first = self.graph_nodes([change])
            second = self.graph_nodes([later, change])
        published, = [n for n in first if n["@type"] == "pl:Change"]
        same, = [n for n in second if n["@type"] == "pl:Change" and n.get("pl:field") == "severity"]
        self.assertEqual(published["@id"], same["@id"])
        self.assertEqual(published["pl:fieldLabel"], "Impact severity")
        self.assertEqual(published["pl:fields"]["fieldLabel"], "Impact severity")
        edge, = [n for n in first if n["@type"] == "pl:Edge" and n.get("pl:relation") == "scope"]
        self.assertEqual(edge["pl:from"]["@id"], published["@id"])
        project_id, = [n["@id"] for n in first if n["@type"] == "pl:Project" and n.get("pl:name") == "west"]
        self.assertEqual(edge["pl:to"]["@id"], project_id)
        self.assertEqual(edge["pl:source"], "legacy.event")


if __name__ == "__main__":
    unittest.main()
