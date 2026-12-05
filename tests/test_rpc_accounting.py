"""The scheduled inventory's bare ontology.get must not inflate RPC errors."""
import importlib.util
import json
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch


def refusal(number, code):
    return json.dumps({"error": {"code": number, "message": code,
                                 "data": {"code": code, "retryable": False}}}).encode()


class RpcAccountingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.state = Path(cls.enterClassContext(tempfile.TemporaryDirectory()))
        spec = importlib.util.spec_from_file_location(
            "console_rpc_accounting_test", Path(__file__).resolve().parents[1] / "server.py")
        cls.server = importlib.util.module_from_spec(spec)
        with patch.dict(os.environ, {"PLUG_CONSOLE_STATE": str(cls.state)}):
            spec.loader.exec_module(cls.server)

    def setUp(self):
        self.context = threading.local()
        self.stats = {"calls": 0, "errors": 0, "busy": 0, "expectedRefusals": 0, "lastMs": 0}
        self.enterContext(patch.multiple(self.server, _read_context=self.context, rpc_stats=self.stats,
                                         cooldown={"until": 0.0, "step": 0}))

    def result(self, method, raw):
        with self.assertRaises(self.server.PlugError):
            self.server._rpc_result(method, raw)

    def test_inventory_default_probe_refusal_is_expected(self):
        self.context.inventory_probe = True
        self.result("ontology.get", refusal(-32060, "scope_selector_required"))
        self.assertEqual((self.stats["errors"], self.stats["expectedRefusals"]), (0, 1))

    def test_same_refusal_outside_the_probe_is_an_error(self):
        self.result("ontology.get", refusal(-32060, "scope_selector_required"))
        self.assertEqual((self.stats["errors"], self.stats["expectedRefusals"]), (1, 0))

    def test_other_probe_failures_remain_errors(self):
        self.context.inventory_probe = True
        self.result("ontology.get", refusal(-32603, "internal_error"))
        self.result("presence.list", refusal(-32060, "scope_selector_required"))
        self.assertEqual((self.stats["errors"], self.stats["expectedRefusals"]), (2, 0))


if __name__ == "__main__":
    unittest.main()
