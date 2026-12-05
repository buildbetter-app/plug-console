"""Offline poll-loop checks for revision-pinned effective blocker publication."""

import io
import json
import tempfile
import unittest
from collections import Counter
from unittest.mock import patch

from tests.test_invariants import load_server


server = load_server()


def pin(revision):
    return {"incarnation": "fixture-ledger", "revision": revision}


def record(scope):
    return {"id": "item-" + scope, "type": "issue", "revision": 7, "status": "open",
            "project": scope, "fields": {"title": "Unchanged record"}, "links": []}


def blocker(scope, target):
    return {"bead": {"id": "item-" + scope}, "blockedBy": [{"id": target}],
            "blockedByCount": 2, "hiddenBlockers": 1}


class StopPolling(BaseException):
    pass


class PollTests(unittest.TestCase):
    def setUp(self):
        state = tempfile.TemporaryDirectory()
        self.addCleanup(state.cleanup)
        self.enterContext(patch.object(server, "STATE", state.name))
        self.store = server.Store()
        self.enterContext(patch.object(server, "store", self.store))
        self.calls = []
        self.boards = []

    def seed(self, scopes):
        current = self.store
        current.incarnation = pin(10)["incarnation"]
        current.global_rev = 10
        current.loaded_once = True
        current.known = set(scopes)
        current.last_persist = server.time.time()
        current.hello = {"defaultProject": scopes[0]}
        for name in scopes:
            current.projects[name] = {
                "ontology": {}, "ontologyAt": server.time.time(), "head": 7,
                "fullAt": server.time.time(), "raw": [record(name)],
                "blocked": {"item-" + name: {"by": ["prior-blocker"], "count": 2, "hidden": 1}},
            }
        current.rebuild()

    def poll(self, revisions, respond):
        def read(method, params, project=None):
            tick = len(self.boards)
            current_pin = pin(revisions[tick])
            self.calls.append((tick, method, project, params))
            if method == "view.run":
                return {"asOf": current_pin, "items": [{"revision": 7}]}
            if method == "server.hello":
                return self.store.hello
            if method == "presence.list":
                return {"presence": []}
            return respond(tick, current_pin, method, params, project)

        def between_polls(_interval):
            self.boards.append(json.loads(self.store.snapshot))
            if len(self.boards) == len(revisions):
                raise StopPolling()

        with patch.object(server, "rpc", side_effect=read), patch.object(server.time, "sleep", between_polls):
            with self.assertRaises(StopPolling):
                server.poll_loop()

    def test_unchanged_record_head_rechecks_cross_scope_blockers_and_removals(self):
        self.seed(["local", "upstream"])
        # A removed older record does not lower the scope's maximum revision.
        removed = {**record("local"), "id": "deleted", "revision": 6}
        self.store.projects["local"]["raw"].append(removed)

        def respond(tick, current_pin, method, params, scope):
            if method == "history.query":
                self.assertEqual(params["asOf"], current_pin)
                if tick == 0 and scope == "local":
                    return {"items": [record(scope), removed], "asOf": current_pin}
                return {"items": [record(scope)], "asOf": current_pin}
            self.assertEqual(method, "bead.blocked")
            rows = [blocker(scope, "item-upstream")] if tick == 0 and scope == "local" else []
            return {"items": rows, "asOf": current_pin}

        self.poll([11, 12, 12], respond)
        first, second, stable = self.boards
        item = next(i for i in first["items"] if i["id"] == "item-local")
        self.assertEqual((item["revision"], item["blockedBy"], item["blockedHidden"]), (7, ["item-upstream"], 1))
        self.assertIn("deleted", [i["id"] for i in first["items"]])
        item = next(i for i in second["items"] if i["id"] == "item-local")
        self.assertEqual((item["revision"], item["blockedBy"], item["blockedHidden"]), (7, [], 0))
        self.assertNotIn("deleted", [i["id"] for i in second["items"]])
        self.assertEqual(second["plug"]["revision"], 12)
        self.assertEqual(stable["plug"]["status"], "live")
        self.assertEqual([m for t, m, _, _ in self.calls if t == 2], ["view.run"])

    def test_legacy_six_scope_sweep_finishes_history_as_global_head_advances(self):
        names = list("abcdef")
        self.seed(names)

        def respond(tick, current_pin, method, params, scope):
            if method == "history.query":
                return {"items": [record(scope)], "asOf": params["asOf"]}
            self.assertEqual(method, "bead.blocked")
            return {"items": [blocker(scope, "at-" + str(current_pin["revision"]))], "asOf": current_pin}

        self.poll([12, 13, 14, 14, 14], respond)
        self.assertEqual([(b["plug"]["revision"], b["plug"]["status"]) for b in self.boards],
                         [(10, "stale"), (12, "stale"), (12, "stale"), (14, "live"), (14, "live")])
        for board, expected in zip(self.boards, ["prior-blocker", "at-12", "at-12", "at-14", "at-14"]):
            self.assertEqual([r["blockedBy"] for r in board["items"]], [[expected]] * 6)
        self.assertEqual(Counter(t for t, m, _, _ in self.calls if m == "bead.blocked"), {0: 6, 2: 6})
        history = [(t, params["asOf"]["revision"]) for t, m, _, params in self.calls if m == "history.query"]
        self.assertEqual(Counter(history), {(0, 12): 4, (1, 12): 2, (2, 14): 4, (3, 14): 2})
        self.assertEqual([m for t, m, _, _ in self.calls if t == 4], ["view.run"])

    def test_mismatch_and_busy_preserve_old_pin_and_resume_checked_scopes(self):
        self.seed(list("abc"))

        def respond(tick, current_pin, method, params, scope):
            if method == "bead.blocked":
                if scope == "b" and tick == 0:
                    return {"items": [], "asOf": pin(13)}
                if scope == "b" and tick == 1:
                    raise server.PlugError("busy", "fixture busy", True)
                return {"items": [], "asOf": current_pin}
            self.assertEqual(method, "history.query")
            return {"items": [record(scope)], "asOf": params["asOf"]}

        with patch.object(server, "RECORD_SCOPES_PER_POLL", 2):
            self.poll([12, 13, 13, 13], respond)
        self.assertEqual([(b["plug"]["revision"], b["plug"]["status"]) for b in self.boards],
                         [(10, "stale"), (10, "stale"), (10, "stale"), (13, "live")])
        for b in self.boards[:3]:
            self.assertTrue(all(i["blockedBy"] == ["prior-blocker"] for i in b["items"]))
        self.assertTrue(all(i["blockedBy"] == [] for i in self.boards[-1]["items"]))
        self.assertEqual([(t, s) for t, m, s, _ in self.calls if m == "bead.blocked"],
                         [(0, "a"), (0, "b"), (1, "a"), (1, "b"), (2, "b"), (2, "c")])
        self.assertFalse(any(t < 2 and m == "history.query" for t, m, _, _ in self.calls))

    def test_failed_diff_cannot_commit_projects_observations_or_new_pin(self):
        self.seed(["west", "east"])
        before = self.store.projects
        refresh = server.ProjectRefresh(pin(12), ["east", "west"])
        with self.assertRaisesRegex(server.PlugError, "incomplete_refresh"):
            refresh.commit()
        for name in refresh.names:
            refresh.staged[name] = {"raw": [{**record(name), "revision": 11, "status": "staged"}],
                                    "blocked": {}, "ontology": {}}
        original_diff = self.store.diff

        def fail_second(name, *args, observations):
            if name == "west":
                raise ValueError("invalid second scope")
            original_diff(name, *args, observations=observations)

        with patch.object(self.store, "diff", side_effect=fail_second), patch.object(server, "save_json") as save:
            with self.assertRaisesRegex(ValueError, "second scope"):
                refresh.commit()
            save.assert_not_called()
        self.assertIs(self.store.projects, before)
        self.assertEqual((self.store.global_rev, self.store.observed, self.store.hist_queue), (10, [], {}))


class SharedCooldownTests(unittest.TestCase):
    def test_busy_json_response_stops_the_next_reader_before_transport(self):
        body = json.dumps({"error": {"message": "busy", "data": {"code": "busy"}}}).encode()
        with patch.object(server, "cooldown", {"step": 0, "until": 0}), \
             patch.object(server._opener, "open", return_value=io.BytesIO(body)) as transport:
            with self.assertRaisesRegex(server.PlugError, "busy"):
                server.rpc("view.run", {}, project="a")
            with self.assertRaisesRegex(server.PlugError, "cooldown"):
                server.rpc("bead.blocked", {}, project="b")
        self.assertEqual(transport.call_count, 1)
