"""Exercise cutover activity with a synthetic Plug exchange and the shipped view."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from tests.test_invariants import server


ROOT = Path(__file__).resolve().parents[1]
INC = "fixture-ledger"
SCOPE_ID = "11111111111111111111111111111111"
ID = "22222222222222222222222222222222"
SCOPE = f"project/{SCOPE_ID}"
R = 42
CREATED = "2026-11-10T10:00:00Z"
PRIOR = "2026-11-17T10:00:00Z"
RECENT = "2026-11-29T10:00:00Z"
CUTOVER = "2026-12-01T10:00:00Z"
AFTER = "2026-12-01T10:30:00Z"


class MigrationActivityTests(unittest.TestCase):
    def setUp(self):
        state = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(server, "STATE", state))
        self.enterContext(patch.object(server, "SCOPE_MODE", "auto"))
        self.enterContext(patch.object(server, "adapter", server.LegacyPlugAdapter()))
        self.enterContext(patch.object(server, "cooldown", {"until": 0, "step": 0}))
        self.enterContext(patch.dict(os.environ, {
            "PLUG_CONSOLE_SCOPE_MIGRATION_PIN": json.dumps({"incarnation": INC, "revision": R}),
        }))
        self.cache = server.Store()
        self.enterContext(patch.object(server, "store", self.cache))
        self.enterContext(patch.object(server, "_rpc_exchange", side_effect=self.exchange))
        self.inc = INC
        self.marked = False
        self.revision = R
        self.prior_fault = None
        self.prior_base = False
        self.prior_updated = None
        self.source_updated = None
        self.comments = []
        self.history_pins = []

    def raw(self, revision, *, typed):
        row = {"id": ID, "revision": revision, "type": "issue", "status": "in_progress",
               "createdAt": CREATED}
        if typed:
            row.update(name="Synthetic issue", updatedAt=AFTER if revision > R else CUTOVER)
        else:
            row.update(project="alpha", fields={"title": "Synthetic issue"})
            if self.prior_updated:
                row["updatedAt"] = self.prior_updated
        if self.source_updated:
            row["metadata"] = {"beads.source_fields": {"updated_at": self.source_updated}}
        return row

    def exchange(self, method, params, timeout, token):
        if method == "server.hello":
            self.assertEqual(params, {})
            hello = {"incarnation": self.inc, "authMode": "anonymous", "ontologyRevision": 1}
            return hello if self.marked else {**hello, "defaultProject": "alpha"}
        if method == "node.capabilities":
            self.assertTrue(self.marked)
            self.assertEqual(params, {})
            return {"typedScopeSelectors": True}
        if self.marked and params.get("_meta") == {"project": "alpha"}:
            raise server.PlugError("scope_selector_removed", "marked contract", rpc_code=-32059)
        expected = {"scope": {"type": "project", "id": SCOPE_ID}} if self.marked else {"project": "alpha"}
        self.assertEqual(params.get("_meta"), expected)
        revision = self.revision if self.marked else 32
        head = {"incarnation": self.inc, "revision": max(R + 5, revision) if self.marked else R - 1}
        row = self.raw(revision, typed=self.marked)
        if method == "view.run":
            return {"asOf": head, "items": [row]}
        if method == "ontology.get":
            return {"revision": head["revision"], "drifted": False, "document": {
                "statuses": {"in_progress": {"category": "started"}},
                "scope_types": {"project": {"node_type": "project"}},
            }}
        if method == "bead.blocked":
            return {"asOf": head, "items": []}
        if method == "history.query":
            self.assertEqual(params["asOf"], head)
            return {"asOf": head, "items": [row]}
        self.assertEqual(method, "history.get")
        self.assertEqual(params["ref"], {"id": ID})
        self.assertEqual(params["asOf"]["incarnation"], self.inc)
        at = params["asOf"]["revision"]
        self.history_pins.append(at)
        if self.marked and at == R - 1:
            if self.prior_fault == "wrong_revision":
                return {"ref": {"id": ID}, "revision": R, "createdAt": CUTOVER, "body": row}
            if self.prior_fault:
                raise server.PlugError(self.prior_fault, "prior version unavailable")
            return {"ref": {"id": ID}, "revision": 32, "base": self.prior_base, "patch": [],
                    "createdAt": PRIOR, "body": self.raw(32, typed=False)}
        self.assertEqual(at, revision)
        return {"ref": {"id": ID}, "revision": revision, "base": False, "patch": [],
                "createdAt": row.get("updatedAt", PRIOR), "body": {**row, "comments": self.comments}}

    def stage(self):
        if self.marked:
            self.cache.known.add(SCOPE)
            self.cache.inventory[SCOPE] = "Alpha"
            as_of = {"incarnation": self.inc, "revision": max(R + 5, self.revision)}
            refresh = server.prepare_typed_refresh(as_of, [SCOPE], SCOPE, self.cache.contract_generation)
        else:
            refresh = server.ProjectRefresh({"incarnation": self.inc, "revision": R - 1}, sorted(self.cache.known))
        self.assertTrue(refresh.advance())
        refresh.commit()
        self.cache.loaded_once = True
        self.cache.error = None
        self.cache.last_persist = server.time.time()

    def backfill(self):
        job, = self.cache.hist_queue.items()
        self.assertTrue(server._backfill_history_job(job, self.cache.contract_generation))

    def publish(self):
        self.cache.rebuild()
        item, = json.loads(self.cache.snapshot)["items"]
        return item, json.loads(self.cache.domain_graph)

    def test_same_incarnation_cutover_keeps_untouched_issue_stalled_after_backfill(self):
        server.handshake()
        self.stage()
        self.backfill()
        before, legacy = self.publish()
        self.marked = True
        with self.assertRaisesRegex(server.PlugError, "scope_selector_removed"):
            server.rpc("ontology.get", {}, project="alpha")
        self.assertEqual((self.cache.contract_mode, self.cache.incarnation), ("typed", INC))
        self.stage()
        pending, typed_pending = self.publish()
        self.backfill()
        loaded, typed_loaded = self.publish()

        self.assertEqual([before["historyLoaded"], pending["historyLoaded"], loaded["historyLoaded"]],
                         [True, False, True])
        result = subprocess.run(["node", "--input-type=module", "-e", """
import { readFileSync } from 'node:fs';
import { compileGraph } from './static/model/compiler.js';
const ui = JSON.parse(readFileSync('ui/default.jsonld', 'utf8'));
const domains = JSON.parse(readFileSync(0, 'utf8'));
const counts = domains.map(domain => {
  const { sections } = compileGraph(domain, ui, { now: '2026-12-01T11:00:00Z' }).views['in-progress'];
  return ['Stalled', 'Moving'].map(title => sections.find(section => section.title === title).count);
});
console.log(JSON.stringify(counts));
"""], cwd=ROOT, input=json.dumps([legacy, typed_pending, typed_loaded]), text=True,
                                check=True, capture_output=True)
        self.assertEqual(json.loads(result.stdout), [[1, 0], [1, 0], [1, 0]])
        self.assertEqual([before["lastActivity"], pending["lastActivity"], loaded["lastActivity"]],
                         [PRIOR, CREATED, PRIOR])
        self.assertEqual(self.history_pins, [32, R, R - 1])

    def test_detail_cache_keeps_current_version_and_prefers_real_comment_or_source_activity(self):
        self.marked = True
        server.handshake()
        for source, comments, expected_activity in (
            (None, [{"body": "Earlier comment", "time": RECENT}], RECENT),
            (RECENT, [], RECENT),
        ):
            with self.subTest(source=source, comments=comments):
                self.cache.hist.clear()
                self.source_updated = source
                self.comments = comments
                self.stage()
                self.publish()
                detail = server.issue_detail(server.adapter.record_uri(self.raw(R, typed=True), SCOPE),
                                             SCOPE, False, canonical=True)
                self.assertEqual(detail["versionTime"], CUTOVER)
                self.assertEqual([c["body"] for c in detail["comments"]], [c["body"] for c in comments])
                item, _ = self.publish()
                self.assertEqual(item["lastActivity"], expected_activity)

    def test_pruned_history_keeps_current_comments_and_version_time(self):
        self.marked = True
        self.prior_fault = "history_gone"
        self.source_updated = PRIOR
        self.comments = [{"body": "Imported comment", "time": CUTOVER, "origin": "import", "sourceTime": RECENT}]
        server.handshake()
        self.stage()
        self.backfill()

        item, _ = self.publish()
        self.assertEqual(item["lastActivity"], CUTOVER)
        self.assertEqual(item["lastComment"]["time"], RECENT)
        self.assertEqual(item["lastComment"]["text"], "Imported comment")
        self.assertTrue(item["historyLoaded"])
        self.assertEqual(self.history_pins, [R, R - 1])

    def test_import_base_uses_source_time_and_full_native_version_can_still_count(self):
        self.marked = True
        self.prior_base = True
        self.source_updated = CREATED
        server.handshake()
        for body_updated, expected_activity in ((None, CREATED), (RECENT, RECENT)):
            with self.subTest(body_updated=body_updated):
                self.cache.hist.clear()
                self.prior_updated = body_updated
                self.stage()
                self.backfill()
                item, _ = self.publish()
                self.assertEqual(item["lastActivity"], expected_activity)

    def test_prior_reply_at_or_after_migration_is_rejected(self):
        self.marked = True
        self.prior_fault = "wrong_revision"
        server.handshake()
        self.stage()
        with self.assertRaisesRegex(server.PlugError, "bad_response"):
            self.backfill()
        self.assertFalse(self.cache.hist)

    def test_post_migration_revision_and_different_incarnation_count_as_activity(self):
        self.marked = True
        self.revision = R + 1
        server.handshake()
        self.stage()
        self.backfill()
        self.assertEqual(self.publish()[0]["lastActivity"], AFTER)

        # Restore a different ledger with an ordinary edit at the same number.
        self.inc = "fixture-restored-ledger"
        self.revision = R
        server.handshake()
        self.stage()
        self.backfill()
        self.assertEqual(self.publish()[0]["lastActivity"], CUTOVER)
        self.assertEqual(self.history_pins, [R + 1, R])

    def test_malformed_explicit_pin_is_a_configuration_error(self):
        for pin in ("", "not-json", "[]", '{"revision":42}', '{"incarnation":"","revision":42}',
                    '{"incarnation":"fixture-ledger","revision":true}',
                    '{"incarnation":"fixture-ledger","revision":0}',
                    '{"incarnation":"fixture-ledger","revision":18446744073709551616}'):
            with self.subTest(pin=pin), patch.dict(os.environ, {"PLUG_CONSOLE_SCOPE_MIGRATION_PIN": pin}):
                with self.assertRaisesRegex(ValueError, "PLUG_CONSOLE_SCOPE_MIGRATION_PIN"):
                    server.Store()


if __name__ == "__main__":
    unittest.main()
