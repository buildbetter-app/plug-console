"""Exercise typed poll recovery through stock JSON-RPC replies on loopback."""

import json
import os
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from tests.test_blocker_fencing import StopPolling
from tests.test_invariants import load_server
from tests.test_marked_server import (
    EMPTY_ID, FakePlug, MAIN_ID, MARKED_REV, TYPED_SESSION, wire_error,
)


THIRD_ID = "dddddddddddddddddddddddddddddddd"


class WireRacePlug(FakePlug):
    def __init__(self, *, three=False):
        super().__init__(marked=True)
        if three:
            self.scope_names[THIRD_ID] = "Third synthetic scope"
        self.fault = lambda *_: None
        self.source_revision = 4

    def dispatch(self, method, params):
        ident = params.get("_meta", {}).get("scope", {}).get("id")
        fault = self.fault(method, ident, params)
        if fault is not None:
            return fault
        reply = super().dispatch(method, params)
        if method == "ontology.get" and "result" in reply:
            reply["result"]["revision"] = self.source_revision
        return reply


class TypedLivenessRegressions(unittest.TestCase):
    def poll(self, plug, steps, transition, *, staged=None, presence=30, record_scopes=4):
        self.addCleanup(plug.close)
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        inventory = directory / "scopes.json"
        inventory.write_text(json.dumps([plug.scope(ident) for ident in (staged or plug.scope_names)]))
        self.enterContext(patch.dict(os.environ, {"PLUG_CONSOLE_SCOPES": str(inventory)}))
        server = load_server()
        host, port = plug.httpd.server_address
        self.enterContext(patch.multiple(
            server, STATE=str(directory / "state"), PLUG_URL=f"http://{host}:{port}/rpc/v1",
            SCOPE_MODE="auto", POLL_SECONDS=10, PRESENCE_SECONDS=presence, DISCOVERY_SECONDS=600,
            RECORD_SCOPES_PER_POLL=record_scopes, TYPED_POLL_SECONDS=10,
        ))
        if presence != 30:
            self.enterContext(patch.object(server, "TYPED_EMPTY_PRESENCE_SECONDS", presence))
        store = self.store = server.Store()
        self.enterContext(patch.object(server, "store", store))
        elapsed = 0
        samples = []

        def sleep(seconds):
            nonlocal elapsed
            snapshot = json.loads(store.snapshot or b"{}")
            status = store.plug_status()
            samples.append((elapsed, seconds, snapshot, status, store.healthy(status)))
            if len(samples) == steps:
                raise StopPolling()
            elapsed += seconds
            with plug.lock:
                extra = transition(len(samples), store)
            elapsed += extra or 0

        clock = SimpleNamespace(time=lambda: 1_800_000_000 + elapsed,
                                monotonic=lambda: elapsed, sleep=sleep)
        with patch.multiple(server, time=clock, now_iso=lambda: server.iso(
                datetime.fromtimestamp(clock.time(), timezone.utc))), self.assertRaises(StopPolling):
            server.poll_loop()
        return samples

    def test_generic_inventory_error_does_not_withdraw_or_count_as_movement(self):
        plug = WireRacePlug()

        def transition(step, store):
            if step == 1:
                store.inventory_at = -600
                plug.fault = lambda method, ident, _: (
                    wire_error(-32603, "internal_error") if method == "ontology.get" and ident else None)
            if step == 2:
                plug.fault = lambda *_: None

        initial, stale, recovered = self.poll(plug, 3, transition)
        self.assertEqual(stale[2]["items"], initial[2]["items"])
        self.assertEqual(stale[3]["revision"], MARKED_REV)
        self.assertEqual(stale[3]["contractGeneration"], initial[3]["contractGeneration"])
        self.assertEqual(stale[3]["status"], "stale")
        self.assertIn("internal_error", stale[3]["error"])
        self.assertFalse(stale[3].get("refreshing", False))
        self.assertFalse(stale[4])
        self.assertGreaterEqual(stale[1], 5)
        calls = plug.recorded_calls()
        error = next(i for i, call in enumerate(calls) if call.error == "internal_error")
        self.assertEqual(calls[error + 1].method, "view.run")
        self.assertEqual(calls[error + 1].scope, calls[error].scope)
        self.assertEqual(recovered[3]["status"], "live")
        self.assertEqual(recovered[3]["contractGeneration"], initial[3]["contractGeneration"])

    def test_page_one_cursor_invalid_preserves_board_and_uses_movement_retry(self):
        plug = WireRacePlug()
        failures = []

        def fault(method, ident, params):
            if method == "bead.blocked" and not failures:
                failures.append((ident, params.get("cursor")))
                plug.revision += 1
                return wire_error(-32018, "cursor_invalid")
            return None

        def transition(step, _):
            if step == 1:
                plug.revision += 1
                plug.fault = fault

        initial, stale, recovered = self.poll(plug, 3, transition)
        self.assertEqual(failures, [(MAIN_ID, None)])
        self.assertEqual(stale[2]["items"], initial[2]["items"])
        self.assertEqual(stale[3]["revision"], MARKED_REV)
        self.assertTrue(stale[3].get("refreshing"))
        self.assertTrue(stale[4])
        self.assertEqual(stale[1], 1)
        self.assertEqual(recovered[3]["revision"], MARKED_REV + 2)

    def test_cool_idle_time_does_not_spend_deadline_and_retries_do_not_reset_it(self):
        plug = WireRacePlug()

        def fault(method, ident, params):
            if method == "bead.blocked":
                plug.revision += 1
                return wire_error(-32018, "cursor_invalid")
            return None

        def transition(step, _):
            if step == 1:
                return 100
            if step == 2:
                plug.revision += 1
                plug.fault = fault
            if step == 3:
                return 59
            if step == 4:
                return 1
            if step == 5:
                plug.fault = lambda *_: None

        initial, idle, lag, at_deadline, expired, recovered = self.poll(plug, 6, transition)
        self.assertTrue(initial[4])
        self.assertTrue(idle[4])
        self.assertTrue(lag[4])
        self.assertTrue(at_deadline[4])
        self.assertFalse(expired[4])
        self.assertTrue(recovered[4])
        self.assertEqual(lag[3]["errorSince"], expired[3]["errorSince"])
        self.assertGreater(recovered[3]["revision"], lag[3]["revision"])

    def test_a_newly_admitted_scope_waits_for_its_cohort_without_fencing_the_board(self):
        plug = WireRacePlug()
        failed = False

        def fault(method, ident, params):
            nonlocal failed
            if method == "bead.blocked" and ident == THIRD_ID and not failed:
                failed = True
                plug.revision += 1
                return wire_error(-32018, "cursor_invalid")
            return None

        def transition(step, store):
            if step == 1:
                store.inventory_at = -600
                plug.scope_names[THIRD_ID] = "New synthetic scope"
                plug.revision += 1
                plug.fault = fault

        initial, stale, recovered = self.poll(plug, 3, transition)
        self.assertTrue(failed)
        self.assertEqual(stale[2]["projects"], initial[2]["projects"])
        self.assertEqual(stale[3]["contractGeneration"], initial[3]["contractGeneration"])
        self.assertEqual(stale[3]["status"], "stale")
        self.assertTrue(stale[4])
        self.assertIn("project/" + THIRD_ID, {p["name"] for p in recovered[2]["projects"]})
        self.assertTrue(recovered[4])

    def test_affirmative_presence_denial_fences_the_old_scope(self):
        plug = WireRacePlug()

        def transition(step, _):
            if step == 1:
                del plug.scope_names[EMPTY_ID]

        initial, denied = self.poll(plug, 2, transition, presence=10)
        self.assertFalse(denied[4])
        self.assertGreater(denied[3]["contractGeneration"], initial[3]["contractGeneration"])
        self.assertEqual([p["name"] for p in denied[2]["projects"]], ["project/" + MAIN_ID])
        self.assertTrue(any(call.method == "presence.list" and call.error == "not_found"
                            for call in plug.recorded_calls()))

    def test_presence_keeps_sampling_the_visible_board_during_blocker_retries(self):
        plug = WireRacePlug()
        presence_error = False

        def fault(method, ident, params):
            if method == "bead.blocked":
                plug.revision += 1
                return wire_error(-32018, "cursor_invalid")
            if method == "presence.list" and presence_error:
                return wire_error(-32603, "internal_error")
            return None

        def transition(step, _):
            nonlocal presence_error
            if step == 1:
                plug.revision += 1
                plug.fault = fault
                presence_error = True
            if step == 3:
                presence_error = False
                return 11

        initial, first_retry, failed_presence, refreshed = self.poll(plug, 4, transition, presence=11)
        self.assertTrue(first_retry[3].get("refreshing"))
        for _, _, snap, status, _ in (initial, failed_presence, refreshed):
            self.assertEqual(status["revision"], MARKED_REV)
            main = next(p for p in snap["projects"] if p["name"] == "project/" + MAIN_ID)
            self.assertTrue(main["presenceOk"])
            self.assertEqual(main["presence"][0]["sessionId"], TYPED_SESSION)
        original_at, failed_at, fresh_at = [
            next(p["presenceAt"] for p in sample[2]["projects"] if p["presence"])
            for sample in (initial, failed_presence, refreshed)]
        self.assertEqual(original_at, failed_at)
        self.assertLess(original_at, fresh_at)

    def test_typed_idle_rechecks_empty_scopes_less_often(self):
        plug = WireRacePlug()
        starts_after_first_publication = []

        def transition(step, _store):
            if step == 1:
                # The fake lock is held while this transition records the boundary.
                starts_after_first_publication.append(len(plug.calls))

        samples = self.poll(plug, 10, transition)
        refreshes = [call.scope["id"] for call in plug.recorded_calls()[starts_after_first_publication[0]:]
                     if call.method == "presence.list"]
        self.assertEqual(refreshes.count(MAIN_ID), 3)
        self.assertEqual(refreshes.count(EMPTY_ID), 1)
        self.assertTrue(all(p["presenceOk"] for _, _, snap, _, _ in samples for p in snap["projects"]))

    def test_catchup_after_write_swarm_refreshes_presence_for_empty_scopes(self):
        plug = WireRacePlug()

        def transition(step, _store):
            if step == 1:
                plug.revision += 8

        initial, recovered = self.poll(plug, 2, transition)
        self.assertEqual(recovered[3]["revision"], MARKED_REV + 8)
        for before, after in zip(initial[2]["projects"], recovered[2]["projects"], strict=True):
            self.assertEqual(before["name"], after["name"])
            self.assertTrue(after["presenceOk"])
            self.assertGreater(after["presenceAt"], before["presenceAt"])

    def test_inventory_race_cannot_discard_a_blocker_pinned_cohort(self):
        plug = WireRacePlug()
        raced = []

        def fault(method, ident, _params):
            if method == "ontology.get" and ident and not raced:
                raced.append(plug.revision)
                plug.revision += 1
                return wire_error(-32603, "internal_error")
            return None

        def transition(step, store):
            if step == 2:
                plug.revision += 1
            if step == 3:
                store.inventory_at = -600
                plug.fault = fault

        samples = self.poll(plug, 7, transition, record_scopes=1)
        revisions = [sample[3]["revision"] for sample in samples]
        self.assertIn(MARKED_REV + 1, revisions)
        self.assertEqual(raced, [MARKED_REV + 1])
        self.assertEqual(revisions[-1], MARKED_REV + 2)
        calls = plug.recorded_calls()
        race_index = next(i for i, call in enumerate(calls) if call.error == "internal_error")
        pinned_reads = [call for call in calls[:race_index] if call.method == "history.query"
                        and call.params["asOf"]["revision"] == MARKED_REV + 1]
        self.assertEqual({call.scope["id"] for call in pinned_reads}, {MAIN_ID, EMPTY_ID})

    def run_cold_source_case(self, *, changes_source):
        plug = WireRacePlug(three=True)
        failed = False

        def fault(method, ident, _params):
            nonlocal failed
            if method == "ontology.get" and ident == THIRD_ID and not failed:
                failed = True
                plug.revision += 1
                if changes_source:
                    plug.source_revision = plug.revision
                return wire_error(-32603, "internal_error")
            return None

        plug.fault = fault
        waiting, complete = self.poll(plug, 2, lambda *_: None)
        self.assertEqual(waiting[1], 1)
        self.assertIsNone(waiting[3]["revision"])
        self.assertEqual(complete[3]["revision"], MARKED_REV + 1)
        self.assertEqual(len(complete[2]["projects"]), 3)
        calls = plug.recorded_calls()
        failed_at = next(i for i, call in enumerate(calls) if call.error == "internal_error")
        self.assertEqual(calls[failed_at + 1].method, "view.run")
        scoped_reads = [call.scope["id"] for call in calls
                        if call.method == "ontology.get" and call.scope and call.error is None]
        self.assertEqual(scoped_reads.count(EMPTY_ID), 2 if changes_source else 1)
        self.assertEqual({report["revision"] for report in self.store.ontology_reports.values()},
                         {plug.source_revision})

    def test_cold_retry_resumes_qualified_ontology_prefix_at_same_source(self):
        self.run_cold_source_case(changes_source=False)

    def test_cold_retry_discards_ontology_prefix_when_source_changes(self):
        self.run_cold_source_case(changes_source=True)


if __name__ == "__main__":
    unittest.main()
