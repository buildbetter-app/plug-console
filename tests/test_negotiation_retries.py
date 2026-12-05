"""Exercise a periodic handshake against a previously published typed board."""

import json
import tempfile
import unittest
from unittest.mock import patch

from tests.test_invariants import load_server


server = load_server()


class StopPoll(BaseException):
    pass


class NegotiationRetryTests(unittest.TestCase):
    scope = "project/fixture"

    def setUp(self):
        self.enterContext(patch.object(server, "STATE", self.enterContext(tempfile.TemporaryDirectory())))
        self.store = server.Store()
        self.enterContext(patch.object(server, "store", self.store))
        self.enterContext(patch.object(server, "adapter", server.LegacyPlugAdapter()))
        self.hello = {"incarnation": "ledger", "methodsHash": "stock", "authMode": "anonymous",
                      "ontologyRevision": 3}
        self.caps = {"typedScopeSelectors": True}
        self.rpc = self.enterContext(patch.object(server, "rpc"))

    def publish(self):
        self.rpc.side_effect = [self.hello, self.caps]
        server.handshake()
        self.store.inventory = {self.scope: "fixture"}
        self.store.known = {self.scope}
        self.store.projects = {self.scope: {"raw": [], "ontology": {}, "fullAt": server.time.time()}}
        self.store.inventory_at = server.time.monotonic()
        self.store.global_rev = 17
        self.store.loaded_once = True
        self.store.error = None
        self.store.rebuild()
        self.assertEqual(self.store.plug_status()["status"], "live")

    def test_periodic_poll_retains_publication_and_recovers_on_next_handshake(self):
        for mode in ("auto", "typed"):
            for failure in ("busy", "unreachable"):
                for method in ("server.hello", "node.capabilities"):
                    with self.subTest(mode=mode, failure=failure, method=method), patch.object(server, "SCOPE_MODE", mode):
                        self.publish()
                        generation = self.store.contract_generation
                        error = server.PlugError(failure, "temporary", True)
                        replies = [error] if method == "server.hello" else [self.hello, error]
                        self.rpc.side_effect = replies + [self.hello, self.caps]
                        states = []

                        def on_sleep(_seconds):
                            snap = json.loads(self.store.snapshot)
                            plug = self.store.plug_status()
                            states.append((plug["status"], plug["revision"], plug["contractGeneration"],
                                           [p["name"] for p in snap["projects"]]))
                            if len(states) == 2 or self.store.contract_mode is None:
                                raise StopPoll()

                        pin = {"incarnation": "ledger", "revision": 17}
                        with patch.object(server, "head_probe", return_value=(pin, None, False)), \
                                patch.object(server, "refresh_presence"), patch.object(server.time, "sleep", on_sleep), \
                                self.assertRaises(StopPoll):
                            server.poll_loop()
                        self.assertEqual(states, [(state, 17, generation, [self.scope]) for state in ("stale", "live")])

    def test_inconclusive_probe_with_changed_hello_or_explicit_refusal_fences(self):
        for replacement, reply in [
            ({"incarnation": "next"}, server.PlugError("unreachable", "temporary", True)),
            ({"methodsHash": "other"}, server.PlugError("busy", "temporary", True)),
            ({"ontologyRevision": 4}, server.PlugError("busy", "temporary", True)),
            ({"defaultScope": {"type": "project", "id": "fixture"}}, server.PlugError("busy", "temporary", True)),
            ({"authMode": "token"}, server.PlugError("busy", "temporary", True)),
            ({}, {"typedScopeSelectors": False}),
        ]:
            with self.subTest(replacement=replacement):
                self.publish()
                self.rpc.side_effect = [{**self.hello, **replacement}, reply]
                with self.assertRaisesRegex(server.PlugError, "scope_mode_unknown"):
                    server.handshake()
                self.assertIsNone(self.store.contract_mode)
                self.assertEqual(self.store.plug_status()["status"], "down")
