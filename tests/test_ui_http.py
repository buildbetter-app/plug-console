"""Exercise file hot reload on an actual loopback HTTP connection."""

import importlib.util
import json
import os
import shutil
import tempfile
import threading
import time
import unittest
from contextlib import closing
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import patch

from ui_graph import UIGraphStore


ROOT = Path(__file__).resolve().parents[1]


def next_ui_event(response):
    event = None
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        line = response.readline()
        if not line:
            raise AssertionError("SSE ended before its next UI event")
        line = line.decode().strip()
        if line.startswith("event: "):
            event = line[7:]
        elif line.startswith("data: ") and event in {"ui-graph", "ui-error"}:
            return event, json.loads(line[6:])
    raise AssertionError("no UI event arrived before the deadline")


class UIHotReloadHTTPTests(unittest.TestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.path = Path(tmp) / "ui" / "default.jsonld"
        self.path.parent.mkdir()
        shutil.copyfile(ROOT / "ui" / "default.jsonld", self.path)
        spec = importlib.util.spec_from_file_location("console_http_test", ROOT / "server.py")
        self.module = importlib.util.module_from_spec(spec)
        with patch.dict(os.environ, {"PLUG_CONSOLE_STATE": tmp}):
            spec.loader.exec_module(self.module)
        self.module.ui_graph = UIGraphStore(str(self.path), trusted_root=self.path.parent)
        self.rpc = self.enterContext(patch.object(self.module._opener, "open", side_effect=AssertionError("unexpected Plug RPC")))
        self.addCleanup(self.rpc.assert_not_called)

        self.httpd = self.module.Server(("127.0.0.1", 0), self.module.Handler)
        self.addCleanup(self.httpd.server_close)
        thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.httpd.shutdown)

    def request(self, method, path, headers=None):
        with closing(HTTPConnection(*self.httpd.server_address, timeout=3)) as conn:
            conn.request(method, path, headers=headers or {})
            with conn.getresponse() as response:
                return response.status, response.headers, response.read()

    def assert_private_headers(self, headers):
        self.assertEqual(headers.get_all("Cache-Control"), ["private, no-store"])
        self.assertIn("script-src 'self'", headers["Content-Security-Policy"])
        for name, value in self.module.SECURITY_HEADERS.items():
            self.assertEqual(headers.get_all(name), [value])

    def test_private_validators_on_get_and_head(self):
        for path in ("/api/snapshot", "/api/graph", "/api/ui", "/api/ui-graph", "/app.js"):
            with self.subTest(path=path):
                status, headers, body = self.request("GET", path)
                self.assertEqual(status, 200)
                self.assertTrue(body)
                self.assert_private_headers(headers)
                etag = headers["ETag"]
                self.assertTrue(etag)
                status, headers, body = self.request("HEAD", path)
                self.assertEqual((status, headers["ETag"], body), (200, etag, b""))
                self.assert_private_headers(headers)
                for method in ("GET", "HEAD"):
                    status, headers, body = self.request(method, path, {"If-None-Match": etag})
                    self.assertEqual((status, headers["ETag"], body), (304, etag, b""))
                    self.assert_private_headers(headers)
                    self.assertNotIn("Content-Length", headers)

    def test_host_and_identity_guards_precede_conditional_responses(self):
        status, headers, _ = self.request("GET", "/api/graph")
        self.assertEqual(status, 200)
        validators = {"If-None-Match": headers["ETag"]}
        with patch.object(self.module, "client_allowed", return_value=(False, None)) as guard:
            status, headers, _ = self.request("GET", "/api/graph", {**validators, "Host": "invalid.example.test"})
            self.assertEqual(status, 421)
            self.assertNotIn("ETag", headers)
            self.assert_private_headers(headers)
            guard.assert_not_called()
            status, headers, _ = self.request("GET", "/api/graph", validators)
            self.assertEqual(status, 403)
            self.assertNotIn("ETag", headers)
            self.assert_private_headers(headers)
            guard.assert_called_once_with("127.0.0.1")

    def test_valid_edit_parse_error_and_identical_recovery_on_an_open_stream(self):
        def replace_file(contents):
            staged = self.path.with_suffix(".tmp")
            staged.write_bytes(contents)
            staged.replace(self.path)

        def fetch(etag=None):
            status, headers, raw = self.request("GET", "/api/ui-graph", {"If-None-Match": etag} if etag else {})
            if raw:
                self.assertEqual(headers["Content-Type"], "application/ld+json")
            return status, headers["ETag"], json.loads(raw) if raw else None

        # Only the heartbeat interval is shortened. The HTTP handler reads
        # and reloads the file itself, before we send a follow-up GET.
        wait = self.module.store.cond.wait
        with patch.object(self.module.store.cond, "wait", side_effect=lambda timeout: wait(0.02)), \
             closing(HTTPConnection(*self.httpd.server_address, timeout=3)) as conn:
            conn.request("GET", "/api/stream")
            with conn.getresponse() as stream:
                self.assertEqual((stream.status, stream.getheader("Content-Type")), (200, "text/event-stream"))
                self.assert_private_headers(stream.headers)
                self.assertEqual(next_ui_event(stream), ("ui-graph", 1))
                status, baseline_etag, original = fetch()
                self.assertEqual((status, original["ui:revision"]), (200, 1))

                edited = json.loads(self.path.read_bytes())
                view = next(n for n in edited["@graph"] if n.get("@id") == "ui:view/in-progress")
                view["ui:layout"] = "ui:board"
                valid_bytes = json.dumps(edited).encode()
                replace_file(valid_bytes)
                self.assertEqual(next_ui_event(stream), ("ui-graph", 2))
                status, valid_etag, valid = fetch(baseline_etag)
                self.assertEqual((status, valid), (200, {**edited, "ui:revision": 2}))
                self.assertNotEqual(valid_etag, baseline_etag)
                self.assertEqual(fetch(valid_etag), (304, valid_etag, None))

                for fault in ("invalid JSON", "missing file"):
                    with self.subTest(fault=fault):
                        displaced = self.path.with_suffix(".saved")
                        if fault == "missing file":
                            self.path.rename(displaced)
                        else:
                            replace_file(b"{")
                        event, diagnostic = next_ui_event(stream)
                        self.assertEqual((event, diagnostic["revision"]), ("ui-error", 2))
                        self.assertTrue(diagnostic["error"])
                        status, error_etag, retained = fetch(valid_etag)
                        self.assertEqual((status, retained), (200, {**valid, "ui:error": diagnostic["error"]}))
                        self.assertNotEqual(error_etag, valid_etag)
                        if fault == "missing file":
                            displaced.rename(self.path)
                        else:
                            replace_file(valid_bytes)
                        self.assertEqual(next_ui_event(stream), ("ui-graph", 2))
                        self.assertEqual(fetch(error_etag), (200, valid_etag, valid))
