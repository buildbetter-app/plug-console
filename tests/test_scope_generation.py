"""Publication and persistence barriers around scope contract changes."""

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tests.test_invariants import load_server


server = load_server()


class GenerationTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(server, "STATE", str(self.directory)))
        self.current = server.Store()
        self.enterContext(patch.object(server, "store", self.current))
        self.enterContext(patch.object(server, "adapter", server.LegacyPlugAdapter()))
        self.hello = {"incarnation": "ledger"}
        self.enterContext(patch.object(server, "negotiate_scope", return_value=(self.hello, "typed")))

    def test_only_sealed_and_authorized_names_carry_feed_across_cutover(self):
        with patch.object(server, "negotiate_scope",
                          return_value=({**self.hello, "defaultProject": "old"}, "legacy")):
            server.handshake()
        self.current.global_rev = 8
        self.current.loaded_once = True
        self.current.observed = [{"id": name, "project": name, "revision": 8}
                                 for name in ("old", "unqualified", "removed")]
        self.current.rebuild()
        server.handshake()
        self.assertEqual(self.current.observed, [])
        with patch.object(server.typed_inventory, "discover_with_aliases",
                          return_value=({"team/123": "renamed"}, {"old": "team/123", "removed": "team/456"})):
            server.refresh_inventory()
        self.assertEqual(self.current.observed, [])
        self.assertEqual(self.current.known, {"team/123"})
        pin = {"incarnation": "ledger", "revision": 9}
        refresh = server.ProjectRefresh(pin, ["team/123"])
        refresh.staged["team/123"] = {"raw": [{"id": name, "revision": 9}
                                             for name in ("old", "unqualified", "removed")], "ontology": {}}
        refresh.commit()
        self.assertEqual(self.current.observed, [{"id": "old", "project": "team/123", "revision": 8}])

    def test_interrupted_cleanup_drops_old_discovery_before_reuse(self):
        (self.directory / "scope-contract.json").write_text('{"mode":"resetting","generation":4}')
        (self.directory / "projects.json").write_text('{"known":[],"negative":{"retired":1}}')
        cold = server.Store()
        with patch.object(server, "store", cold):
            server.handshake()
        self.assertEqual(cold.negative, {})
        self.assertGreater(cold.contract_generation, 4)
        self.assertFalse((self.directory / "projects.json").exists())

    def test_earlier_cohort_cannot_commit_on_identical_incarnation_and_revision(self):
        pin = {"incarnation": "ledger", "revision": 10}
        refresh = server.ProjectRefresh(pin, [])
        server.handshake()
        self.assertFalse(refresh.accepts(pin, []))
        with self.assertRaisesRegex(server.PlugError, "scope_changed"):
            refresh.commit()
        self.assertIsNone(self.current.global_rev)
        self.assertEqual(json.loads(self.current.snapshot)["items"], [])
