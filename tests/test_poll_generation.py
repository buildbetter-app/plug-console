"""Poll and discovery work must finish in the generation that scheduled it."""

from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tests.test_invariants import load_server


server = load_server()


class StopLoop(BaseException):
    pass


class PollGenerationTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(server, "STATE", self.enterContext(tempfile.TemporaryDirectory())))
        self.store = server.Store()
        self.enterContext(patch.object(server, "store", self.store))
        self.enterContext(patch.object(server, "adapter", server.LegacyPlugAdapter()))
        self.store.contract_mode = "legacy"
        self.store.incarnation = "ledger"
        self.store.hello = {"defaultProject": "work", "incarnation": "ledger"}
        self.store.known = {"work"}

    def switch_contract(self):
        with self.store.publication_lock, self.store.lock:
            self.store.retire_contract()
            self.store.contract_mode = "typed"
            self.store.hello = {"incarnation": "ledger"}
            self.store.incarnation = "ledger"

    def interrupted_poll(self, partial):
        pin = {"incarnation": "ledger", "revision": 1}
        self.enterContext(patch.object(server, "handshake"))
        self.enterContext(patch.object(server, "head_probe", return_value=(pin, None, True)))
        self.enterContext(patch.object(server.ProjectRefresh, "commit"))
        if partial:
            def interrupt_advance():
                self.switch_contract()
                return False
            self.enterContext(patch.object(server.ProjectRefresh, "advance", side_effect=interrupt_advance))
        else:
            self.enterContext(patch.object(server.ProjectRefresh, "advance", return_value=True))
            self.enterContext(patch.object(self.store, "persist_observed", side_effect=self.switch_contract))
        inventory = self.enterContext(patch.object(server, "refresh_inventory", side_effect=StopLoop))
        sleep = self.enterContext(patch.object(server.time, "sleep", side_effect=StopLoop))
        with self.assertRaises(StopLoop):
            server.poll_loop()
        self.assertFalse(self.store.loaded_once)
        self.assertIsNone(self.store.last_ok_at)
        inventory.assert_called_once()
        sleep.assert_not_called()

    def test_contract_retired_before_scope_selection_never_sends_a_bare_head(self):
        # A detail-triggered rejection can retire a completed handshake before
        # the poller acquires the store lock to choose its primary scope.
        def retire_after_first_handshake():
            if self.store.contract_mode is None:
                raise StopLoop()
            with self.store.publication_lock, self.store.lock:
                self.store.retire_contract()

        self.enterContext(patch.object(server, "handshake", side_effect=retire_after_first_handshake))
        head = self.enterContext(patch.object(server, "head_probe", side_effect=StopLoop))
        with self.assertRaises(StopLoop):
            server.poll_loop()
        head.assert_not_called()

    def test_retired_partial_poll_immediately_starts_typed_inventory(self):
        self.interrupted_poll(partial=True)

    def test_retired_poll_cannot_mark_unread_generation_loaded(self):
        self.interrupted_poll(partial=False)

    def test_scheduled_legacy_discovery_cannot_overwrite_typed_inventory(self):
        self.store.global_rev = 5
        config = Path(server.STATE) / "fixture.yaml"
        config.write_text("ontology:\n  source: ontology-fixture\n")
        self.enterContext(patch.object(server, "PLUG_CONFIG", str(config)))
        self.enterContext(patch.object(server, "DISCOVER_PASEO", True))
        self.enterContext(patch.object(server, "paseo_names", return_value={"legacy-only"}))
        wire = self.enterContext(patch.object(server._opener, "open"))
        discover = server.adapter.discover_scopes
        typed_sources = ["typed project inventory"]

        def cutover_then_discover(current):
            # The old sweep was scheduled before the cutover, but hasn't
            # entered the adapter's method yet.
            self.switch_contract()
            server.adapter = server.TypedPlugAdapter()
            current.global_rev = 6
            current.error = None
            current.discovery["sources"] = list(typed_sources)
            discover(current)

        self.enterContext(patch.object(server.adapter, "discover_scopes", side_effect=cutover_then_discover))
        self.enterContext(patch.object(server.time, "sleep", side_effect=StopLoop))
        with self.assertRaises(StopLoop):
            server.discovery_loop()
        wire.assert_not_called()
        self.assertEqual(self.store.discovery["sources"], typed_sources)
        self.assertIsNone(self.store.discovery["lastSweepAt"])
        self.assertEqual(self.store.negative, {})

    def test_warm_rollback_sweeps_legacy_scopes_at_once(self):
        self.store.global_rev = 5
        sweeps = []
        def discover(store):
            sweeps.append(store.contract_generation)
            store.discovery["lastSweepAt"] = server.now_iso()

        self.enterContext(patch.object(server.adapter, "discover_scopes", side_effect=discover))
        # The first wait follows the completed legacy sweep. Cut over and roll
        # back while discovery sleeps, well within its normal ten-minute period.
        def wait(_seconds):
            if self.store.contract_generation:
                raise StopLoop()
            with self.store.publication_lock, self.store.lock:
                self.store.retire_contract()
                self.store.contract_mode = "legacy"
                self.store.global_rev = 5
                self.store.error = None

        self.enterContext(patch.object(server.time, "sleep", side_effect=wait))
        with self.assertRaises(StopLoop):
            server.discovery_loop()
        self.assertEqual(sweeps, [0, self.store.contract_generation])
