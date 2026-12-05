"""Small, dependency-free checks for the console's hard-won invariants.

These tests deliberately exercise the read boundary and normalization seams
instead of the browser presentation.  Browser parity tests own the latter.
"""

from __future__ import annotations

import gzip
import importlib.util
import io
import json
import os
import tempfile
import unittest
from unittest.mock import Mock, patch


def load_server():
    state = tempfile.mkdtemp(prefix="plug-console-test-")
    os.environ["PLUG_CONSOLE_STATE"] = state
    spec = importlib.util.spec_from_file_location("plug_console_server_test", "server.py")
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


server = load_server()


class ReadOnlyBoundaryTests(unittest.TestCase):
    def test_write_method_is_refused_before_transport(self):
        with self.assertRaises(PermissionError):
            server.rpc("bead.close", {"id": {"id": "x"}})

    def test_allowlist_contains_only_the_read_surface(self):
        self.assertEqual(
            server.READ_METHODS,
            {
                "server.hello",
                "node.capabilities",
                "view.run",
                "history.query",
                "history.get",
                "bead.blocked",
                "bead.get",
                "ontology.get",
                "presence.list",
            },
        )

    def test_loopback_is_allowed_and_non_loopback_requires_identity(self):
        self.assertEqual(server.client_allowed("127.0.0.1"), (True, "loopback"))
        with patch.object(server, "ALLOW_LOGINS", set()):
            self.assertEqual(server.client_allowed("100.64.0.7"), (False, None))

    def test_tailnet_admission_checks_the_caller_login(self):
        with patch.object(server, "ALLOW_LOGINS", {"owner@example.test"}), \
             patch.object(server, "tailscale_login", side_effect=["owner@example.test", "other@example.test", None]):
            self.assertEqual(server.client_allowed("100.64.0.7"), (True, "owner@example.test"))
            self.assertEqual(server.client_allowed("100.64.0.8"), (False, "other@example.test"))
            self.assertEqual(server.client_allowed("100.64.0.9"), (False, None))


class NormalizationTests(unittest.TestCase):
    def setUp(self):
        self.store = server.Store()
        self.store.incarnation = "fixture-inc"

    def test_effective_blockers_are_preserved_as_current_edges(self):
        raw = {
            "id": "incident-1",
            "revision": 4,
            "status": "open",
            "fields": {"title": "Waiting"},
            "links": [],
        }
        item = self.store.normalize(
            raw,
            "fixture",
            {"statuses": {"open": {"category": "started"}}},
            {"incident-1": {"by": ["incident-2"], "hidden": 0}},
        )
        self.assertEqual(item["blockedBy"], ["incident-2"])
        self.assertEqual(item["cls"], "working")

    def test_unknown_statuses_do_not_become_done(self):
        self.assertEqual(server.status_class({}, "vendor-new-state"), "todo")

    def test_legacy_done_status_outcome_can_classify_cancellation(self):
        statuses = {"closed": {"category": "done", "outcome": "failure"}}
        self.assertEqual(server.status_class(statuses, "closed"), "canceled")

    def test_blocker_read_is_not_skipped_for_linkless_records(self):
        # Effective waits-for and inherited blockers are graph facts, so a
        # record with no local links still requires the authoritative read.
        pin = {"incarnation": "fixture", "revision": 7}
        with patch.object(server, "rpc", return_value={"asOf": pin, "items": []}) as rpc:
            self.assertEqual(server.fetch_blocked("fixture", pin), {})
        rpc.assert_called_once_with("bead.blocked", {"limit": 1000}, project="fixture")


class FreshnessTests(unittest.TestCase):
    def test_initial_store_does_not_claim_live(self):
        store = server.Store()
        self.assertIn(store.plug_status()["status"], {"starting", "down"})

    def test_error_after_success_is_stale(self):
        store = server.Store()
        store.loaded_once = True
        store.last_ok_at = server.now_iso()
        store.error = "fixture outage"
        self.assertEqual(store.plug_status()["status"], "stale")


class ProjectionSchemaTests(unittest.TestCase):
    def test_project_presence_retains_session_identity_known_empty_and_unavailable(self):
        checked = "2026-11-29T00:00:00Z"
        sessions = [
            {"displayName": "Cody", "principal": {"id": "agent-a", "metadata": "private-principal"},
             "sessionId": "s1", "metadata": "private-session",
             "workingOn": [{"id": "n-9", "metadata": "private-ref"}, "n-3"]},
            {"principal": {"id": "agent-b"}, "sessionId": "s2", "workingOn": []},
            {"sessionId": "s3"},
        ]
        rows = [
            {"name": "busy", "presenceOk": True, "presenceAt": checked, "presence": sessions},
            {"name": "quiet", "presenceOk": True, "presenceAt": checked, "presence": []},
            {"name": "unavailable", "presenceOk": False, "presenceAt": checked, "presence": sessions},
            {"name": "unchecked"},
        ]
        with patch.object(server, "rpc", side_effect=AssertionError("presence projection tried to poll")):
            projected = server.project_domain_graph({"projects": rows, "plug": {"status": "live"}})["@graph"]
        nodes = {n["pl:name"]: n for n in projected if n["@type"] == "pl:Project"}
        expected = [
            {"title": "Cody", "workingOn": ["n-9", "n-3"]},
            {"title": "agent-b", "workingOn": []},
            {"title": "s3", "workingOn": []},
        ]
        for name, ok, presence, at in [
            ("busy", True, expected, checked), ("quiet", True, [], checked),
            ("unavailable", False, [], checked), ("unchecked", False, [], None),
        ]:
            values = {"presenceOk": ok, "presence": presence, "presenceAt": at}
            self.assertEqual({k: nodes[name]["pl:" + k] for k in values}, values)
            self.assertEqual({k: nodes[name]["pl:fields"][k] for k in values}, values)
        baseline = server.legacy_domain_graph({"projects": rows})["@graph"]
        self.assertEqual({n["pl:name"]: n["@id"] for n in baseline if n["@type"] == "pl:Project"},
                         {name: n["@id"] for name, n in nodes.items()})
        fields = next(n["pl:fields"] for n in projected if n.get("pl:name") == "Project"
                      and n.get("pl:source") == "legacy.adapter")
        self.assertEqual([fields[k]["pl:datatype"] for k in ("presence", "presenceOk", "presenceAt")],
                         ["json", "boolean", "timestamp"])

    def test_stale_or_restored_snapshot_cannot_advertise_live_sessions(self):
        row = {"name": "was-busy", "presenceOk": True, "presenceAt": "2026-11-29T00:00:00Z",
               "presence": [{"sessionId": "old"}]}
        for plug in ({}, {"status": "stale"}, {"status": "down"}, {"status": "live", "restored": True}):
            with self.subTest(plug=plug):
                graph = server.project_domain_graph({"projects": [row], "plug": plug})["@graph"]
                project = next(n for n in graph if n["@type"] == "pl:Project")
                self.assertEqual(project["pl:presence"], [])
                self.assertFalse(project["pl:presenceOk"])
                self.assertEqual(project["pl:presenceAt"], row["presenceAt"])

    def test_cached_rows_preserve_default_ready_eligibility(self):
        snapshot = {"items": [
            {"id": "legacy", "cls": "todo"}, {"id": "modern", "cls": "todo", "readyEligible": False},
        ]}
        image = server.project_domain_graph(snapshot)["@graph"]
        records = {n["pl:fields"]["id"]: n for n in image if n["@type"] == "pl:Issue"}
        for key, expected in [("legacy", True), ("modern", False)]:
            self.assertIs(records[key]["pl:readyEligible"], expected)
            self.assertIs(records[key]["pl:fields"]["readyEligible"], expected)
        self.assertNotIn("readyEligible", snapshot["items"][0])

    def test_declared_edges_survive_publication_without_opaque_link_metadata(self):
        store = server.Store()
        store.projects["work"] = {"raw": [
            {"id": "a", "parent": {"id": "b"}},
            {"id": "b", "links": [
                {"kind": "parent-child", "to": {"id": "a"}, "properties": {"weight": 4}},
                {"kind": "parent-child", "to": {"id": "a"}, "properties": {"weight": 7},
                 "targetKind": "bead", "metadata": {"gate": "all", "also_blocks": True}},
            ]},
        ]}
        store.rebuild()
        graph = json.loads(store.domain_graph)["@graph"]
        edges = [e for e in graph if e["@type"] == "pl:Edge"]
        family = [e for e in edges if e["pl:kind"] == "parent-child"]
        work = next(n["@id"] for n in graph if n["@type"] == "pl:Project")
        self.assertEqual(len(family), 3)
        self.assertEqual(len({e["@id"] for e in family}), 3)
        for edge in family:
            self.assertEqual(edge["pl:from"], {"@id": "plug://legacy/b"})
            self.assertEqual(edge["pl:to"], {"@id": "plug://legacy/a"})
            self.assertEqual(edge["pl:properties"], {"scope": {"@id": work}})
        scopes = [e for e in edges if e["pl:kind"] == "scope"]
        self.assertEqual([e["pl:properties"] for e in scopes], [{"home": True}, {"home": True}])
        self.assertTrue(all(e["pl:derived"] for e in scopes))
        snapshot = json.loads(store.snapshot)
        parent = next(item for item in snapshot["items"] if item["id"] == "b")
        self.assertEqual(parent["links"], [{"to": "a", "kind": "parent-child"}] * 2)
        cached = server.project_domain_graph(snapshot)["@graph"]
        self.assertEqual(edges, [e for e in cached if e["@type"] == "pl:Edge"])

    def test_colliding_reified_edges_have_distinct_ids_independent_of_record_order(self):
        child = {"id": "child", "parent": "parent", "project": "scope"}
        parent = {"id": "parent", "project": "scope", "links": [
            {"kind": "parent-child", "to": "child", "properties": {"label": "direct"}},
            {"kind": "related", "to": "child", "properties": {"label": "peer"}},
        ]}
        explicit_edges = server.legacy_domain_graph({"items": [parent]})["@graph"]
        explicit = next(e["@id"] for e in explicit_edges if e.get("pl:kind") == "parent-child")
        expected = {e["@id"] for e in explicit_edges if e["@type"] == "pl:Edge"}
        for items in ([child, parent], [parent, child]):
            with self.subTest(first=items[0]["id"]):
                graph = server.project_domain_graph({"items": items})["@graph"]
                edges = [e for e in graph if e["@type"] == "pl:Edge"]
                ids = {e["@id"] for e in edges}
                self.assertEqual(len(edges), 5)
                self.assertEqual(len(ids), 5)
                self.assertTrue(expected.issubset(ids))
                family = [e["@id"] for e in edges if e["pl:kind"] == "parent-child"]
                self.assertEqual(family, [explicit if record is parent else explicit + "/2" for record in items])

    def test_explicit_memberships_keep_source_order_and_properties_beside_legacy_home(self):
        project = {"name": "workspace"}
        image = server.project_domain_graph({"projects": [project]})["@graph"]
        home = next(n["@id"] for n in image if n["@type"] == "pl:Project")
        item = {"id": "n", "project": "workspace", "links": [
            {"kind": "scope", "to": "other", "properties": {"home": False, "archived": True, "rank": 2}},
            {"kind": "scope", "to": home, "properties": {"home": True, "rank": 1}},
        ]}
        memberships = [n for n in server.project_domain_graph({"projects": [project], "items": [item]})["@graph"]
                       if n.get("pl:relation") == "scope"]
        self.assertEqual([m["pl:to"]["@id"] for m in memberships], [home, "plug://legacy/other", home])
        self.assertEqual([(m["pl:derived"], m["pl:properties"]) for m in memberships], [
            (True, {"home": True}),
            (False, {"home": False, "archived": True, "scope": {"@id": home}}),
            (False, {"home": True, "scope": {"@id": home}}),
        ])
        self.assertEqual(len({m["@id"] for m in memberships}), 3)

    def test_published_empty_graph_declares_nullable_fields_per_source_type(self):
        store = server.Store()
        store.rebuild()
        image = json.loads(gzip.decompress(store.domain_graph_gz))
        self.assertEqual(image, json.loads(store.domain_graph))
        declarations = {
            node["pl:name"]: node["pl:fields"] for node in image["@graph"]
            if node["@type"] == "pl:NodeType" and node.get("pl:source") == "legacy.adapter"
        }
        for source_type in ("Issue", "Gate"):
            self.assertEqual(declarations[source_type]["dueAt"]["pl:datatype"], "timestamp")
            self.assertIn("priority", declarations[source_type])
        self.assertIn("actor", declarations["Change"])
        self.assertNotIn("actor", declarations["Project"])
        self.assertIn("recordCount", declarations["Project"])
        self.assertIn("labels", declarations["Milestone"])
        self.assertNotIn("priority", declarations["Milestone"])
        self.assertFalse(any(node["@type"] in {"pl:Project", "pl:Issue"} for node in image["@graph"]))

    def test_projection_declarations_and_scoped_plug_ontology_remain_distinct(self):
        ontology = {"types": {"incident": {"fields": {"severity": {"type": "enum"}}}}}
        graph = server.project_domain_graph({"projects": [{"name": "east", "ontology": ontology}]})["@graph"]
        plug_type = next(node for node in graph if node["@type"] == "pl:NodeType" and "pl:ontology" in node)
        plug_fields = [node for node in graph if node.get("pl:nodeType") == {"@id": plug_type["@id"]}]
        self.assertEqual([field["pl:name"] for field in plug_fields], ["severity"])
        projection = next(node for node in graph if node["@type"] == "pl:NodeType"
                          and node.get("pl:source") == "legacy.adapter" and node["pl:name"] == "Incident")
        self.assertTrue(projection["pl:derived"])
        self.assertIn("blockedHidden", projection["pl:fields"])
        self.assertNotIn("severity", projection["pl:fields"])
        self.assertNotIn("pl:sourceDocument", next(node for node in graph if node["@type"] == "pl:Ontology"))


class AdapterTests(unittest.TestCase):
    def test_legacy_selectors_preserve_caller_input_and_presence_wire_shape(self):
        original = {"_meta": {"trace": 1}, "cursor": "page"}
        with patch.object(server._opener, "open", side_effect=lambda *_a, **_k: io.BytesIO(b'{"result":{}}')) as transport:
            server.rpc("history.query", original, project="alpha")
            server.rpc("presence.list", {}, project="alpha")
            server.rpc("server.hello", {})
        params = [json.loads(call.args[0].data)["params"] for call in transport.call_args_list]
        self.assertEqual(params, [
            {"_meta": {"trace": 1, "project": "alpha"}, "cursor": "page"},
            {"_meta": {"project": "alpha"}, "project": "alpha"},
            {},
        ])
        self.assertEqual(original, {"_meta": {"trace": 1}, "cursor": "page"})
        self.assertEqual(server.adapter.default_scope({"defaultProject": "alpha"}), "alpha")
        self.assertTrue(server.adapter.keep_empty_scope("alpha", {"defaultProject": "alpha"}))
        self.assertFalse(server.adapter.keep_empty_scope("beta", {"defaultProject": "alpha"}))

    def test_selected_adapter_drives_a_poll_discovery_and_published_graph(self):
        class EndLoop(BaseException):
            pass

        hello = {"defaultScope": {"type": "team", "id": "t-42"}}
        native = {"id": "n-9", "revision": 1, "homeId": "t-42", "slug": "alert-nine"}
        calls = []
        store = server.Store()
        store.last_persist = server.time.time()

        def read(request, **_kwargs):
            body = json.loads(request.data)
            method, params = body["method"], body["params"]
            calls.append((method, params))
            results = {
                "server.hello": hello,
                "view.run": {"asOf": {"incarnation": "test", "revision": 1}, "items": [{"revision": 1}]},
                "ontology.get": {"document": {}},
                "history.query": {"asOf": {"incarnation": "test", "revision": 1},
                                  "items": [native]},
                "bead.blocked": {"asOf": {"incarnation": "test", "revision": 1}, "items": []},
                "presence.list": {"presence": []},
            }
            return io.BytesIO(json.dumps({"result": results[method]}).encode())

        class TeamAdapter(server.LegacyPlugAdapter):
            def scoped_params(self, method, params, scope):
                return {**params, "_meta": {"scope": {"type": "team", "id": scope}}} if scope else params

            def default_scope(self, hello):
                return (hello.get("defaultScope") or {}).get("id")

            def record_scope(self, raw, selected):
                return raw["homeId"]

            def read_command(self, scope, record_id):
                return ["plug", "--scope", "team/" + scope, "--json", "get", record_id]

            def project_domain_graph(self, snapshot):
                return {"@graph": [
                    {"@id": "plug://fixture/" + item["id"], "pl:slug": item["slug"],
                     "pl:readCommand": self.read_command(item["project"], item["id"])}
                    for item in snapshot["items"]
                ]}

            def discover_scopes(self, current):
                current.known.add("t-99")

        adapter = Mock(spec=server.LegacyPlugAdapter, wraps=TeamAdapter())
        with patch.object(server, "adapter", adapter), patch.object(server, "store", store), \
             patch.object(server, "negotiate_scope", side_effect=lambda mode: (server.rpc("server.hello", {}), "legacy")), \
             patch.object(server._opener, "open", side_effect=read), \
             patch.object(server, "save_json"), patch.object(server.time, "sleep", side_effect=EndLoop):
            with self.assertRaises(PermissionError):
                server.rpc("bead.close", {}, project="t-42")
            adapter.scoped_params.assert_not_called()
            with self.assertRaises(EndLoop):
                server.poll_loop()
            self.assertEqual(store.known, {"t-42"})
            self.assertEqual(store.plug_status()["defaultProject"], "t-42")
            self.assertEqual(json.loads(store.domain_graph), {"@graph": [{
                "@id": "plug://fixture/n-9", "pl:slug": "alert-nine",
                "pl:readCommand": ["plug", "--scope", "team/t-42", "--json", "get", "n-9"],
            }]})
            adapter.record_core.assert_any_call(native, "t-42")
            adapter.record_scope.assert_any_call(native, "t-42")
            self.assertEqual(adapter.graph_item.call_args.args[1], native)
            self.assertEqual(adapter.graph_project.call_args.args[0]["name"], "t-42")
            adapter.redact_snapshot.assert_called()
            count = len(calls)
            with self.assertRaises(EndLoop):
                server.discovery_loop()
            adapter.discover_scopes.assert_called_once_with(store)
            self.assertEqual(store.known, {"t-42", "t-99"})
            self.assertEqual(len(calls), count)
        self.assertEqual(calls[0], ("server.hello", {}))
        self.assertEqual({method for method, _ in calls[1:]},
                         {"view.run", "ontology.get", "history.query", "bead.blocked", "presence.list"})
        for _, params in calls[1:]:
            self.assertEqual(params["_meta"], {"scope": hello["defaultScope"]})
            self.assertNotIn("project", params)

    def test_legacy_discovery_preserves_budget_negative_cache_and_busy_stop(self):
        store = server.Store()
        store.known = {"known"}
        store.negative = {"negative": server.time.time()}
        store.global_rev = 1
        with patch.object(server, "ontology_seeds", return_value=(set(), None)), \
             patch.object(server, "DISCOVER_PASEO", True), \
             patch.object(server, "paseo_names", return_value={"known", "negative", "a", "b", "c"}), \
             patch.object(server, "DISCOVERY_BUDGET", 2), patch.object(server.time, "sleep"), \
             patch.object(server, "head_probe", side_effect=[
                 ({}, 1, True), server.PlugError("busy", "try later", True),
             ]) as probe:
            server.adapter.discover_scopes(store)
        self.assertEqual([call.args[0] for call in probe.call_args_list], ["a", "b"])
        self.assertEqual(store.known, {"known", "a"})
        self.assertEqual(set(store.negative), {"negative"})
        self.assertEqual(store.global_rev, 1)
        self.assertEqual(store.discovery["probed"], 1)
        self.assertEqual(store.discovery["remaining"], 2)


if __name__ == "__main__":
    unittest.main()
