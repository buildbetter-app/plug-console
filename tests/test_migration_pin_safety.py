"""Exercise the typed migration pin with scoped, synthetic history replies."""

import json
import os
import tempfile
import unittest
from unittest.mock import patch

from tests.test_invariants import server
from tests import test_migration_activity as activity


class MigrationPinSafetyTests(unittest.TestCase):
    def setUp(self):
        state = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(server, "STATE", state))
        self.enterContext(patch.object(server, "SCOPE_MODE", "auto"))
        self.enterContext(patch.object(server, "adapter", server.LegacyPlugAdapter()))
        self.enterContext(patch.object(server, "cooldown", {"until": 0, "step": 0}))
        self.enterContext(patch.dict(os.environ))
        os.environ.pop("PLUG_CONSOLE_SCOPE_MIGRATION_PIN", None)

    def connect(self, *, pin=None, legacy=False):
        if pin:
            os.environ["PLUG_CONSOLE_SCOPE_MIGRATION_PIN"] = json.dumps(
                dict(zip(("incarnation", "revision"), pin)))
        else:
            os.environ.pop("PLUG_CONSOLE_SCOPE_MIGRATION_PIN", None)
        cache = server.Store()
        self.enterContext(patch.object(server, "store", cache))
        hello = {"incarnation": activity.INC, "authMode": "anonymous"}
        if legacy:
            hello["defaultProject"] = "alpha"
        with patch.object(server, "_rpc_exchange", side_effect=[hello, {"typedScopeSelectors": True}]):
            server.handshake()
        return cache

    def test_status_and_snapshot_name_missing_and_other_incarnation_pins(self):
        for pin, legacy, expected in (
            (None, False, "missing"),
            (("other-ledger", activity.R), False, "incarnation_mismatch"),
            ((activity.INC, activity.R), False, None),
            (None, True, None),
        ):
            with self.subTest(pin=pin, legacy=legacy):
                cache = self.connect(pin=pin, legacy=legacy)
                self.assertEqual(cache.plug_status().get("scopeMigrationPinNotice"), expected)
                cache.loaded_once = True
                cache.error = None
                cache.global_rev = activity.R + 1
                cache.last_ok_at = server.now_iso()
                cache.last_persist = server.time.time()
                cache.rebuild()
                for status in (json.loads(cache.snapshot)["plug"], cache.plug_status()):
                    self.assertEqual(status.get("scopeMigrationPinNotice"), expected)
                    self.assertEqual(status["status"], "live")
                    self.assertIsNone(status.get("error"))

    def normalize_pinned_edit(self, prior_reply):
        revision = activity.R + 1
        cache = self.connect(pin=(activity.INC, revision))
        raw = {"id": activity.ID, "type": "issue", "name": "Edited title", "revision": revision,
               "status": "in_progress", "createdAt": activity.CREATED}
        current = {"ref": {"id": activity.ID}, "revision": revision, "body": raw,
                   "createdAt": activity.AFTER, "base": False}
        with patch.object(server, "point_rpc", side_effect=[current, prior_reply]) as read:
            entry = server.read_history_entry(
                activity.ID, revision, activity.SCOPE, activity.INC, cache.contract_generation, typed=True)
        for call in read.call_args_list:
            self.assertEqual(call.args[:2], (cache.contract_generation, "history.get"))
            self.assertEqual(call.args[2]["asOf"]["incarnation"], activity.INC)
            self.assertEqual(call.args[3], activity.SCOPE)
        self.assertEqual(entry["time"], activity.AFTER)
        history = {server.history_key(activity.ID, revision, activity.SCOPE): entry}
        return cache.normalize(raw, activity.SCOPE, {}, {}, history=history, incarnation=activity.INC)

    def test_wrong_pin_does_not_hide_an_edit_after_the_real_rewrite(self):
        prior = {"id": activity.ID, "type": "issue", "name": "Previous title", "revision": activity.R,
                 "status": "in_progress", "createdAt": activity.CREATED}
        item = self.normalize_pinned_edit({"ref": {"id": activity.ID}, "revision": activity.R,
                                          "body": prior, "createdAt": activity.CUTOVER, "base": False})
        self.assertEqual(item["lastActivity"], activity.AFTER)

    def test_unavailable_prior_cannot_hide_activity_at_the_pin(self):
        for code in ("history_gone", "not_found", "cursor_expired"):
            with self.subTest(code=code):
                item = self.normalize_pinned_edit(server.PlugError(code, "prior version unavailable"))
                self.assertEqual(item["lastActivity"], activity.AFTER)
