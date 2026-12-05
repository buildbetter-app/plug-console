"""Regression tests for the public read schema and native adapter boundary."""
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


class ExportContractTests(unittest.TestCase):
    def setUp(self):
        self.state = Path(self.enterContext(tempfile.TemporaryDirectory()))
        spec = importlib.util.spec_from_file_location("export_test_server", Path(__file__).resolve().parents[1] / "server.py")
        self.server = importlib.util.module_from_spec(spec)
        with patch.dict(os.environ, {"PLUG_CONSOLE_STATE": str(self.state), "PLUG_CONSOLE_EXPORT_FIELDS": "{}"}):
            spec.loader.exec_module(self.server)
        self.adapter = self.server.adapter
        self.enterContext(patch.object(self.server, "rpc", side_effect=AssertionError("unexpected RPC")))

    def test_native_core_refs_and_read_commands_across_both_publications(self):
        marker = "unpublished-sentinel"
        native = {
            "type": "Incident", "id": "n-1", "name": "Native Incident", "slug": "native-i",
            "parent": {"id": "n-0", "opaque": marker}, "revision": 1,
            "fields": {"service": {"id": "svc-2", "alias": marker}, "undeclared": marker, "unapproved": marker},
            "metadata": {"private": marker}, "labels": ["milestone:m0"],
            "links": [{"kind": "scope", "to": {"id": "other", "private": marker},
                       "properties": {"home": False, "archived": True, "extra": marker},
                       "metadata": {"private": marker}, "targetKind": marker}],
        }
        ontology = {"types": {"Incident": {"fields": {
            "service": {"type": "node_ref", "target_types": ["Service", {"name": marker}]},
            "unapproved": {"type": "string", "default": marker},
        }}}}
        store = self.server.store
        store.loaded_once = True
        store.incarnation = "fixture"
        store.global_rev = 1
        store.projects = {"one": {"raw": [native], "ontology": ontology,
                                 "presenceOk": True, "presence": [{"sessionId": "s", "private": marker,
                                 "principal": {"id": "p", "private": marker}, "workingOn": [{"id": "n-1", "private": marker}]}]}}
        with patch.object(self.server, "_EXPORT_FIELD_POLICY", {"Incident": ["service", "undeclared"]}):
            store.rebuild()
            for raw in [store.snapshot, store.domain_graph, *(p.read_bytes() for p in self.state.iterdir())]:
                self.assertNotIn(marker.encode(), raw)
            snap = json.loads(store.snapshot)
            self.assertEqual(snap["items"][0]["links"], [{"kind": "scope", "to": "other"}])
            self.assertEqual(snap["projects"][0]["presence"], [{"sessionId": "s", "principal": {"id": "p"}, "workingOn": ["n-1"]}])
            self.assertNotIn("exportedFields", snap["items"][0])
            graph = json.loads(store.domain_graph)["@graph"]
            node = next(n for n in graph if n["@id"] == "plug://legacy/n-1")
            self.assertEqual(node["pl:typeKey"], "Incident")
            self.assertEqual(node["pl:name"], node["pl:title"])
            self.assertEqual(node["pl:title"], "Native Incident")
            self.assertEqual(node["pl:slug"], "native-i")
            self.assertEqual(node["pl:parent"], {"@id": "plug://legacy/n-0"})
            self.assertEqual(node["pl:fields"]["service"], {"@id": "plug://legacy/svc-2"})
            command_nodes = [n for n in graph if "pl:readCommand" in n]
            self.assertEqual(command_nodes, [node])
            self.assertEqual(node["pl:readCommand"], ["plug", "--project", "one", "--json", "get", "n-1"])
            self.assertTrue(any(n.get("pl:properties") == {"scope": node["pl:scope"], "home": False, "archived": True}
                                for n in graph))
            restored = self.server.Store()
            restored.rebuild()
            self.assertIn(node, json.loads(restored.domain_graph)["@graph"])

    def test_custom_values_require_local_approval_declaration_and_matching_shape(self):
        field_types = {
            "level": "enum", "target": "node_ref", "count": "integer", "amount": "number",
            "switch": "boolean", "labels_custom": "strings", "note": "string", "opaque": "json",
            "no_type": None,
        }
        decls = {"types": {"CaseSensitive": {"fields": {k: {"type": v} for k, v in field_types.items()}}}}
        policy = {"CaseSensitive": [*field_types, "missing"]}
        values = {"level": "red", "target": "svc", "count": 4, "amount": 2.3, "switch": False,
                  "labels_custom": ["a"], "note": "test", "opaque": "private", "no_type": "private", "missing": "private"}
        row = {"type": "CaseSensitive", "fields": values}
        self.assertEqual(self.adapter.export_fields(row, decls), {})
        with patch.object(self.server, "_EXPORT_FIELD_POLICY", policy):
            exported = self.adapter.export_fields(row, decls)
            self.assertEqual(exported, {
                "level": "red", "target": {"@id": "plug://legacy/svc"}, "count": 4, "amount": 2.3,
                "switch": False, "labels_custom": ["a"], "note": "test",
            })
            self.assertEqual(self.adapter.export_fields({**row, "type": "casesensitive"}, decls), {})
            bad = {"level": {"id": "bad"}, "target": {"id": {"nested": "bad"}}, "count": True, "amount": float("inf"),
                   "switch": 1, "labels_custom": [{"id": "bad"}], "note": ["bad"]}
            self.assertEqual(self.adapter.export_fields({**row, "fields": bad}, decls), {})
            for val in ({"id": "x", "private": "ignore"}, {"@id": "plug://legacy/x"}, "x"):
                self.assertEqual(self.adapter._safe_value(val, "node_ref"), {"@id": "plug://legacy/x"})
            disguised = {"id": "i", "project": "p", "type": "CaseSensitive", "exportedFields": bad}
            output = self.adapter.project_domain_graph({"items": [disguised], "projects": [{"name": "p", "ontology": decls}]})
            node = next(n for n in output["@graph"] if n["@id"] == "plug://legacy/i")
            self.assertFalse(set(bad).intersection(node["pl:fields"]))

    def test_legacy_image_rechecked_without_mutation(self):
        marker = "restored-private-data"
        unsafe = {
            "version": 1, "raw": marker, "plug": {"status": "stale", "unexpected": marker},
            "projects": [{"name": "p", "opaque": marker, "ontology": {"guard": marker},
                          "presence": [{"displayName": "C", "opaque": marker}]}],
            "items": [{"id": "i", "project": "p", "rawFields": {"memo": marker}, "fields": {"memo": marker},
                       "lastComment": {"time": "now", "who": "A", "metadata": marker},
                       "description": {"id": marker}, "labels": ["ok", {"private": marker}],
                       "links": [{"kind": "related", "to": {"id": "j", "extra": marker}, "metadata": marker}]}],
            "feed": [{"kind": "field", "field": "memo", "from": marker, "to": marker, "id": "i"}],
        }
        before = json.dumps(unsafe, sort_keys=True)
        self.assertNotIn(marker, json.dumps(self.adapter.redact_snapshot(unsafe)))
        self.assertNotIn(marker, json.dumps(self.adapter.project_domain_graph(unsafe)))
        self.assertEqual(before, json.dumps(unsafe, sort_keys=True))

    def test_native_core_is_distinct_from_custom_fields_with_the_same_name(self):
        store = self.server.store
        row = store.normalize({"id": "n", "fields": {"name": "private", "slug": "private"}}, "p", {}, {})
        self.assertEqual(row["title"], "n")
        self.assertIsNone(row.get("slug"))
        self.assertIsNone(row.get("name"))
        for value in (False, True):
            image = self.adapter.redact_snapshot({"discovery": {"running": value}})
            self.assertIs(image["discovery"]["running"], value)

    def test_read_command_requires_stored_scope_and_id(self):
        for scope, ident in [("", "x"), ("p", None), ("p", "-v"), ("--project", "x"), ("p", "bad\n")]:
            self.assertIsNone(self.adapter.read_command(scope, ident))
        self.assertEqual(self.adapter.read_command("alpha beta", "p-6"), ["plug", "--project", "alpha beta", "--json", "get", "p-6"])


if __name__ == "__main__":
    unittest.main()
