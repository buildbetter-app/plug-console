"""Typed history, detail and feed use only synthetic scoped rows and replies."""

from datetime import datetime, timedelta, timezone
import json
import tempfile
import unittest
from unittest.mock import patch

from graph import typed_record_uri
from tests.test_invariants import server


WEST = "workspace/team-west"
EAST = "workspace/team-east"
WRONG = "workspace/team-empty"
IDENT = "workflow/item/shared"
INC = "synthetic-ledger"
GEN = 4
REV = 12
PIN = 20


class TypedHistoryTests(unittest.TestCase):
    def setUp(self):
        state = self.enterContext(tempfile.TemporaryDirectory(prefix="plug-console-typed-history-"))
        self.enterContext(patch.object(server, "STATE", state))
        self.enterContext(patch.object(server, "adapter", server.TypedPlugAdapter()))
        self.cache = server.Store()
        self.cache.incarnation = INC
        self.cache.global_rev = PIN
        self.cache.contract_generation = GEN
        self.cache.contract_mode = "typed"
        self.cache.known = {WEST, EAST, WRONG}
        self.cache.projects = {
            WEST: {"raw": [self.raw()]}, EAST: {"raw": [self.raw()]}, WRONG: {"raw": []},
        }
        self.cache.published_plug = {"incarnation": INC, "revision": PIN, "contractGeneration": GEN}
        self.cache.snapshot = json.dumps({"items": self.items()}).encode()
        self.enterContext(patch.object(server, "store", self.cache))
        self.enterContext(patch.object(server, "in_cooldown", return_value=False))
        now = datetime.now(timezone.utc).replace(microsecond=0)
        self.earlier, self.later = (server.iso(now - timedelta(hours=h)) for h in (3, 1))

    def raw(self, **fields):
        return {"id": IDENT, "project": "retained-old-name", "revision": REV,
                "status": "open", "name": "Synthetic item", **fields}

    def items(self, **fields):
        return [{"id": IDENT, "project": scope, "revision": REV, "cls": "todo", **fields}
                for scope in (WEST, EAST)]

    def version(self, text, **fields):
        return {"ref": {"id": IDENT}, "revision": REV, "createdAt": self.later,
                "body": {"comments": [{"body": text, "time": self.later}]}, **fields}

    def enqueue(self, scope):
        key = server.history_job_key(IDENT, scope)
        value = (REV, scope, INC)
        self.cache.hist_queue[key] = value
        return key, value

    def test_backfill_keeps_same_revision_history_relative_to_scope(self):
        def read(method, params, project):
            self.assertEqual(method, "history.get")
            self.assertEqual(params, {"ref": {"id": IDENT}, "asOf": {"incarnation": INC, "revision": REV}})
            self.assertEqual(server._read_context.generation, GEN)
            return self.version({WEST: "West disclosure", EAST: "East disclosure"}[project])

        with patch.object(server, "rpc", side_effect=read):
            for scope in (WEST, EAST):
                self.assertTrue(server._backfill_history_job(self.enqueue(scope), GEN))
        self.assertEqual(self.cache.hist_queue, {})
        self.assertEqual(len(self.cache.hist), 2)
        for scope, text in ((WEST, "West disclosure"), (EAST, "East disclosure")):
            item = self.cache.normalize(self.raw(parent={"exists": True}), scope, {}, {})
            self.assertEqual(item["project"], scope)
            self.assertEqual(item["recordId"], typed_record_uri(IDENT))
            self.assertTrue(item["parentExists"])
            self.assertIsNone(item["parent"])
            self.assertEqual(item["lastComment"]["text"], text)

    def test_backfill_ignores_revoked_rows_and_completions_from_an_old_generation(self):
        with patch.object(server, "rpc") as read:
            self.assertFalse(server._backfill_history_job(self.enqueue(WRONG), GEN))
            read.assert_not_called()

        job = self.enqueue(WEST)

        def cutover(*args, **kwargs):
            self.cache.contract_generation += 1
            self.cache.hist_queue.clear()
            self.enqueue(WEST)
            return self.version("old completion")

        with patch.object(server, "rpc", side_effect=cutover):
            self.assertFalse(server._backfill_history_job(job, GEN))
        self.assertFalse(self.cache.hist)
        self.assertEqual(self.cache.hist_queue, dict([job]))

    def test_detail_canonical_id_and_snapshot_gate_both_point_reads_and_caches(self):
        def read(method, params, project, queue_deadline):
            self.assertEqual(queue_deadline, 20)
            self.assertEqual(server._read_context.generation, GEN)
            if method == "history.get":
                self.assertEqual(params, {"ref": {"id": IDENT}, "asOf": {"incarnation": INC, "revision": REV}})
                return self.version(f"comment for {project}")
            self.assertEqual(method, "bead.get")
            self.assertEqual(params, {"id": {"id": IDENT}})
            return {"bead": self.raw(), "lease": {"holder": project}}

        ref = typed_record_uri(IDENT)
        with patch.object(server, "rpc", side_effect=read) as call:
            self.assertIsNone(server.issue_detail(ref, WRONG, True, canonical=True))
            self.assertIsNone(server.issue_detail(IDENT, WEST, True, canonical=True))
            call.assert_not_called()
            for scope in (WEST, EAST):
                detail = server.issue_detail(ref, scope, True, canonical=True)
                self.assertEqual(detail["recordId"], ref)
                self.assertEqual(detail["scopeNode"], server.adapter.scope_uri(scope))
                self.assertEqual(detail["comments"][0]["body"], f"comment for {scope}")
                self.assertEqual(detail["lease"]["holder"], scope)
                self.assertEqual(server.issue_detail(ref, scope, True, canonical=True), detail)
            self.assertEqual(call.call_count, 4)
        self.assertEqual(len(self.cache.lease_cache), 2)

    def test_same_head_staged_member_is_not_yet_a_detail_target(self):
        self.cache.projects[WRONG]["raw"] = [self.raw()]
        with patch.object(server, "rpc") as read:
            self.assertIsNone(server.issue_detail(typed_record_uri(IDENT), WRONG, True, canonical=True))
            read.assert_not_called()

    def test_detail_rejects_history_mismatch(self):
        ref = typed_record_uri(IDENT)
        for version in (self.version("wrong record", ref={"id": "unrelated"}),
                        self.version("older revision", revision=REV - 1)):
            with self.subTest(version=version), patch.object(server, "rpc", return_value=version):
                with self.assertRaisesRegex(server.PlugError, "different record or revision"):
                    server.issue_detail(ref, WEST, False, canonical=True)
        self.assertEqual(self.cache.hist, {})

    def test_optional_lease_failure_preserves_pinned_detail_and_can_be_retried(self):
        ref = typed_record_uri(IDENT)
        with patch.object(server, "rpc", return_value=self.version("pinned comment")):
            pinned = server.issue_detail(ref, WEST, False, canonical=True)
        for result in ({"bead": self.raw(revision=REV + 1), "lease": {"holder": "newer"}},
                       {"bead": self.raw(id="unrelated"), "lease": {"holder": "wrong"}},
                       server.PlugError("busy", "temporarily unavailable", True)):
            with self.subTest(result=result), patch.object(server, "rpc", side_effect=[result]) as read:
                self.assertEqual(server.issue_detail(ref, WEST, True, canonical=True), pinned)
                self.assertEqual(self.cache.lease_cache, {})
                self.assertEqual(read.call_args.args[0], "bead.get")
        with patch.object(server, "rpc", return_value={"bead": self.raw(), "lease": {"holder": "current"}}):
            recovered = server.issue_detail(ref, WEST, True, canonical=True)
        self.assertEqual(recovered["comments"], pinned["comments"])
        self.assertEqual(recovered["lease"], {"holder": "current"})
        self.assertIsNotNone(recovered["leaseCheckedAt"])

    def test_detail_discards_late_history_and_lease_after_same_incarnation_switch(self):
        ref = typed_record_uri(IDENT)
        for changed_method in ("history.get", "bead.get"):
            self.cache.contract_generation = GEN
            self.cache.hist.clear()
            with self.subTest(method=changed_method):
                def change_contract(method, *args, **kwargs):
                    if method == changed_method:
                        self.cache.contract_generation += 1
                        self.cache.hist.clear()
                        self.cache.lease_cache.clear()
                    if method == "history.get":
                        return self.version("private")
                    return {"bead": self.raw(), "lease": {"holder": "private"}}

                with patch.object(server, "rpc", side_effect=change_contract):
                    with self.assertRaisesRegex(server.PlugError, "^scope_changed"):
                        server.issue_detail(ref, WEST, True, canonical=True)
                self.assertEqual(self.cache.hist, {})
                self.assertEqual(self.cache.lease_cache, {})

    def test_typed_feed_coalesces_shared_entries_without_exporting_scope_private_payload(self):
        for scope in (WEST, EAST):
            self.cache.hist[server.history_key(IDENT, REV, scope)] = {
                "inc": INC, "comments": [{"time": self.later, "body": "Shared comment"}],
            }
        items = self.items(createdAt=self.earlier, closedAt=self.later, cls="done")
        items[1]["closeReason"] = "Visible in one scope"
        feed = self.cache.build_feed(items)
        self.assertCountEqual([event["kind"] for event in feed], ("created", "closed", "comment"))
        refs = sorted(server.adapter.scope_uri(scope) for scope in (WEST, EAST))
        for event in feed:
            self.assertEqual(event["nodeId"], typed_record_uri(IDENT))
            self.assertEqual(event["scopeNodes"], refs)
            self.assertEqual(event["scopeKeys"], sorted((WEST, EAST)))
        close = next(event for event in feed if event["kind"] == "closed")
        self.assertIsNone(close["text"])
        self.assertNotIn("Visible in one scope", json.dumps(feed))

    def test_superseded_link_history_retries_at_the_previous_record_revision(self):
        target = "workflow/item/target"
        retained = {"to": {"id": target, "branch": 0}, "kind": "related"}
        target_row = {**self.raw(), "id": target}
        self.cache.known = {WEST}
        self.cache.projects = {WEST: {"raw": [self.raw(), target_row]}}
        self.cache.loaded_once = True
        self.cache.last_ok_at = self.earlier
        self.cache.hist_incarnation = INC

        # Observe the add and remove without running any intervening history.
        for step, links in ((1, [{**retained, "from": IDENT}]), (2, [])):
            refresh = server.ProjectRefresh({"incarnation": INC, "revision": PIN + step}, [WEST])
            refresh.staged[WEST] = {
                "raw": [self.raw(revision=REV + step, links=links), target_row], "ontology": {},
            }
            refresh.commit()
        self.cache.rebuild()
        board = json.loads(self.cache.snapshot)
        self.assertEqual((board["plug"]["status"], board["plug"]["revision"]), ("live", PIN + 2))
        self.assertFalse([e for e in board["feed"] if e["kind"] == "link"])

        previous = REV + 1
        jobs = [job for job in self.cache.hist_queue.items() if job[1] == (previous, WEST, INC)]
        self.assertEqual(len(jobs), 1, "the obsolete source version still needs one shared proof")
        job, = jobs
        failure = server.PlugError("busy", "fixture retained history busy", True)
        with patch.object(server.time, "monotonic", return_value=100), patch.object(server, "rpc", side_effect=failure):
            self.assertTrue(server._backfill_history_job(job, GEN, defer_retry=True))
        self.assertEqual(self.cache.hist_retries[job[0]][job[1]],
                         (1, 100 + server.HISTORY_RETRY_DELAYS[0]))
        self.assertEqual(json.loads(self.cache.snapshot)["plug"]["revision"], PIN + 2)

        result = {"ref": {"id": IDENT, "branch": 0}, "revision": previous,
                  "body": {"id": IDENT, "revision": previous, "links": [retained]}}
        with patch.object(server, "rpc", return_value=result) as read:
            self.assertTrue(server._backfill_history_job(job, GEN, defer_retry=True))
        read.assert_called_once_with("history.get",
                                     {"ref": {"id": IDENT}, "asOf": {"incarnation": INC, "revision": previous}},
                                     project=WEST)
        self.cache.persist_hist()
        self.assertNotIn(server.history_key(IDENT, previous, WEST), self.cache.hist)
        self.cache.rebuild()
        events = [e for e in json.loads(self.cache.snapshot)["feed"] if e["kind"] == "link"]
        self.assertCountEqual([(e["op"], e["revision"], e["to"]) for e in events],
                              [("added", previous, target), ("removed", REV + 2, target)])

        # If both endpoints stop belonging to the same cohort while the
        # historical read is in flight, its completion cannot add a proof.
        self.cache.hist_queue[job[0]] = job[1]

        def revoke(*args, **kwargs):
            refresh = server.ProjectRefresh({"incarnation": INC, "revision": PIN + 3}, [WEST])
            refresh.staged[WEST] = {"raw": [self.raw(revision=REV + 2)], "ontology": {}}
            refresh.commit()
            return result

        with patch.object(server, "rpc", side_effect=revoke):
            self.assertFalse(server._backfill_history_job(job, GEN, defer_retry=True))
        self.assertNotIn(job[0], self.cache.hist_queue)
        self.assertNotIn(server.history_key(IDENT, previous, WEST), self.cache.hist)
        self.cache.rebuild()
        self.assertFalse([e for e in json.loads(self.cache.snapshot)["feed"] if e["kind"] == "link"])

    def test_a_pre_upgrade_typed_history_entry_can_backfill_locality(self):
        target = "workflow/item/target"
        retained = {"to": {"id": target, "branch": 0}, "kind": "related"}
        self.cache.known = {WEST}
        self.cache.projects = {}
        self.cache.loaded_once = True
        self.cache.last_ok_at = self.earlier
        for ident in (IDENT, target):
            self.cache.hist[server.history_key(ident, REV, WEST)] = server.hist_entry({}, INC)
        refresh = server.ProjectRefresh({"incarnation": INC, "revision": PIN}, [WEST])
        refresh.staged[WEST] = {
            "raw": [self.raw(links=[{**retained, "from": IDENT}]), {**self.raw(), "id": target}], "ontology": {},
        }
        refresh.commit()
        self.cache.rebuild()
        self.assertTrue(all(item["historyLoaded"] for item in json.loads(self.cache.snapshot)["items"]))
        self.assertFalse([node for node in json.loads(self.cache.domain_graph)["@graph"]
                          if node.get("pl:source") == "history.query.link"])

        source_key, target_key = (server.history_job_key(ident, WEST) for ident in (IDENT, target))
        self.assertEqual(set(self.cache.hist_queue), {source_key, target_key})
        job = source_key, self.cache.hist_queue[source_key]
        result = {"ref": {"id": IDENT, "branch": 0}, "revision": REV,
                  "body": {"id": IDENT, "revision": REV, "links": [retained]}}
        floor = REV + 1
        expired = server.PlugError("cursor_expired", "fixture history floor", details={"floor": floor})
        with patch.object(server, "rpc", side_effect=[expired, result]) as read:
            self.assertTrue(server._backfill_history_job(job, GEN, defer_retry=True))
        self.assertEqual([call.args[1]["asOf"]["revision"] for call in read.call_args_list], [REV, floor])
        self.cache.rebuild()
        edge, = [node for node in json.loads(self.cache.domain_graph)["@graph"]
                 if node.get("pl:source") == "history.query.link"]
        self.assertEqual(edge["pl:to"], {"@id": typed_record_uri(target)})
        # Even a row with no embedded candidates can have retained outgoing links.
        self.assertEqual(set(self.cache.hist_queue), {target_key})
        empty = {"ref": {"id": target}, "revision": REV, "body": {"id": target, "revision": REV}}
        with patch.object(server, "rpc", return_value=empty):
            self.assertTrue(server._backfill_history_job((target_key, self.cache.hist_queue[target_key]), GEN,
                                                         defer_retry=True))
        self.assertFalse(self.cache.hist_queue)

    def test_only_mapped_and_currently_authorized_observations_survive(self):
        obs = {
            "kind": "status", "id": IDENT, "revision": 9, "time": self.earlier,
            "from": "open", "to": "done", "toClass": "done", "scopeNode": "retained-old-name",
        }
        events = [{**obs, "project": scope} for scope in (WEST, "retained-old-name", WRONG)]
        self.cache.hist[server.history_key(IDENT, 9, WEST)] = {
            "inc": INC, "closedAt": self.earlier, "closeReason": "Earlier close",
        }
        close, = self.cache.build_feed(self.items(), observations=events)
        self.assertEqual((close["kind"], close["revision"], close["text"]), ("closed", 9, "Earlier close"))
        self.assertEqual(close["scopeNodes"], [server.adapter.scope_uri(WEST)])

        # A move or grant revocation removes the old attribution rather than
        # reattaching it to the record's other membership.
        self.cache.diff(WEST, [self.raw()], [], {}, observations=events)
        self.assertEqual(self.cache.build_feed(self.items(), observations=events), [])

    def test_pending_cross_project_replay_is_retired_when_target_leaves_the_cohort(self):
        target = "workflow/item/target"
        old_name = "retained-old-name"
        event = {"kind": "link", "id": IDENT, "project": old_name, "revision": REV,
                 "_previousRevision": REV - 1, "time": self.earlier,
                 "op": "added", "to": target, "linkKind": "related"}
        self.cache.hello = {"incarnation": INC, "authMode": "anonymous"}
        self.cache.loaded_once = True
        self.cache.aliases = {old_name: WEST}
        self.cache.feed_to_map = {"generation": GEN, "incarnation": INC, "publishedPin": REV,
                                  "sourcePin": REV, "changes": [event]}
        staged = {WEST: {"raw": [self.raw()], "ontology": {}},
                  EAST: {"raw": [self.raw(id=target)], "ontology": {}}, WRONG: {"raw": [], "ontology": {}}}
        self.cache.projects = staged
        self.assertEqual(self.cache.qualify_observations([], staged, {"incarnation": INC, "revision": PIN},
                                                        typed=True), [])
        self.assertIsNotNone(self.cache.feed_replay)
        self.assertEqual(len(self.cache.feed_replay.pending), 1)

        def revoke_target_in_flight(*args):
            next_pin = {"incarnation": INC, "revision": PIN + 1}
            self.cache.projects = {**staged, EAST: {"raw": [], "ontology": {}}}
            self.cache.qualify_observations([], self.cache.projects, next_pin, typed=True)
            self.cache.global_rev = PIN + 1
            self.cache.published_plug = {**next_pin, "contractGeneration": GEN}
            return REV

        with patch.object(server, "verify_replay_event", side_effect=revoke_target_in_flight) as verify:
            self.assertTrue(server.replay_one_feed_event())
            verify.assert_called_once()
        self.assertIsNone(self.cache.feed_replay)
        self.cache.qualify_observations([], staged, {"incarnation": INC, "revision": PIN + 2}, typed=True)
        self.assertEqual(self.cache.observed, [])
        self.assertIsNone(self.cache.feed_replay)

    def test_typed_feed_preserves_reopen_and_distinct_closes_at_equal_timestamps(self):
        events = []
        before = self.raw(revision=9, status="open")
        for revision, status in ((10, "closed"), (11, "open"), (12, "closed"), (13, "open")):
            after = self.raw(revision=revision, status=status)
            if status == "closed":
                for scope in (WEST, EAST):
                    self.cache.hist[server.history_key(IDENT, revision, scope)] = {
                        "inc": INC, "closedAt": self.earlier, "closeReason": f"Close {revision}",
                    }
            for scope in (WEST, EAST):
                self.cache.diff(scope, [before], [after], {}, observations=events)
            before = after
        feed = self.cache.build_feed(self.items(revision=13), observations=events)
        self.assertCountEqual([(event["revision"], event["text"]) for event in feed if event["kind"] == "closed"],
                              [(10, "Close 10"), (12, "Close 12")])
        self.assertCountEqual([event["revision"] for event in feed if event["kind"] == "status"], [11, 13])
        self.assertTrue(all(event["scopeKeys"] == sorted((WEST, EAST)) for event in feed))

    def test_publication_preserves_occurrence_id_and_revokes_old_attribution(self):
        event = {"kind": "status", "id": IDENT, "revision": REV, "time": self.later,
                 "from": "closed", "to": "open", "toClass": "todo"}
        self.cache.observed = [{**event, "project": scope} for scope in (WEST, EAST)]
        self.cache.loaded_once = True
        self.cache.last_persist = datetime.now(timezone.utc).timestamp()

        def publication():
            self.cache.rebuild()
            return json.loads(self.cache.snapshot), json.loads(self.cache.domain_graph)["@graph"]

        snapshot, graph = publication()
        change, = [node for node in graph if node["@type"] == "pl:Change"]
        edges = [node["pl:to"]["@id"] for node in graph if node.get("pl:source") == "console.feed"]
        refs = [server.adapter.scope_uri(scope) for scope in (WEST, EAST)]
        self.assertCountEqual(edges, refs)
        self.assertCountEqual(snapshot["feed"][0]["scopeNodes"], refs)
        self.assertEqual(change["pl:target"], {"@id": typed_record_uri(IDENT)})

        self.cache.projects.pop(WEST)
        snapshot, graph = publication()
        remaining, = [node for node in graph if node["@type"] == "pl:Change"]
        self.assertEqual(remaining["@id"], change["@id"])
        self.assertEqual(snapshot["feed"][0]["scopeNodes"], [server.adapter.scope_uri(EAST)])
        self.assertEqual(remaining["pl:scopeNodes"], [{"@id": server.adapter.scope_uri(EAST)}])
        self.assertNotIn(server.adapter.scope_uri(WEST), json.dumps(graph))


if __name__ == "__main__":
    unittest.main()
