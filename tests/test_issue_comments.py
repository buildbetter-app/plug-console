"""The only browser write is an append to a published issue in its scope."""
import json
import threading
import unittest
from contextlib import ExitStack, closing
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from unittest.mock import patch

from tests.test_invariants import server


class CommentTests(unittest.TestCase):
    def setUp(self):
        patches = self.enterContext(ExitStack())
        self.cache = server.Store()
        self.cache.loaded_once = True
        self.cache.incarnation = "test-ledger"
        self.cache.contract_mode = "typed"
        self.cache.contract_generation = 3
        self.cache.published_plug = {"incarnation": "test-ledger", "contractGeneration": 3}
        self.project = "project/alpha"
        self.cache.projects = {self.project: {"raw": [{"id": "issue-1", "revision": 7}]}}
        self.cache.known = {self.project}
        self.cache.snapshot = json.dumps({"items": [{"project": self.project, "id": "issue-1"}]}).encode()
        patches.enter_context(patch.object(server, "store", self.cache))
        patches.enter_context(patch.object(server, "adapter", server.TypedPlugAdapter()))
        patches.enter_context(patch.object(server, "COMMENTS_ENABLED", True))
        patches.enter_context(patch.object(server, "_read_credential", return_value=(None, None, None)))
        self.exchange = patches.enter_context(patch.object(server, "_rpc_exchange", return_value={
            "revision": 8, "results": [{"ref": {"id": "issue-1"}}],
        }))
        self.request = {"bootId": server.BOOT_ID, "incarnation": "test-ledger", "contractGeneration": 3,
                        "project": self.project, "id": "issue-1", "body": "\n**hello**\n", "requestId": "ab" * 16}

    def test_write_is_scoped_and_preserves_body_and_retry_key(self):
        for adapter, selector in [(server.TypedPlugAdapter(), {"scope": {"type": "project", "id": "alpha"}}),
                                  (server.LegacyPlugAdapter(), {"project": self.project})]:
            with self.subTest(mode=adapter.mode), patch.object(server, "adapter", adapter):
                self.cache.contract_mode = adapter.mode
                for _ in range(2):
                    self.assertEqual(server.append_comment(self.request), {"revision": 8})
                    self.assertEqual(self.exchange.call_args.args[:2], ("bead.comment", {
                        "id": {"id": "issue-1"}, "body": "\n**hello**\n",
                        "_meta": {**selector, "idempotencyKey": "ab" * 16, "return": "minimal"},
                    }))

    def test_invalid_or_unpublished_target_never_reaches_plug(self):
        for changes in [{"bootId": "retired"}, {"incarnation": "old"}, {"contractGeneration": 2},
                        {"id": "other"}, {"project": "project/beta"}, {"requestId": "bad"},
                        {"body": " \n"}, {"principal": {"id": "other"}}]:
            with self.subTest(changes=changes), self.assertRaises(server.PlugError):
                server.append_comment({**self.request, **changes})
        for changes in [{"projects": {}}, {"snapshot": b'{"items":[]}'}, {"_authority_needs_handshake": True},
                        {"published_plug": {**self.cache.published_plug, "restored": True}}]:
            with patch.multiple(self.cache, **changes), self.assertRaises(server.PlugError):
                server.append_comment(self.request)
        with self.assertRaises(PermissionError):
            server.rpc("bead.comment", {})
        self.exchange.assert_not_called()

    def test_unconfirmed_commit_is_reported_as_an_error(self):
        for result in [{}, {"revision": 8}, {"revision": 8, "results": [{"ref": {"id": "other"}}]}]:
            self.exchange.return_value = result
            with self.assertRaises(server.PlugError) as raised:
                server.append_comment(self.request)
            self.assertEqual(raised.exception.code, "bad_response")

    def test_http_origin_content_and_admission(self):
        with ThreadingHTTPServer(("127.0.0.1", 0), server.Handler) as httpd:
            origin = f"http://127.0.0.1:{httpd.server_port}"
            thread = threading.Thread(target=httpd.serve_forever, daemon=True)
            thread.start()

            def post(path="/api/comments", **headers):
                with closing(HTTPConnection("127.0.0.1", httpd.server_port, timeout=4)) as conn:
                    conn.request("POST", path, json.dumps(self.request),
                                 {"Origin": origin, "Content-Type": "application/json", **headers})
                    res = conn.getresponse()
                    return res.status, res.read()

            try:
                self.assertEqual(post(Origin="http://localhost:1234")[0], 403)
                self.assertEqual(post(Origin="null")[0], 403)
                self.assertEqual(post(**{"Content-Type": "text/plain"})[0], 415)
                self.assertEqual(post(**{"Content-Length": "999999"})[0], 413)
                self.assertEqual(post(Host="example.invalid")[0], 421)
                self.assertEqual(post("/api/issue")[0], 405)
                with patch.object(server, "client_allowed", return_value=(False, None)):
                    self.assertEqual(post()[0], 403)
                with patch.object(server, "COMMENTS_ENABLED", False):
                    self.assertEqual(post()[0], 405)
                self.exchange.assert_not_called()
                self.assertEqual(post(), (200, b'{"revision":8}'))
                self.exchange.side_effect = server.PlugError("busy", "Try again", True)
                self.assertEqual(post(), (503, b'{"error":"Try again"}'))
            finally:
                httpd.shutdown()
                thread.join()
