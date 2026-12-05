"""Only a current source version and a read target can identify an opaque relation."""
import json
import tempfile
import unittest
from unittest.mock import patch

from tests.test_cohort_liveness import VirtualClock
from tests.test_invariants import server


class CohortRelationshipTests(unittest.TestCase):
    source = "project/source"
    other = "project/target"

    def setUp(self):
        state = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(server, "STATE", state))
        self.adapter = server.TypedPlugAdapter()
        self.enterContext(patch.object(server, "adapter", self.adapter))
        self.store = server.Store()
        self.enterContext(patch.object(server, "store", self.store))
        self.store.incarnation = "inc"
        self.store.contract_mode = "typed"
        self.ontology = {"statuses": {"working": {"category": "started"}, "finished": {"category": "done"}}}
        self.scopes = {
            self.source: {"raw": [self.row("dep", parent={"exists": True}, links=[])],
                          "ontology": self.ontology, "blocked": {"dep": {"by": [], "hidden": 3}}},
            self.other: {"raw": [self.row("parent"), self.row("related"), self.row("active"),
                                 self.row("external"), self.row("done", status="finished")],
                         "ontology": self.ontology},
        }
        self.body = {"id": "dep", "revision": 7, "parent": {"id": "parent", "branch": 0},
                     "links": [{"kind": kind, "to": {"id": target}, **opts} for target, kind, opts in [
                         ("related", "related", {}), ("absent", "related", {}), ("active", "blocks", {}),
                         ("done", "blocks", {}), ("external", "blocks", {}), ("external", "waits-for",
                         {"targetKind": "external"}), ("external", "related", {"targetKind": "external"}),
                     ]] + [{"kind": "related", "to": {"id": "done", "branch": 1}}]}
        self.history = {}
        self.read_version()

    def row(self, ident, **data):
        return {"id": ident, "revision": 7, "status": "working", "type": "issue", **data}

    def read_version(self):
        wire = {"ref": {"id": "dep", "branch": 0}, "revision": 7, "body": self.body}
        with patch.object(server, "point_rpc", return_value=wire):
            self.history[server.history_key("dep", 7, self.source)] = server.read_history_entry(
                "dep", 7, self.source, "inc", 1, typed=True)

    def project(self):
        snap = {"plug": {"incarnation": "inc", "revision": 10, "authMode": self.store.hello.get("authMode", "anonymous")}}
        _, graph_rows = self.store._build_rows(snap, self.scopes, self.history, [])
        rows = self.adapter.redact_snapshot(snap)["items"]
        return tuple(next(row for row in image if row["id"] == "dep") for image in (rows, graph_rows))

    def test_scoped_query_omissions_resolve_from_current_version_and_other_read_scope(self):
        for dep in self.project():
            self.assertEqual(dep["parent"], "parent")
            self.assertEqual({(e["to"], e["kind"]) for e in dep["links"]},
                             {("related", "related"), ("active", "blocks"), ("external", "blocks"), ("done", "blocks")})
            self.assertEqual(dep["blockedBy"], ["active"])
            self.assertEqual(dep["blockedHidden"], 2)

    def test_reconstructed_blockers_interleave_with_wire_reasons_in_source_order(self):
        self.scopes[self.source]["raw"].extend([self.row("base"), self.row("last")])
        self.scopes[self.source]["blocked"]["dep"] = {"by": ["base", "last"], "hidden": 2}
        self.scopes[self.other]["raw"].append(self.row("between"))
        self.body["links"].append({"kind": "blocks", "to": {"id": "between"}})
        self.read_version()
        for dep in self.project():
            self.assertEqual(dep["blockedBy"], ["active", "base", "between", "last"])
            self.assertEqual(dep["blockedHidden"], 0)

    def test_absent_or_superseded_proof_preserves_hidden_counts(self):
        for modification in ("rev", "incarnation", "scope"):
            with self.subTest(modification):
                raw = self.scopes[self.source]["raw"][0]
                if modification == "rev":
                    raw["revision"] += 1
                elif modification == "incarnation":
                    next(iter(self.history.values()))["inc"] = "different"
                else:
                    self.scopes.pop(self.other)
                dep, _ = self.project()
                self.assertIsNone(dep["parent"])
                self.assertTrue(dep["parentExists"])
                self.assertEqual((dep["links"], dep["blockedBy"], dep["blockedHidden"]), ([], [], 3))
                raw["revision"] = 7
                next(iter(self.history.values()))["inc"] = "inc"

    def test_inherited_hidden_reason_names_only_the_same_pin_blocked_parent(self):
        # Plug prefers direct displayed reasons. A satisfied direct dependency
        # leaves the parent's blocking state as the child's sole reason.
        self.body["links"] = [{"kind": "blocks", "to": {"id": "done"}}]
        self.read_version()
        self.scopes[self.source]["blocked"]["dep"] = {"by": [], "hidden": 1}
        self.scopes[self.other]["blocked"] = {"parent": {"by": [], "hidden": 1}}
        for dep in self.project():
            self.assertEqual((dep["blockedBy"], dep["blockedHidden"]), (["parent"], 0))
        # An authorized point read may have silently omitted a direct link
        # to a denied node. Its absence cannot identify a hidden reason.
        self.store.hello["authMode"] = "token"
        self.assertEqual(self.project()[0]["blockedBy"], [])
        self.store.hello["authMode"] = "anonymous"
        self.scopes[self.other]["blocked"].clear()
        self.assertEqual(self.project()[0]["blockedBy"], [])
        self.scopes.pop(self.other)
        self.assertEqual(self.project()[0]["blockedHidden"], 1)

    def test_possible_direct_reason_prevents_inference_from_a_blocked_parent(self):
        self.scopes[self.source]["blocked"]["dep"] = {"by": [], "hidden": 1}
        self.scopes[self.other]["blocked"] = {"parent": {"by": [], "hidden": 1}}
        for link in ({"kind": "blocks", "to": {"id": "missing"}},
                     {"kind": "blocks", "to": {"id": "done"}, "targetKind": "external"},
                     {"kind": "blocks", "to": {"id": "done", "branch": 1}},
                     {"kind": "waits-for", "to": {"id": "active"}}):
            with self.subTest(link=link):
                self.body["links"] = [link]
                self.read_version()
                for dep in self.project():
                    self.assertEqual((dep["blockedBy"], dep["blockedHidden"]), ([], 1))
        self.body["links"] = []
        self.read_version()
        self.scopes[self.source]["raw"][0]["revision"] += 1
        self.assertEqual(self.project()[0]["blockedBy"], [])

    def test_malformed_or_nonlocal_point_parent_never_supplies_id(self):
        for parent in ({"exists": True, "id": "parent"}, {"branch": 1, "id": "parent"},
                       {"targetKind": "external", "id": "parent"}, {"key": "parent"}):
            with self.subTest(parent=parent):
                self.body["parent"] = parent
                self.read_version()
                dep, _ = self.project()
                self.assertIsNone(dep["parent"])

    def test_retained_legacy_hierarchy_edge_can_name_a_hidden_parent(self):
        del self.body["parent"]
        self.body["links"].append({"kind": "parent-child", "to": {"id": "parent"}})
        self.read_version()
        self.assertEqual(self.project()[0]["parent"], "parent")

    def test_opaque_point_parent_cannot_be_replaced_by_an_unrelated_edge(self):
        self.body["parent"] = {"exists": True}
        self.body["links"].append({"kind": "parent-child", "to": {"id": "parent"}})
        self.read_version()
        self.assertIsNone(self.project()[0]["parent"])

    def test_target_status_ambiguity_or_more_proved_causes_than_hidden_slots_stays_opaque(self):
        self.scopes["project/secondary"] = {
            "raw": [self.row("active")], "ontology": {"statuses": {"working": {"category": "completed"}}}}
        dep, _ = self.project()
        self.assertEqual((dep["blockedBy"], dep["blockedHidden"]), ([], 3))
        del self.scopes["project/secondary"]
        self.scopes[self.other]["raw"].append(self.row("extra"))
        self.body["links"].append({"kind": "blocks", "to": {"id": "extra"}})
        self.read_version()
        self.scopes[self.source]["blocked"]["dep"]["hidden"] = 1
        dep, _ = self.project()
        self.assertEqual((dep["blockedBy"], dep["blockedHidden"]), ([], 1))

    def test_last_link_proof_at_the_disk_flush_settles_without_another_poll(self):
        clock = VirtualClock()
        cache = self.store
        cache.global_rev = 8
        cache.loaded_once = True
        cache.error = None
        cache.last_ok_at = server.now_iso()
        cache.hist_incarnation = cache.incarnation
        cache.projects = self.scopes
        scope, ident = self.source, "dep"
        fillers = [self.row(f"filler-{i}") for i in range(28)]
        cache.projects[scope]["raw"] = [*fillers, self.row(ident, revision=8)]
        members = {key: list(records) for key, records in server.cohort_record_versions(self.scopes).items()}
        cache.link_transitions = [{"time": cache.last_ok_at, "before": 7, "after": 8,
                                   "oldMembers": members, "newMembers": members, "records": [[scope, ident, 7, 8]]}]
        self.body["links"] = []
        self.read_version()
        cache.hist.update(self.history)
        for row in cache.projects[scope]["raw"]:
            cache.hist_queue[(scope, row["id"])] = (row["revision"], scope, cache.incarnation)
        cache.queue_link_history(cache.projects)
        cache.rebuild()
        flush_times = []
        persist = cache.persist_hist

        def flush():
            if cache.hist_dirty:
                flush_times.append(clock.ms)
            persist()

        def point(_generation, _method, params, _scope, **kwargs):
            clock.sleep(1.04)
            record = params["ref"]["id"]
            rev = 8 if record == ident else 7
            links = [{"kind": "related", "to": {"id": "related"}}] if record == ident else []
            return {"ref": {"id": record}, "revision": rev, "body": {"id": record, "revision": rev, "links": links}}

        with patch.object(server, "point_rpc", side_effect=point), patch.object(cache, "persist_hist", flush), \
                patch.object(server, "time", clock):
            clock.run(45_000, history=server.history_loop)
        self.assertEqual(flush_times, [30720])
        self.assertFalse(cache.hist_queue)
        self.assertFalse(cache.link_transitions)
        events = [e for e in json.loads(cache.snapshot)["feed"] if e["kind"] == "link"]
        self.assertEqual([(e["op"], e["to"]) for e in events], [("added", "related")])
        self.assertNotIn("linkTransitions", server.load_json("observed.json", {}))

    def test_query_properties_do_not_cross_between_indistinguishable_link_domains(self):
        local = {"kind": "related", "to": {"id": "related"}}
        self.body["links"] = [local, {**local, "targetKind": "external"}]
        event = {"id": "dep", "project": self.source, "to": "related", "linkKind": "related"}
        self.assertTrue(server.legacy_replay_link_state(event, self.body))
        self.read_version()
        self.ontology["edge_kinds"] = {"related": {"properties": {"note": {"type": "string"}}}}
        self.scopes[self.source]["raw"][0]["links"] = [
            {**local, "properties": {"note": value}} for value in ("external note", "local note")]
        _, graph_row = self.project()
        self.assertEqual([(link["to"], link.get("properties", {})) for link in graph_row["links"]],
                         [("related", {})])

    def test_old_empty_cache_cannot_confirm_that_a_historical_link_was_absent(self):
        key = server.history_key("dep", 7, self.source)
        self.history[key] = {"inc": "inc", "localLinks": []}
        self.assertIsNone(server.retained_local_links(self.history, self.source, "dep", 7, "inc"))
        self.body["links"] = []
        self.read_version()
        self.assertEqual(server.retained_local_links(self.history, self.source, "dep", 7, "inc"), [])

    def test_restart_refreshes_old_subtracted_proofs_without_discarding_comments(self):
        key = server.history_key("dep", 7, self.source)
        old = {"v": server.HIST_FORMAT, "inc": "inc", "localLinks": [["related", "related"]], "localParent": "parent",
               "unresolvedBlockerRefs": [], "comments": [{"text": "keep"}]}
        server.save_json("history.json", {"incarnation": "inc", "entries": {key: old}})
        restored = server.Store()
        restored.incarnation = "inc"
        restored.queue_link_history(self.scopes)
        self.assertIsNone(server.retained_local_links(restored.hist, self.source, "dep", 7, "inc"))
        self.assertEqual(restored.hist[key]["comments"], old["comments"])
        self.assertIn((self.source, "dep"), restored.hist_queue)
        self.history = restored.hist
        for dep in self.project():
            self.assertEqual([(link["to"], link["kind"]) for link in dep["links"]], [("related", "related")])

    def test_existing_history_cache_upgrades_only_sources_missing_required_evidence(self):
        self.store.hist = self.history.copy()
        key = server.history_key("dep", 7, self.source)
        self.store.hist[key] = {"inc": "inc", "localLinks": []}
        for target in self.scopes[self.other]["raw"]:
            self.store.hist[server.history_key(target["id"], 7, self.other)] = {
                "inc": "inc", "localLinks": [], "ambiguousLinks": []}
        self.store.queue_link_history(self.scopes)
        self.assertEqual(self.store.hist_queue, {(self.source, "dep"): (7, self.source, "inc")})
        self.store.hist_queue.clear()
        self.store.hist[key] = self.history[key]
        self.store.queue_link_history(self.scopes)
        self.assertFalse(self.store.hist_queue)
