"""Native workflow categories and eligibility, tested on per-scope wire documents."""
import copy
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


def workflow(category="unstarted"):
    return {
        "types": {"Incident": {"workflow": "Response"}},
        "workflows": {"Response": {"statuses": ["Investigating"]}},
        "statuses": {"Investigating": {"category": category}},
    }


class NativeWorkflowTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        state = tempfile.TemporaryDirectory(prefix="plug-console-workflows-")
        cls.addClassCleanup(state.cleanup)
        with patch.dict(os.environ, {"PLUG_CONSOLE_STATE": state.name}):
            path = Path(__file__).resolve().parents[1] / "server.py"
            spec = importlib.util.spec_from_file_location("plug_console_test_workflows", path)
            cls.server = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(cls.server)

    def setUp(self):
        self.store = self.server.Store()

    def row(self, doc, *, status="Investigating", typ="Incident", scope="north"):
        raw = {"id": "a.1", "type": typ, "status": status, "revision": 1}
        return self.store.normalize(raw, scope, doc, {})

    def test_lifecycle_and_readiness_follow_scoped_category(self):
        for category, lifecycle, ready in [
            ("unstarted", "todo", True), ("active", "todo", True),
            ("started", "working", False), ("wip", "working", False),
            ("backlog", "frozen", False), ("frozen", "frozen", False),
            ("triage", "todo", False), ("canceled", "canceled", False),
            ("completed", "done", False), ("done", "done", False),
        ]:
            with self.subTest(category=category):
                doc = workflow(category)
                doc["types"]["Incident"]["ready_eligible"] = True
                row = self.row(doc)
                self.assertEqual((row["cls"], row["readyEligible"]), (lifecycle, ready))
        south = self.row(workflow("completed"), scope="south")
        north = self.row(workflow("started"), scope="north")
        self.assertEqual((south["cls"], north["cls"]), ("done", "working"))

    def test_requires_the_exact_type_workflow_and_status(self):
        edits = [
            ("type absent", lambda d: d["types"].clear()),
            ("workflow absent", lambda d: d["workflows"].clear()),
            ("status absent", lambda d: d["statuses"].clear()),
            ("wrong membership", lambda d: d["workflows"]["Response"].update(statuses=["New"])),
            ("status case", lambda d: d["workflows"]["Response"].update(statuses=["investigating"])),
            ("workflow case", lambda d: d["types"]["Incident"].update(workflow="response")),
            ("archive type", lambda d: d["types"]["Incident"].update(archived=True)),
            ("archive workflow", lambda d: d["workflows"]["Response"].update(archived=True)),
            ("archive status", lambda d: d["statuses"]["Investigating"].update(archived=True)),
            ("opt out", lambda d: d["types"]["Incident"].update(ready_eligible=False)),
        ]
        for name, edit in edits:
            with self.subTest(name=name):
                doc = workflow()
                edit(doc)
                self.assertFalse(self.row(doc)["readyEligible"])
        for typ in ("incident", "pl:Incident", "p/Incident"):
            self.assertFalse(self.row(workflow(), typ=typ)["readyEligible"])

    def test_degraded_type_uses_only_scoped_integrity_type_diagnostics(self):
        doc = workflow()
        doc["types"]["Team"] = {"workflow": "Response"}
        reply = {"document": doc, "problems": [
            {"code": "subscriber_unavailable", "path": "beads.a.1.type", "message": "private diagnostic"},
            {"code": "unrelated", "path": "beads.b.type"},
            {"code": "subscriber_unavailable", "path": "beads.b.fields.name"},
        ]}
        original = copy.deepcopy(reply)
        effective = self.server.effective_ontology(reply, [{"id": "a.1", "type": "Incident"},
                                                           {"id": "b", "type": "Team"}])
        self.assertFalse(self.row(effective)["readyEligible"])
        self.assertTrue(self.row(effective, typ="Team")["readyEligible"])
        self.assertTrue(self.row(doc, scope="south")["readyEligible"])
        self.assertTrue(effective["types"]["Incident"]["degraded"])
        self.assertNotIn("private diagnostic", json.dumps(effective))
        self.assertEqual(original, reply)

    def test_native_and_legacy_terminal_outcomes(self):
        for category, outcome, expected in [
            ("completed", "failure", "done"), ("completed", "success", "done"),
            ("canceled", None, "canceled"), ("done", "failure", "canceled"),
            ("done", "canceled", "canceled"), ("done", None, "done"),
        ]:
            with self.subTest(category=category, outcome=outcome):
                doc = workflow(category)
                doc["statuses"]["Investigating"]["outcome"] = outcome
                self.assertEqual(self.row(doc)["cls"], expected)
        self.assertEqual(self.row(workflow(), status="closed")["cls"], "todo")
        self.assertEqual(self.row({}, status="closed")["cls"], "done")
        declared = {"statuses": {"closed": {"category": "started"}}}
        self.assertEqual(self.row(declared, status="closed")["cls"], "working")

    def test_legacy_marked_blocked_respects_the_actual_category(self):
        for category, marked, ready in [("wip", True, False), ("unstarted", False, True)]:
            with self.subTest(category=category):
                doc = workflow(category)
                doc["statuses"]["blocked"] = doc["statuses"].pop("Investigating")
                doc["workflows"]["Response"]["statuses"] = ["blocked"]
                row = self.row(doc, status="blocked")
                image = self.server.project_domain_graph({"items": [row]})["@graph"]
                record = next(node for node in image if node.get("pl:status") == "blocked")
                self.assertEqual((record["pl:markedBlocked"], record["pl:readyEligible"]), (marked, ready))

    def test_pre_flag_cache_obeys_available_declarations_and_categories(self):
        native = workflow()
        rows = [
            {"id": "good", "type": "Incident", "project": "native", "status": "Investigating"},
            {"id": "outsider", "type": "Team", "project": "native", "status": "Investigating"},
            {"id": "deferred", "cls": "todo", "category": "backlog"},
            {"id": "triage", "cls": "todo", "category": "triage"},
            {"id": "old-todo", "cls": "todo"},
        ]
        graph = self.server.project_domain_graph({"projects": [{"name": "native", "ontology": native}],
                                                  "items": rows})["@graph"]
        flags = {
            node["pl:fields"]["id"]: node["pl:readyEligible"]
            for node in graph if node["@type"] in ("pl:Issue", "pl:Incident", "pl:Team")
        }
        self.assertEqual(flags, {"good": True, "outsider": False, "deferred": False,
                                 "triage": False, "old-todo": True})


if __name__ == "__main__":
    unittest.main()
