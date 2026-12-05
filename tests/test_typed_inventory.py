"""Test inventory against a fake marked endpoint using only injected reads."""

import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import call, patch

import typed_inventory
from graph import scope_selector


PIN = {"incarnation": "fixture", "revision": 12}
HELLO = {"incarnation": PIN["incarnation"]}
SEED = "workspace/seed"
ESCAPED_ID = "team/研发%2F +#?"
ESCAPED_SCOPE = f"workspace/{ESCAPED_ID}"
ONTOLOGY = {
    "revision": 6,
    "document": {"scope_types": {
        "workspace": {"node_type": "project-node"},
        "former": {"node_type": "", "archived": True},
    }},
    "drifted": False,
}


class PlugError(Exception):
    def __init__(self, code, message="", retryable=False, *, rpc_code=None):
        super().__init__(message)
        self.code = code
        self.retryable = retryable
        self.rpc_code = rpc_code


def row(ident):
    return {"id": ident, "type": "project-node", "revision": 7}


def page(*ids, **extra):
    return {"items": [row(ident) for ident in ids], "asOf": PIN, **extra}


class MarkedEndpoint:
    def __init__(self, *, default=None):
        self.default = default
        self.ontologies = {
            SEED: ONTOLOGY,
            ESCAPED_SCOPE: ONTOLOGY,
        }
        self.beads = {
            SEED: {**row("seed"), "name": "Current name"},
            ESCAPED_SCOPE: {**row(ESCAPED_ID), "slug": "empty-scope"},
        }
        self.views = [page("seed")]
        self.calls = []

    def __call__(self, method, params, project=None):
        self.calls.append(call(method, params, project=project))
        effective = project if project is not None else self.default
        if method == "ontology.get":
            if effective is None:
                raise PlugError("scope_selector_required", rpc_code=-32060)
            result = self.ontologies.get(effective)
            if result is None:
                raise PlugError("not_found")
            if isinstance(result, PlugError):
                raise result
            return result
        if method == "view.run":
            if effective is not None:
                raise AssertionError("inventory attempted a defaulted member view")
            return self.views.pop(0)
        if method == "bead.get":
            if params["id"] != {"id": scope_selector(project)["id"]}:
                raise AssertionError("point read changed the immutable ID")
            if effective not in self.beads:
                raise PlugError("not_found")
            return {"bead": self.beads[effective]}
        if method == "presence.list":
            if effective not in self.beads:
                raise PlugError("not_found")
            return {"scope": scope_selector(effective), "presence": []}
        raise AssertionError(f"unexpected RPC {method}")


class InventoryTests(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.staged_file = Path(directory) / "staged.json"
        self.enterContext(patch.dict(os.environ))
        os.environ.pop("PLUG_CONSOLE_SCOPES", None)

    def stage(self, *rows):
        self.staged_file.write_text(json.dumps(rows), encoding="utf-8")
        os.environ["PLUG_CONSOLE_SCOPES"] = str(self.staged_file)

    def discover(self, endpoint, hello=HELLO):
        return typed_inventory.discover(endpoint, PlugError, hello)

    def assert_error(self, code, endpoint, hello=HELLO):
        with self.assertRaises(PlugError) as exc:
            self.discover(endpoint, hello)
        self.assertEqual(exc.exception.code, code)

    def test_default_free_inventory_uses_native_types_and_exact_pinned_point_reads(self):
        self.stage({"type": "workspace", "id": "seed", "name": "old-seed"})
        endpoint = MarkedEndpoint()
        endpoint.views = [page("denied", "seed", ESCAPED_ID)]
        self.assertEqual(self.discover(endpoint), {SEED: "Current name", ESCAPED_SCOPE: "empty-scope"})

        views = [entry.args[1] for entry in endpoint.calls if entry.args[0] == "view.run"]
        self.assertEqual(endpoint.calls[:2], [call("ontology.get", {}, project=None),
                                             call("ontology.get", {}, project=SEED)])
        self.assertEqual(len(views), 1)
        self.assertEqual(views[0]["definition"]["filter"], {"types": ["project-node"]})
        self.assertIn(call("ontology.get", {}, project="workspace/denied"), endpoint.calls)
        self.assertIn(call("presence.list", {}, project="workspace/denied"), endpoint.calls)
        self.assertNotIn(call("bead.get", {"id": {"id": "denied"}, "asOf": PIN},
                              project="workspace/denied"), endpoint.calls)
        self.assertIn(call("bead.get", {"id": {"id": ESCAPED_ID}, "asOf": PIN},
                           project=ESCAPED_SCOPE), endpoint.calls)

    def test_anonymous_inventory_reuses_same_pass_seed_qualification(self):
        self.stage({"type": "workspace", "id": "seed"},
                   {"type": "workspace", "id": ESCAPED_ID})
        endpoint = MarkedEndpoint()
        endpoint.views = [page("seed", ESCAPED_ID)]
        hello = {**HELLO, "authMode": "anonymous"}
        scopes, _ = typed_inventory.discover_with_aliases(
            endpoint, PlugError, hello, cached_reports=endpoint.ontologies)
        self.assertEqual(scopes, {SEED: "Current name", ESCAPED_SCOPE: "empty-scope"})
        self.assertEqual(endpoint.calls.count(call("presence.list", {}, project=ESCAPED_SCOPE)), 1)
        self.assertEqual(endpoint.calls.count(call("presence.list", {}, project=SEED)), 0)
        for key in scopes:
            self.assertIn(call("bead.get", {"id": {"id": scope_selector(key)["id"]}, "asOf": PIN},
                               project=key), endpoint.calls)

    def test_multiple_seed_ontologies_supply_active_selector_keys(self):
        other = {"id": "other", "type": "other-node", "revision": 8, "name": "Another scope"}
        self.stage({"type": "workspace", "id": "seed"}, {"type": "team", "id": "other"})
        endpoint = MarkedEndpoint()
        endpoint.ontologies["team/other"] = {
            **ONTOLOGY, "document": {"scope_types": {"team": {"node_type": "other-node"}}},
        }
        endpoint.beads["team/other"] = other
        endpoint.views = [{"items": [other, row("seed")], "asOf": PIN}]
        self.assertEqual(self.discover(endpoint), {SEED: "Current name", "team/other": "Another scope"})
        view = next(entry.args[1] for entry in endpoint.calls if entry.args[0] == "view.run")
        self.assertEqual(view["definition"]["filter"], {"types": ["other-node", "project-node"]})

    def test_visible_and_hidden_defaults_use_only_the_staged_selectors(self):
        self.stage({"type": "workspace", "id": "seed"},
                   {"type": "workspace", "id": ESCAPED_ID, "name": "old-empty"},
                   {"type": "workspace", "id": "hidden"})
        for default, hello in (
            (SEED, {**HELLO, "defaultScope": scope_selector(SEED)}),
            (SEED, HELLO),
            ("workspace/hidden", HELLO),
        ):
            with self.subTest(default=default, hello=hello):
                endpoint = MarkedEndpoint(default=default)
                self.assertEqual(self.discover(endpoint, hello),
                                 {SEED: "Current name", ESCAPED_SCOPE: "empty-scope"})
                self.assertFalse(any(entry.args[0] == "view.run" for entry in endpoint.calls))
                self.assertEqual(call("ontology.get", {}, project=None) in endpoint.calls, hello is HELLO)

    def test_a_default_without_authoritative_staging_fails(self):
        endpoint = MarkedEndpoint(default="workspace/hidden")
        self.assert_error("scope_inventory_unqualified", endpoint)
        self.stage({"type": "workspace", "id": "other"})
        self.assert_error("scope_inventory_incomplete", endpoint, {**HELLO, "defaultScope": scope_selector(SEED)})
        self.assert_error("bad_response", endpoint, {**HELLO, "defaultScope": None})

    def test_qualified_empty_and_unqualified_seedless_results_differ(self):
        for count in (0, 1):
            with self.subTest(count=count):
                endpoint = MarkedEndpoint()
                endpoint.views = [page(count=count)]
                if count == 0:
                    self.assertEqual(self.discover(endpoint), {})
                else:
                    self.assert_error("scope_inventory_unqualified", endpoint)
                self.assertTrue(endpoint.calls[-1].args[1]["countOnly"])
        self.stage({"type": "workspace", "id": "hidden"})
        self.assertEqual(self.discover(MarkedEndpoint(default="workspace/hidden")), {})

    def test_unexpected_probe_failure_does_not_qualify_an_unscoped_read(self):
        for error in (PlugError("busy", retryable=True),
                      PlugError("scope_selector_required"),
                      PlugError("scope_selector_required", rpc_code="-32060"),
                      PlugError("scope_selector_required", rpc_code=-32602)):
            with self.subTest(code=error.code):
                with patch.object(MarkedEndpoint, "__call__", side_effect=error) as rpc:
                    self.assert_error(error.code, MarkedEndpoint())
                rpc.assert_called_once_with("ontology.get", {})

    def test_numeric_domain_code_can_supply_the_guard_in_an_injected_rpc(self):
        def rpc(method, params):
            if method == "ontology.get":
                raise PlugError(-32060)
            return page(count=0)

        self.assertEqual(self.discover(rpc), {})

    def test_active_seed_omission_fails_instead_of_returning_an_empty_inventory(self):
        self.stage({"type": "workspace", "id": "seed"})
        endpoint = MarkedEndpoint()
        endpoint.views = [page()]
        self.assert_error("scope_inventory_incomplete", endpoint)

    def test_hidden_member_does_not_erase_an_admitted_scope(self):
        for default in (None, SEED):
            with self.subTest(default=default):
                staged = [{"type": "workspace", "id": "seed"}]
                if default:
                    staged.append({"type": "workspace", "id": ESCAPED_ID})
                self.stage(*staged)
                endpoint = MarkedEndpoint(default=default)
                endpoint.views = [page("seed", ESCAPED_ID)]
                endpoint.ontologies[ESCAPED_SCOPE] = PlugError("not_found")
                hello = {**HELLO, "defaultScope": scope_selector(default)} if default else HELLO
                self.assert_error("scope_inventory_unqualified", endpoint, hello)
                self.assertIn(call("presence.list", {}, project=ESCAPED_SCOPE), endpoint.calls)

    def test_advertised_default_must_qualify_for_the_fallback(self):
        self.stage({"type": "workspace", "id": "seed"}, {"type": "workspace", "id": "hidden"})
        hello = {**HELLO, "defaultScope": scope_selector("workspace/hidden")}
        self.assert_error("scope_inventory_incomplete", MarkedEndpoint(default="workspace/hidden"), hello)

    def test_inventory_avoids_offset_drift_when_a_grant_changes_at_the_same_pin(self):
        ids = [f"{number:03d}" for number in range(1, 103)]
        self.stage({"type": "workspace", "id": ids[1]})
        hello = {**HELLO, "authMode": "authenticated"}
        endpoint = MarkedEndpoint()
        endpoint.ontologies = {f"workspace/{ident}": ONTOLOGY for ident in ids}
        endpoint.beads = {f"workspace/{ident}": row(ident) for ident in ids}
        views = []

        def rpc(method, params, project=None):
            if method != "view.run":
                return endpoint(method, params, project=project)
            views.append(params)
            if "cursor" in params:
                # Plug applies the old offset to the new authorized list.
                return page(ids[-1])
            budget = params["definition"]["budgetTokens"]
            del endpoint.ontologies[f"workspace/{ids[0]}"]
            del endpoint.beads[f"workspace/{ids[0]}"]
            if budget == 100:
                return page(*ids[:budget], nextCursor="offset-100")
            return page(*ids[1:])

        self.assertEqual(set(self.discover(rpc, hello)), {f"workspace/{ident}" for ident in ids[1:]})
        self.assertEqual(len(views), 1)
        self.assertNotIn("cursor", views[0])

    def test_cursor_beyond_budget_does_not_fall_back_to_staged_seeds(self):
        self.stage({"type": "workspace", "id": "seed"})
        for auth in ({}, {"authMode": "authenticated"}, {"authMode": "anonymous"}):
            with self.subTest(auth=auth):
                endpoint = MarkedEndpoint()
                endpoint.views = [page("seed", nextCursor="more"), page(ESCAPED_ID)]
                self.assert_error("scope_inventory_incomplete", endpoint, {**HELLO, **auth})
                self.assertEqual(len(endpoint.views), 1)

    def test_new_declaration_outside_seed_coverage_is_incomplete(self):
        self.stage({"type": "workspace", "id": "seed"})
        endpoint = MarkedEndpoint()
        endpoint.ontologies[ESCAPED_SCOPE] = {
            **ONTOLOGY, "document": {"scope_types": {
                **ONTOLOGY["document"]["scope_types"],
                "folder": {"node_type": "folder-node"},
            }},
        }
        endpoint.views = [page("seed", ESCAPED_ID)]
        self.assert_error("scope_inventory_incomplete", endpoint)

    def test_candidate_point_read_rechecks_access_and_rejects_the_wrong_id(self):
        self.stage({"type": "workspace", "id": "seed"})
        endpoint = MarkedEndpoint()
        del endpoint.beads[SEED]
        self.assertEqual(self.discover(endpoint), {})
        endpoint = MarkedEndpoint()
        endpoint.beads[SEED] = row("wrong")
        self.assert_error("scope_mismatch", endpoint)
        endpoint = MarkedEndpoint()
        endpoint.beads[SEED] = {**row("seed"), "revision": 8}
        self.assert_error("snapshot_mismatch", endpoint)

    def test_missing_drifted_or_changed_ontology_fails(self):
        self.stage({"type": "workspace", "id": "seed"})
        for reply in ({}, {"drifted": True, "document": ONTOLOGY["document"]},
                      {**ONTOLOGY, "document": {"scope_types": {}}}):
            with self.subTest(reply=reply):
                endpoint = MarkedEndpoint()
                endpoint.ontologies[SEED] = reply
                self.assert_error("scope_inventory_unqualified", endpoint)
        endpoint = MarkedEndpoint()
        endpoint.ontologies[ESCAPED_SCOPE] = {**ONTOLOGY, "revision": 8}
        endpoint.views = [page("seed", ESCAPED_ID)]
        self.assert_error("snapshot_mismatch", endpoint)

    def test_view_rejects_bad_pins_invalid_rows_and_incomplete_responses(self):
        self.stage({"type": "workspace", "id": "seed"})
        for reply, code in (
            (page("seed", asOf={**PIN, "incarnation": "other"}), "snapshot_mismatch"),
            (page("seed", asOf={**PIN, "revision": True}), "snapshot_mismatch"),
            (page("seed", "seed"), "bad_response"),
            (page("seed", "earlier"), "bad_response"),
            (page("seed", truncated=True), "scope_inventory_incomplete"),
            (page("seed", incomplete=True), "scope_inventory_incomplete"),
            (page("seed", elided=True), "scope_inventory_incomplete"),
            (page(nextCursor="two"), "scope_inventory_incomplete"),
            (page("seed", nextCursor=None), "scope_inventory_incomplete"),
        ):
            with self.subTest(reply=reply):
                endpoint = MarkedEndpoint()
                endpoint.views = [reply]
                self.assert_error(code, endpoint)

    def test_limits_fail_closed_and_exact_budget_is_complete(self):
        self.stage({"type": "workspace", "id": "seed"})
        with patch.object(typed_inventory, "_MAX_SCOPES", 1):
            self.assertEqual(self.discover(MarkedEndpoint()), {SEED: "Current name"})
            endpoint = MarkedEndpoint()
            endpoint.views = [page("seed", ESCAPED_ID)]
            self.assert_error("page_budget", endpoint)

    def test_staged_aliases_use_only_explicit_names_and_reject_ambiguity(self):
        self.assertEqual(typed_inventory.staged_aliases(PlugError), {})
        self.stage({"type": "workspace", "id": ESCAPED_ID, "name": "old"},
                   {"type": "workspace", "id": "seed"})
        self.assertEqual(typed_inventory.staged_aliases(PlugError), {"old": ESCAPED_SCOPE})
        for invalid in (
            [{"type": "workspace", "id": "seed"}, {"type": "workspace", "id": "seed"}],
            [{"type": "workspace", "id": "seed", "name": "old"},
             {"type": "workspace", "id": "other", "name": "old"}],
            [{"type": "a/b", "id": "seed"}],
            [{"type": "workspace", "id": "seed\u0000"}],
            [{"type": "workspace", "id": "seed", "name": None}],
            [{"type": "workspace", "id": "seed", "slug": "old"}],
            [{"type": "workspace", "id": {"id": "seed"}}],
        ):
            with self.subTest(invalid=invalid):
                self.stage(*invalid)
                with self.assertRaises(PlugError) as exc:
                    typed_inventory.staged_aliases(PlugError)
                self.assertEqual(exc.exception.code, "scope_inventory_invalid")
        self.staged_file.write_text('[{"type":"workspace","type":"other","id":"seed"}]', encoding="utf-8")
        self.assert_error("scope_inventory_invalid", MarkedEndpoint())
        self.staged_file.unlink()
        self.assert_error("scope_inventory_invalid", MarkedEndpoint())

    def test_discover_with_aliases_uses_one_staging_snapshot_and_filters_denied_keys(self):
        self.stage({"type": "workspace", "id": "seed", "name": "old"},
                   {"type": "workspace", "id": "denied", "name": "revoked"})
        endpoint = MarkedEndpoint()
        endpoint.beads[SEED] = row("seed")

        def rpc(method, params, project=None):
            if not endpoint.calls:
                self.stage({"type": "workspace", "id": "seed", "name": "new"})
            return endpoint(method, params, project)

        self.assertEqual(typed_inventory.discover_with_aliases(rpc, PlugError, HELLO),
                         ({SEED: "old"}, {"old": SEED}))
        self.assertEqual(typed_inventory.staged_aliases(PlugError), {"new": SEED})


class InventoryPublicationTests(unittest.TestCase):
    def setUp(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.staged_file = directory / "inventory.json"
        self.enterContext(patch.dict(os.environ, {"PLUG_CONSOLE_STATE": str(directory),
                                                 "PLUG_CONSOLE_SCOPES": str(self.staged_file)}))
        spec = importlib.util.spec_from_file_location("inventory_server", Path(__file__).resolve().parents[1] / "server.py")
        self.server = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.server)
        self.store = self.server.store
        self.server.adapter = self.server.TypedPlugAdapter()
        self.store.contract_mode = self.store.disk_mode = "typed"
        self.store.hello = HELLO
        self.store.incarnation = PIN["incarnation"]
        self.before = {SEED: "Seed", ESCAPED_SCOPE: "Kept"}
        self.after = {ESCAPED_SCOPE: "Kept", "workspace/new": "New"}
        self.store.inventory = self.before
        self.store.known = set(self.before)
        self.commit_cohort()
        self.store.loaded_once = True
        self.store.last_ok_at = self.server.now_iso()
        self.store.rebuild()
        self.assertEqual(self.store.plug_status()["status"], "live")

    def commit_cohort(self):
        refresh = self.server.ProjectRefresh(PIN, sorted(self.store.known))
        for key in refresh.names:
            ident = scope_selector(key)["id"]
            refresh.staged[key] = {"raw": [{"id": f"issue-{ident}", "type": "issue", "revision": 7}],
                                   "ontology": {}, "blocked": {}}
        refresh.commit()

    def replace_roster(self):
        with patch.object(typed_inventory, "discover_with_aliases", return_value=(self.after, {})):
            self.server.refresh_inventory()

    def assert_redacted(self):
        snapshot, graph = json.loads(self.store.snapshot), json.loads(self.store.domain_graph)
        self.assertNotIn(SEED, self.store.projects)
        self.assertNotIn("issue-seed", json.dumps([snapshot, graph]))
        self.assertEqual([project["name"] for project in snapshot["projects"]], [ESCAPED_SCOPE])
        self.assertEqual(snapshot["plug"]["status"], "stale")
        self.assertEqual(graph["pl:freshness"]["status"], "stale")
        self.assertEqual(self.store.plug_status()["status"], "stale")

    def test_mixed_replacement_is_redacted_and_stale_until_cohort_commits(self):
        self.replace_roster()
        self.assert_redacted()
        self.assertEqual(self.store.global_rev, PIN["revision"])
        self.commit_cohort()
        self.store.error = None  # The poller clears the refresh error after a complete cohort.
        self.store.rebuild()
        self.assertEqual(self.store.plug_status()["status"], "live")
        snapshot = json.loads(self.store.snapshot)
        self.assertCountEqual([project["name"] for project in snapshot["projects"]], self.after)
        self.assertIn("issue-new", json.dumps(snapshot))

    def test_marker_write_failure_cannot_republish_the_retired_scope(self):
        generation = self.store.contract_generation
        writes = []

        def fail_save(name, image, **_kwargs):
            writes.append((name, image, self.store.snapshot, self.store.domain_graph, set(self.store.projects)))
            raise OSError("synthetic full state directory")

        with patch.object(self.server, "_write", side_effect=fail_save):
            with self.assertRaisesRegex(self.server.PlugError, "scope_state_unavailable"):
                self.replace_roster()
        self.assertTrue(writes)
        name, _, snapshot, graph, projects = writes[0]
        self.assertEqual(name, "scope-contract.json")
        self.assertGreater(self.store.contract_generation, generation)
        self.assertNotIn(SEED, projects)
        self.assertNotIn(b"issue-seed", snapshot)
        self.assertNotIn(b"issue-seed", graph)
        self.server.safe_rebuild()
        self.assertEqual(self.store.plug_status()["status"], "down")
        self.assertTrue(self.store.cleanup_pending)
        self.assertFalse(self.store.projects)
        self.assertNotIn(b"issue-seed", self.store.snapshot)

    def test_failed_redacted_rebuild_leaves_the_retired_scope_withdrawn(self):
        with patch.object(self.store, "rebuild", side_effect=OSError("synthetic rebuild failure")):
            try:
                self.replace_roster()
            except OSError:
                pass
        self.assertNotIn(b"issue-seed", self.store.snapshot)
        self.assertNotIn(b"issue-seed", self.store.domain_graph)
        self.server.safe_rebuild()
        self.assert_redacted()

    def test_fallback_cannot_drop_a_previously_admitted_scope_omitted_from_staging(self):
        endpoint = MarkedEndpoint(default=SEED)
        self.store.hello = {**HELLO, "defaultScope": scope_selector(SEED)}
        self.staged_file.write_text(json.dumps([scope_selector(SEED)]), encoding="utf-8")
        with patch.object(self.server, "PlugError", PlugError), patch.object(self.server, "rpc", endpoint):
            with self.assertRaises(PlugError) as failure:
                self.server.refresh_inventory()
        self.assertEqual(failure.exception.code, "scope_inventory_incomplete")
        self.assertEqual(self.store.known, set(self.before))


if __name__ == "__main__":
    unittest.main()
