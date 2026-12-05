import json
import unittest

from graph import PL_CONTEXT, legacy_domain_graph, public_ontology


class LegacyGraphTests(unittest.TestCase):
    def setUp(self):
        self.snapshot = {
            "version": 7,
            "generatedAt": "2026-11-28T00:00:00Z",
            "me": "alice",
            "plug": {"incarnation": "inc-1", "revision": 42, "status": "stale", "lastOkAt": "2026-11-28T00:00:00Z", "error": "unreachable"},
            "projects": [{
                "name": "ops", "count": 1, "head": 42,
                "statuses": {"open": {"category": "active"}, "closed": {"category": "done", "outcome": "success"}},
                "ontology": {
                    "statuses": {"open": {"category": "active"}},
                    "types": {"incident": {"fields": {"severity": {"type": "enum", "values": ["low", "high"]}}}},
                    "workflows": {"engineering": {"statuses": ["open"], "transitions": [{"to": "closed", "guards": ["permission"]}]}},
                },
            }],
            "items": [{
                "id": "pl-1", "project": "ops", "type": "issue", "title": "Investigate alert",
                "status": "open", "category": "active", "cls": "todo", "priority": 2,
                "revision": 41, "labels": ["milestone:M1"], "links": [{"to": "pl-2", "kind": "blocks"}],
                "blockedBy": [{"id": "pl-2"}], "blockedHidden": 3, "parent": None,
            }],
            "feed": [
                {"kind": "created", "id": "pl-1", "project": "ops", "time": "2026-11-28T00:00:00Z"},
                {"kind": "status", "id": "pl-1", "project": "ops", "time": "2026-11-28T00:01:00Z",
                 "from": "open", "to": "blocked", "field": "status", "observed": True, "who": "agent-1"},
            ],
        }

    def test_context_and_stable_project_identity(self):
        first = legacy_domain_graph(self.snapshot)
        second = legacy_domain_graph(self.snapshot)
        self.assertEqual(first["@context"], PL_CONTEXT)
        self.assertEqual(first, second)
        project = next(n for n in first["@graph"] if n["@type"] == "pl:Project")
        self.assertTrue(project["@id"].startswith("plug://legacy/project/"))
        self.assertEqual(project["pl:name"], "ops")
        self.assertEqual(first["pl:freshness"]["status"], "stale")
        self.assertEqual(first["pl:freshness"]["error"], "unreachable")

    def test_item_scope_and_edge_resources(self):
        graph = legacy_domain_graph(self.snapshot)["@graph"]
        item = next(n for n in graph if n.get("@id") == "plug://legacy/pl-1")
        project = next(n for n in graph if n.get("@type") == "pl:Project")
        self.assertEqual(item["pl:scope"], {"@id": project["@id"]})
        edges = [n for n in graph if n.get("@type") == "pl:Edge"]
        self.assertGreaterEqual(len(edges), 3)
        scope = next(e for e in edges if e["pl:relation"] == "scope")
        self.assertEqual(scope["pl:properties"]["home"], True)
        self.assertTrue(any(e["pl:derived"] and e.get("pl:source") == "bead.blocked" for e in edges))
        self.assertEqual(item["pl:blockedHidden"], 3)
        self.assertEqual(item["pl:fields"]["blockedHidden"], 3)

    def test_ontology_types_fields_and_workflow_are_nodes(self):
        graph = legacy_domain_graph(self.snapshot)["@graph"]
        self.assertTrue(any(n.get("@type") == "pl:NodeType" and n.get("pl:name") == "incident" for n in graph))
        field = next(n for n in graph if n.get("@type") == "pl:Field")
        self.assertEqual(field["pl:datatype"], "enum")
        self.assertEqual(field["pl:values"], ["low", "high"])
        transition = next(n for n in graph if n.get("@type") == "pl:Transition")
        self.assertEqual(transition["pl:to"], "closed")

    def test_feed_and_milestone_rollups_are_typed_nodes(self):
        graph = legacy_domain_graph(self.snapshot)["@graph"]
        changes = [n for n in graph if n.get("@type") == "pl:Change"]
        self.assertEqual(len(changes), 2)
        status_change = next(n for n in changes if n.get("pl:kind") == "status")
        self.assertEqual(status_change["pl:from"], "open")
        self.assertEqual(status_change["pl:to"], "blocked")
        self.assertEqual(status_change["pl:field"], "status")
        self.assertEqual(status_change["pl:who"], "agent-1")
        self.assertEqual(status_change["pl:fields"]["nodeId"], {"@id": "plug://legacy/pl-1"})
        milestone = next(n for n in graph if n.get("@type") == "pl:Milestone")
        self.assertEqual(milestone["pl:title"], "M1")
        self.assertTrue(any(n.get("pl:relation") == "milestoneMembership" for n in graph))

    def test_project_label_is_metadata(self):
        renamed = json.loads(json.dumps(self.snapshot))
        renamed["projects"][0]["name"] = "Operations"
        renamed["items"][0]["project"] = "Operations"
        old = next(n for n in legacy_domain_graph(self.snapshot)["@graph"] if n.get("@type") == "pl:Project")
        new = next(n for n in legacy_domain_graph(renamed)["@graph"] if n.get("@type") == "pl:Project")
        self.assertNotEqual(old["@id"], new["@id"])
        self.assertEqual(old["pl:slug"], "ops")
        self.assertEqual(new["pl:slug"], "operations")

    def test_public_ontology_retains_typed_declarations_and_excludes_private_data(self):
        private = {"private-guard-payload": "must-never-leave"}
        source = {
            "gate_kinds": {"deploy": private},
            "statuses": {"open": {"category": "active", "outcome": private, "guards": [private]}},
            "types": {"incident": {
                "workflow": "engineering", "ready_eligible": False, "degraded": True,
                "fields": {
                    "severity": {"type": "enum", "required": True, "values": ["high", private, 1],
                                 "default": private, "owner": "private-owner"},
                    "service": {"type": "node_ref", "target_types": ["Service", private], "label": "Service"},
                },
            }},
            "workflows": {"engineering": {
                "initial": "open", "statuses": ["open", private], "archived": False,
                "slots": {"reopen": "open", "claim": private, "customSlot": "private-slot"},
                "transitions": [{"from": ["open", private], "to": "closed", "guards": [private]}],
            }},
        }
        statuses = {"open": {"category": "started", "archived": False},
                    "old": {"category": private, "outcome": private, "archived": private}}
        snapshot = {"projects": [{"name": "ops", "statuses": statuses, "ontology": source}]}
        before = json.dumps(snapshot)
        compact = public_ontology(source)
        graph = legacy_domain_graph(snapshot)["@graph"]
        self.assertEqual(json.dumps(snapshot), before)
        self.assertEqual(public_ontology(compact), compact)
        for projection in (compact, graph):
            for excluded in ("pl:sourceDocument", "guards", "private", "must-never-leave", "gate_kinds"):
                self.assertNotIn(excluded, json.dumps(projection))
        nodes = {(node["@type"], node.get("pl:name")): node for node in graph}
        self.assertEqual(nodes["pl:Ontology", None]["pl:source"], "legacy.ontology.get")
        status = nodes["pl:Status", "open"]
        self.assertEqual(status["pl:category"], "started")
        self.assertFalse(status["pl:archived"])
        self.assertNotIn("pl:outcome", status)
        node_type = nodes["pl:NodeType", "incident"]
        self.assertFalse(node_type["pl:readyEligible"])
        self.assertTrue(node_type["pl:degraded"])
        self.assertEqual(nodes["pl:Field", "severity"]["pl:values"], ["high"])
        self.assertTrue(nodes["pl:Field", "severity"]["pl:required"])
        self.assertEqual(nodes["pl:Field", "service"]["pl:targetTypes"], ["Service"])
        self.assertEqual(nodes["pl:Field", "service"]["pl:label"], "Service")
        workflow = nodes["pl:Workflow", "engineering"]
        self.assertEqual(node_type["pl:workflow"], {"@id": workflow["@id"]})
        self.assertEqual(workflow["pl:slots"], {"reopen": "open"})
        self.assertEqual(workflow["pl:statuses"], [{"@id": status["@id"]}])
        transition = nodes["pl:Transition", None]
        self.assertEqual(transition["pl:from"], ["open"])
        self.assertEqual(transition["pl:to"], "closed")

    def test_ontology_ids_encode_exact_keys_and_references_resolve_in_their_scope(self):
        keys = ("in-review", "in_review", "in review", "In Review", "review", " review ",
                "p/q", "p%2Fq", "", "empty", "!", ".", "..", "!.")
        document = {
            "statuses": {key: {"category": "active"} for key in keys},
            "types": {key: {"workflow": key, "fields": {f: {"type": "string"} for f in keys}} for key in keys},
            "workflows": {key: {"statuses": [key]} for key in keys},
        }
        snapshot = {"projects": [{"name": scope, "ontology": document} for scope in ("ops", "release")]}
        graph = legacy_domain_graph(snapshot)["@graph"]
        by_id = {node["@id"]: node for node in graph}
        self.assertEqual(len(by_id), len(graph))
        for ontology in (node for node in graph if node["@type"] == "pl:Ontology"):
            statuses = {ref["@id"] for ref in ontology["pl:statuses"]}
            workflows = {ref["@id"] for ref in ontology["pl:workflows"]}
            for type_ref in ontology["pl:nodeTypes"]:
                node_type = by_id[type_ref["@id"]]
                self.assertEqual(node_type["pl:ontology"], {"@id": ontology["@id"]})
                workflow_id = node_type["pl:workflow"]["@id"]
                self.assertIn(workflow_id, workflows)
                workflow = by_id[workflow_id]
                self.assertEqual(workflow["pl:name"], node_type["pl:name"])
                status_id = workflow["pl:statuses"][0]["@id"]
                self.assertIn(status_id, statuses)
                self.assertEqual(by_id[status_id]["pl:name"], node_type["pl:name"])
                for field_ref in node_type["pl:fields"]:
                    self.assertEqual(by_id[field_ref["@id"]]["pl:nodeType"], type_ref)


if __name__ == "__main__":
    unittest.main()
