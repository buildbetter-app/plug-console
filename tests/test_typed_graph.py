import copy
import json
import unittest
from unittest.mock import patch

import server
import graph as domain_graph
from graph import public_ontology, scope_selector, typed_record_uri


ALPHA = "portfolio/alpha"
BETA = "portfolio/beta"
EMPTY = "portfolio/empty"
SCOPE_A = "plug:///alpha"
SCOPE_B = "plug:///beta"

ONTOLOGY = {
    "types": {"initiative": {}, "issue": {}},
    "scope_types": {"portfolio": {"node_type": "initiative", "active": {"status_categories": ["active"]}}},
    "scope_relations": {"roster": {
        "directed": True, "edge_kind": "belongs-to", "source_types": ["issue"],
        "target_scope_types": ["portfolio"],
        "membership": {"active": {"min": 0, "max": 2}, "allow_nested_scopes": False,
                       "predicates": [{"property": "role", "equals": "lead", "min": 1, "max": 1}],
                       "overlay": {"mode": "from_predicate", "property": "role", "equals": "lead"}},
    }},
    "edge_kinds": {"belongs-to": {"properties": {"role": {"type": "enum", "values": ["lead", "other"]}}}},
}
DEPLOYMENT_ONTOLOGY = {
    "types": {"project": {}, "issue": {}, "gate": {}},
    "scope_types": {"project": {"node_type": "project", "active": {"status_categories": ["active"]}}},
    "scope_relations": {"in_project": {
        "directed": True, "edge_kind": "belongs_to", "source_types": ["issue", "gate"],
        "target_scope_types": ["project"],
        "membership": {
            "active": {"min": 1, "max": 1}, "allow_nested_scopes": False,
            "predicates": [{"property": "primary", "equals": True, "min": 1, "max": 1}],
            "overlay": {"mode": "from_predicate", "property": "primary", "equals": True},
        },
    }},
    "edge_kinds": {"belongs_to": {"properties": {"primary": {"type": "boolean"}}}},
}


class TypedGraphTests(unittest.TestCase):
    def setUp(self):
        self.adapter = server.TypedPlugAdapter()
        adapter = patch.object(server, "adapter", self.adapter)
        adapter.start()
        self.addCleanup(adapter.stop)

    def project(self, name, **fields):
        return {"name": name, "ontology": ONTOLOGY, **fields}

    def item(self, record, scope, **fields):
        return {"id": record, "type": "issue", "project": scope, "title": record, **fields}

    def graph(self, *, items, projects=None, feed=None, plug=None):
        return self.adapter.project_domain_graph({
            "projects": projects if projects is not None else [self.project(ALPHA), self.project(BETA)],
            "items": items, "feed": feed or [], "plug": plug or {"status": "live"},
        })

    def test_selector_envelopes_and_authorized_empty_scopes(self):
        selector = {"type": "portfolio", "id": "provider/scope/one"}
        key = "portfolio/provider/scope/one"
        self.assertEqual(scope_selector(key), selector)
        self.assertEqual(self.adapter.default_scope({"defaultScope": selector}), key)
        self.assertIsNone(self.adapter.default_scope({"defaultScope": {**selector, "extra": True}}))
        self.assertIsNone(self.adapter.default_scope({"defaultScope": {"type": "portfolio/extra", "id": "one"}}))
        self.assertIsNone(self.adapter.default_scope({"defaultProject": "old"}))
        supplied = {"project": "old", "_meta": {"project": "old", "scope": {"type": "wrong", "id": "id"},
                                                "agent": "fixture"}, "limit": 2}
        for method in ("history.query", "history.get", "bead.blocked", "bead.get",
                       "ontology.get", "view.run", "presence.list"):
            with self.subTest(method=method):
                self.assertEqual(self.adapter.scoped_params(method, supplied, key),
                                 {"_meta": {"scope": selector, "agent": "fixture"}, "limit": 2})
        self.assertEqual(supplied["project"], "old")
        self.assertEqual(self.adapter.scoped_params("server.hello", supplied, key), {})
        self.assertEqual(self.adapter.scoped_params("node.capabilities", supplied, key), {})
        self.assertEqual(self.adapter.scoped_params("view.run", {}, None), {})
        self.assertTrue(self.adapter.keep_empty_scope(EMPTY, {}))
        with self.assertRaises(server.PlugError):
            self.adapter.scoped_params("bead.get", {}, "bad.type/id")

    def test_only_the_inventory_probe_can_send_bare_ontology_get(self):
        for method in ("history.query", "bead.blocked", "ontology.get", "presence.list"):
            with self.assertRaisesRegex(server.PlugError, "scope_selector_required"):
                self.adapter.scoped_params(method, {}, None)
        with patch.object(server._read_context, "inventory_probe", True, create=True):
            self.assertEqual(self.adapter.scoped_params("ontology.get", {"_meta": {"agent": "other"}}, None), {})
            with self.assertRaisesRegex(server.PlugError, "scope_selector_required"):
                self.adapter.scoped_params("presence.list", {}, None)

    def test_canonical_identity_and_opaque_ids(self):
        self.assertEqual(typed_record_uri("item ?#@+"), "plug:///item%20%3F%23@+")
        self.assertEqual(typed_record_uri("workflow/item/1"), "urn:plug-console:typed:record:workflow%2Fitem%2F1")
        self.assertNotEqual(typed_record_uri("workflow/item/1"), typed_record_uri("workflow%2Fitem%2F1"))
        self.assertEqual(self.adapter.scope_uri(ALPHA), self.adapter.record_uri({"id": "alpha"}, BETA))
        self.assertEqual(self.adapter.record_scope({"project": "historical-name"}, ALPHA), ALPHA)
        self.assertEqual(self.adapter.read_command(ALPHA, "workflow/item/1"),
                         ["plug", "--scope", ALPHA, "--json", "get", "workflow/item/1"])
        self.assertEqual(self.adapter.read_command(ALPHA, "-ref")[-2:], ["--", "-ref"])
        self.assertEqual(json.loads(self.adapter.read_command(ALPHA, "plug:///literal")[-1]), {"id": "plug:///literal"})

    def test_scope_graph_and_declarations_survive_rename(self):
        private = {"metadata": "PRIVATE"}
        raw = copy.deepcopy(ONTOLOGY)
        raw["edge_kinds"]["belongs-to"]["properties"]["role"]["default"] = private
        raw["scope_relations"]["roster"]["indexes"] = [private]
        raw["scope_types"]["portfolio"]["owner"] = private
        compact = public_ontology(raw)
        self.assertEqual(public_ontology(compact), compact)
        self.assertNotIn("PRIVATE", json.dumps(compact))
        self.assertEqual(compact["scope_relations"]["roster"]["membership"]["overlay"]["equals"], "lead")
        self.assertEqual(compact["edge_kinds"]["belongs-to"]["properties"]["role"]["values"], ["lead", "other"])
        legacy = server.LegacyPlugAdapter().project_domain_graph({"projects": [{"name": "old", "ontology": raw}]})
        legacy_ontology = next(node for node in legacy["@graph"] if node["@type"] == "pl:Ontology")
        self.assertNotIn("pl:scopeRelations", legacy_ontology)

        for display in ("Original", "Renamed"):
            graph = self.graph(items=[], projects=[{"name": ALPHA, "displayName": display,
                                                    "aliases": ["old-name", {"private": "PRIVATE"}, "old-name"],
                                                    "ontology": raw}])
            by_id = {node["@id"]: node for node in graph["@graph"]}
            scope = by_id[SCOPE_A]
            self.assertEqual(scope["@type"], "pl:Initiative")
            self.assertEqual(scope["pl:scopeType"], "portfolio")
            self.assertEqual(scope["pl:scopeKey"], ALPHA)
            self.assertEqual(scope["pl:legacyNames"], ["old-name"])
            self.assertEqual(scope["pl:name"], display)
            self.assertEqual(scope["pl:recordCount"], 0)
            ontology = by_id[scope["pl:ontology"]["@id"]]
            self.assertEqual(ontology["pl:scopeTypes"], compact["scope_types"])
            self.assertEqual(ontology["pl:scopeRelations"], compact["scope_relations"])
            kind = by_id[ontology["pl:edgeKinds"][0]["@id"]]
            self.assertEqual(kind["pl:name"], "belongs-to")
            self.assertNotIn("PRIVATE", json.dumps(graph))

    def test_shared_member_has_separate_blocker_contexts_and_no_home(self):
        rows = [
            self.item("shared", ALPHA, blockedBy=["visible-blocker"], blockedHidden=0),
            self.item("shared", BETA, blockedBy=["missing-blocker"], blockedHidden=1),
            self.item("visible-blocker", BETA),
            self.item("visible-child", ALPHA, blockedBy=["visible-blocker"]),
            self.item("missing-blocker", "retained-name"),
        ]
        graph = self.graph(items=rows)
        by_id = {node["@id"]: node for node in graph["@graph"]}
        self.assertEqual(len(by_id), len(graph["@graph"]))
        item = by_id["plug:///shared"]
        self.assertEqual(item["pl:scopes"], [{"@id": SCOPE_A}, {"@id": SCOPE_B}])
        self.assertNotIn("pl:homeScope", item)
        self.assertNotIn("pl:ontology", item)
        self.assertEqual(item["pl:blockedBy"], [{"@id": "plug:///visible-blocker"}])
        self.assertEqual(item["pl:scopedFacts"][SCOPE_A]["blockedBy"], [{"@id": "plug:///visible-blocker"}])
        self.assertEqual(item["pl:scopedFacts"][SCOPE_B]["blockedBy"], [])
        self.assertEqual(item["pl:scopedFacts"][SCOPE_B]["blockedHidden"], 2)
        self.assertNotIn("missing-blocker", json.dumps(graph))
        edges = [node for node in by_id.values() if node["@type"] == "pl:Edge"]
        memberships = [node for node in edges if node["pl:from"] == {"@id": item["@id"]}]
        self.assertEqual({node["pl:to"]["@id"] for node in memberships}, {SCOPE_A, SCOPE_B})
        for edge in memberships:
            self.assertTrue(edge["pl:membership"])
            self.assertEqual((edge["pl:relation"], edge["pl:kind"]), ("roster", "belongs-to"))
            self.assertEqual(edge["pl:properties"], {})
        blocked = [edge for edge in edges if edge["pl:source"] == "bead.blocked"]
        self.assertCountEqual([edge["pl:to"] for edge in blocked],
                              [{"@id": "plug:///shared"}, {"@id": "plug:///visible-child"}])

    def test_cohort_admission_requires_origin_membership_and_freezes_the_union(self):
        members = {ALPHA: {"source", "local"}, BETA: {"other"}, EMPTY: set()}
        admission = domain_graph.CohortAdmission(members)
        self.assertTrue(admission.allows(ALPHA, "source", "local"))
        self.assertTrue(admission.allows(ALPHA, "source", "other"))
        self.assertFalse(admission.allows(BETA, "source", "other"))
        self.assertFalse(admission.allows(EMPTY, "source", "other"))
        self.assertFalse(admission.allows(ALPHA, "source", "unreadable"))
        members[BETA].add("unreadable")
        self.assertFalse(admission.allows(ALPHA, "source", "unreadable"))

    def test_pure_projection_uses_cohort_records_and_keeps_independent_observations(self):
        def link(origin, target, **fields):
            return {"from": origin, "to": target, "kind": "related", "targetKind": "local", **fields}

        rows = [
            self.item("subject", ALPHA, parent="other-parent", blockedBy=["other-parent"], links=[
                link("subject", "other-parent"), link("subject", "other-parent"),
                link("subject", "unreadable"), link("other-parent", "subject"),
                link("subject", "other-parent", kind="opaque", targetKind="external"),
                link("subject", "other-parent", kind="unproved", targetKind=None),
                link("subject", "beta", kind="scope-metadata-only"),
            ]),
            self.item("subject", BETA, parent="local-parent", blockedBy=["local-parent", "unreadable"],
                      links=[link("subject", "local-parent")]),
            self.item("single", ALPHA, parent="other-parent", exportedFields={
                "visibleRef": {"@id": "plug:///local-parent"},
                "crossScopeCustomRef": {"@id": "plug:///other-parent"},
                "invisibleRef": {"@id": "plug:///unreadable"},
                "scopeMetadataRef": {"@id": SCOPE_B},
            }),
            self.item("local-parent", ALPHA),
            self.item("other-parent", BETA),
            self.item("unreadable", "portfolio/unadmitted"),
        ]
        snapshot = {"items": rows, "projects": [self.project(ALPHA), self.project(BETA)], "feed": []}
        before = copy.deepcopy(snapshot)
        nodes = domain_graph.typed_domain_graph(snapshot)["@graph"]
        by_id = {node["@id"]: node for node in nodes}
        item = by_id["plug:///subject"]
        self.assertEqual(item["pl:scopedFacts"][SCOPE_A]["parent"], {"@id": "plug:///other-parent"})
        self.assertEqual(item["pl:scopedFacts"][SCOPE_B]["parent"], {"@id": "plug:///local-parent"})
        self.assertEqual(item["pl:scopedFacts"][SCOPE_B]["blockedBy"], [{"@id": "plug:///local-parent"}])
        self.assertEqual(item["pl:scopedFacts"][SCOPE_B]["blockedHidden"], 1)
        self.assertNotIn("pl:parent", item)
        single = by_id["plug:///single"]
        self.assertEqual(single["pl:parent"], {"@id": "plug:///other-parent"})
        self.assertEqual(single["pl:fields"]["visibleRef"], {"@id": "plug:///local-parent"})
        self.assertNotIn("crossScopeCustomRef", single["pl:fields"])
        self.assertNotIn("invisibleRef", single["pl:fields"])
        self.assertNotIn("scopeMetadataRef", single["pl:fields"])

        def endpoints(source):
            return [(node["pl:from"]["@id"], node["pl:to"]["@id"]) for node in nodes
                    if node.get("pl:source") == source]

        self.assertCountEqual(endpoints("history.query.parent"), [
            ("plug:///other-parent", "plug:///subject"), ("plug:///local-parent", "plug:///subject"),
            ("plug:///other-parent", "plug:///single"),
        ])
        self.assertCountEqual(endpoints("bead.blocked"), [
            ("plug:///other-parent", "plug:///subject"), ("plug:///local-parent", "plug:///subject"),
        ])
        self.assertCountEqual(endpoints("history.query.link"), [
            ("plug:///subject", "plug:///other-parent"), ("plug:///subject", "plug:///local-parent"),
        ])
        self.assertNotIn("unreadable", json.dumps(nodes))
        self.assertEqual(snapshot, before)

    def test_snapshot_redaction_preserves_proved_cross_scope_references_and_is_idempotent(self):
        resolved = {"from": "subject", "to": "other", "kind": "related", "targetKind": "local"}
        snapshot = {
            "projects": [self.project(ALPHA, presenceOk=True, presence=[
                {"sessionId": "synthetic-session", "workingOn": ["bead/other", "bead/subject", "memory/subject"]},
            ]), self.project(BETA)],
            "items": [
                self.item("subject", ALPHA, parent="other", blockedBy=["other", "unreadable"], blockedHidden=2,
                          links=[resolved, {**resolved, "to": "unreadable"}, {**resolved, "to": "beta"},
                                 {**resolved, "from": "other", "to": "subject"},
                                 {**resolved, "targetKind": "external"}, {**resolved, "targetKind": None},
                                 {**resolved, "to": {"id": "other", "branch": 1}}]),
                self.item("subject", BETA, parent="unreadable", blockedBy=["subject"]),
                self.item("other", BETA), self.item("unreadable", "portfolio/unadmitted"),
            ],
        }
        before = copy.deepcopy(snapshot)
        safe = self.adapter.redact_snapshot(snapshot)
        a, b, _ = safe["items"]
        self.assertEqual((a["parent"], a["blockedBy"], a["blockedHidden"]), ("other", ["other"], 3))
        self.assertEqual(a["links"], [resolved])
        self.assertEqual((b["parent"], b["parentExists"], b["blockedBy"]), (None, True, ["subject"]))
        self.assertEqual(safe["projects"][0]["presence"][0]["workingOn"], ["bead/subject"])
        self.assertNotIn("unreadable", json.dumps(safe))
        self.assertEqual(self.adapter.redact_snapshot(safe), safe)
        self.assertEqual(snapshot, before)
        fallback = self.adapter.project_domain_graph(safe)
        edge, = [node for node in fallback["@graph"] if node.get("pl:source") == "history.query.link"]
        self.assertEqual((edge["pl:from"], edge["pl:to"]), ({"@id": "plug:///subject"}, {"@id": "plug:///other"}))
        withdrawn = self.adapter.redact_snapshot({**safe, "projects": safe["projects"][:1]})
        remaining, = withdrawn["items"]
        self.assertEqual((remaining["parent"], remaining["parentExists"]), (None, True))
        self.assertEqual((remaining["blockedBy"], remaining["blockedHidden"], remaining["links"]), ([], 4, []))

    def test_deployment_policy_keeps_inclusion_separate_from_disclosed_link_properties(self):
        scope = "project/alpha"
        issue = self.item("issue-1", scope, links=[
            {"from": "issue-1", "to": {"id": "gate-1"}, "kind": "belongs_to", "targetKind": "local",
             "properties": {"primary": True, "home": True, "metadata": "PRIVATE-property"}},
            # The stock history link shape does not certify a local target.
            {"from": "issue-1", "to": {"id": "gate-1"}, "kind": "belongs_to",
             "properties": {"primary": False}},
        ])
        gate = self.item("gate-1", scope, type="gate")
        graph = self.graph(items=[issue, gate], projects=[self.project(scope, ontology=DEPLOYMENT_ONTOLOGY)])
        by_id = {node["@id"]: node for node in graph["@graph"]}
        project = by_id[SCOPE_A]
        self.assertEqual(project["pl:typeKey"], "project")
        self.assertEqual(project["pl:scopeType"], "project")
        ontology = by_id[project["pl:ontology"]["@id"]]
        self.assertEqual(ontology["pl:scopeRelations"]["in_project"], DEPLOYMENT_ONTOLOGY["scope_relations"]["in_project"])
        kind = by_id[ontology["pl:edgeKinds"][0]["@id"]]
        self.assertEqual(kind["pl:properties"], {"primary": {"type": "boolean"}})
        members = [node for node in graph["@graph"] if node.get("pl:membership")]
        self.assertEqual({edge["pl:from"]["@id"] for edge in members}, {"plug:///issue-1", "plug:///gate-1"})
        for edge in members:
            self.assertEqual((edge["pl:relation"], edge["pl:kind"]), ("in_project", "belongs_to"))
            self.assertEqual(edge["pl:to"], {"@id": SCOPE_A})
            self.assertEqual(edge["pl:source"], "history.query")
            self.assertTrue(edge["pl:derived"])
            self.assertEqual(edge["pl:properties"], {})
            self.assertNotIn("pl:homeScope", by_id[edge["pl:from"]["@id"]])
        ordinary = [node for node in graph["@graph"] if node.get("pl:source") == "history.query.link"]
        self.assertEqual(len(ordinary), 1)
        self.assertEqual(ordinary[0]["pl:kind"], "belongs_to")
        self.assertNotEqual(ordinary[0]["pl:relation"], "in_project")
        self.assertFalse(ordinary[0]["pl:membership"])
        self.assertEqual(ordinary[0]["pl:properties"], {"primary": True})
        self.assertNotIn("PRIVATE", json.dumps(graph))

    def test_missing_or_ambiguous_declaration_projects_only_console_cohort(self):
        scope = "project/alpha"
        relation = DEPLOYMENT_ONTOLOGY["scope_relations"]["in_project"]
        for relations in ({}, {"in_project": relation, "second_relation": relation}):
            with self.subTest(relations=list(relations)):
                ontology = {**DEPLOYMENT_ONTOLOGY, "scope_relations": relations}
                graph = self.graph(items=[self.item("issue-1", scope)],
                                   projects=[self.project(scope, ontology=ontology)])
                item = next(node for node in graph["@graph"] if node["@id"] == "plug:///issue-1")
                self.assertEqual(item["pl:scopes"], [{"@id": SCOPE_A}])
                self.assertNotIn("pl:homeScope", item)
                edges = [node for node in graph["@graph"] if node.get("pl:membership")]
                self.assertEqual(len(edges), 1)
                edge = edges[0]
                self.assertEqual(edge["pl:relation"], "urn:plug-console:typed:query-membership")
                self.assertNotIn("pl:kind", edge)
                self.assertEqual(edge["pl:properties"], {})
                self.assertTrue(edge["pl:derived"])

    def test_opaque_external_links_and_hidden_parents_do_not_form_local_edges(self):
        row = self.adapter.graph_item(self.item("subject", ALPHA), {
            "id": "subject", "project": "old", "type": "issue",
            "parent": {"exists": True, "id": "PRIVATE-parent"},
            "links": [
                {"kind": "belongs-to", "from": "subject", "to": {"id": "visible"}},
                {"kind": "blocks", "from": "subject", "to": {"id": "visible"}, "targetKind": "external"},
                {"kind": "related", "from": "subject", "to": {"id": "PRIVATE-external"}, "external": True},
                {"kind": "belongs-to", "from": "visible", "to": {"id": "subject"}, "targetKind": "local",
                 "properties": {"role": "lead", "metadata": "PRIVATE-property"}, "metadata": "PRIVATE-metadata"},
                {"kind": "related", "from": "subject", "to": {"id": "visible", "branch": 1}, "targetKind": "local"},
            ],
        }, ONTOLOGY)
        graph = self.graph(items=[row, self.item("visible", ALPHA)])
        self.assertNotIn("PRIVATE", json.dumps(graph))
        subject = next(node for node in graph["@graph"] if node["@id"] == "plug:///subject")
        self.assertTrue(subject["pl:parentExists"])
        self.assertNotIn("pl:parent", subject)
        links = [node for node in graph["@graph"] if node.get("pl:source") == "history.query.link"]
        self.assertEqual(len(links), 1)
        link = links[0]
        self.assertEqual(link["pl:from"], {"@id": "plug:///visible"})
        self.assertEqual(link["pl:to"], {"@id": "plug:///subject"})
        self.assertEqual(link["pl:kind"], "belongs-to")
        self.assertNotEqual(link["pl:relation"], "roster")
        self.assertFalse(link["pl:membership"])
        self.assertEqual(link["pl:properties"], {"role": "lead"})

    def test_feed_scope_attribution_and_presence_are_redacted_by_query_membership(self):
        events = [
            {"id": "workflow/item/1", "project": ALPHA, "kind": "status", "revision": 8,
             "from": "open", "to": "closed", "scopeKeys": [ALPHA, BETA, "portfolio/revoked"]},
            {"id": "private", "project": BETA, "kind": "comment", "text": "PRIVATE-revoked"},
            {"id": "workflow/item/1", "project": ALPHA, "kind": "link", "to": "PRIVATE-opaque"},
        ]
        snapshot = {
            "projects": [self.project(ALPHA, presenceOk=True, presence=[
                {"displayName": "Session", "sessionId": "session-1",
                 "workingOn": ["bead/workflow/item/1", "bead/alpha", "bead/PRIVATE", "memory/alpha"]},
            ]), self.project(BETA)],
            "items": [self.item("workflow/item/1", ALPHA), self.item("workflow/item/1", BETA)],
            "plug": {"status": "live", "scopeMode": "typed", "contractGeneration": 2},
            "feed": events,
        }
        before = copy.deepcopy(snapshot)
        redacted = self.adapter.redact_snapshot(snapshot)
        graph = self.adapter.project_domain_graph({**snapshot, "feed": redacted["feed"]})
        self.assertEqual(before, snapshot)
        self.assertNotIn("PRIVATE", json.dumps([redacted, graph]))
        self.assertEqual(graph["pl:contractGeneration"], 2)
        self.assertEqual(redacted["feed"][0]["scopeNodes"], [SCOPE_A, SCOPE_B])
        changes = [node for node in graph["@graph"] if node["@type"] == "pl:Change"]
        self.assertEqual(len(changes), 1)
        self.assertEqual(changes[0]["pl:scopeNodes"], [{"@id": SCOPE_A}, {"@id": SCOPE_B}])
        self.assertEqual(changes[0]["pl:target"], {"@id": typed_record_uri("workflow/item/1")})
        scope = next(node for node in graph["@graph"] if node["@id"] == SCOPE_A)
        self.assertEqual(scope["pl:presence"], [{"title": "Session", "sessionId": "session-1",
                                                "workingOn": [typed_record_uri("workflow/item/1"), SCOPE_A]}])
        restored = self.adapter.redact_snapshot({**snapshot, "plug": {"status": "stale", "restored": True}})
        self.assertEqual(restored["projects"][0]["presence"], [])
        self.assertFalse(restored["projects"][0]["presenceOk"])


if __name__ == "__main__":
    unittest.main()
