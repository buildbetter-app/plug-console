"""Exercise both public detail selectors against the same cached fixture."""
import json
import threading
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from unittest.mock import patch
from urllib.parse import urlencode

from tests.test_invariants import server


class DetailScopeTests(unittest.TestCase):
    def test_canonical_selectors_are_resolved_by_the_selected_adapter(self):
        class TypedAdapter(server.LegacyPlugAdapter):
            def scope_uri(self, key):
                return "plug://example/scope/" + key

            def record_uri(self, raw, scope):
                return "plug://example/" + raw["id"]

        cache = server.Store()
        cache.loaded_once = True
        cache.incarnation = "test-incarnation"
        cache.projects = {
            "a": {"raw": [{"id": "entry", "revision": 7}]},
            "b": {"raw": []},
        }
        cache.hist["entry@7"] = {"inc": cache.incarnation, "comments": []}

        def fetch(params):
            conn = HTTPConnection("127.0.0.1", httpd.server_port, timeout=4)
            try:
                conn.request("GET", "/api/issue?" + urlencode(params))
                response = conn.getresponse()
                return response.status, json.loads(response.read())
            finally:
                conn.close()

        with patch.object(server, "store", cache), patch.object(server, "rpc", side_effect=AssertionError("unexpected read")), \
             ThreadingHTTPServer(("127.0.0.1", 0), server.Handler) as httpd:
            thread = threading.Thread(target=httpd.serve_forever, daemon=True)
            thread.start()
            try:
                legacy_status, legacy = fetch({"project": "a", "id": "entry"})
                self.assertEqual(legacy_status, 200)
                self.assertEqual(legacy["revision"], 7)
                for selected in (server.LegacyPlugAdapter(), TypedAdapter()):
                    with self.subTest(adapter=type(selected).__name__), patch.object(server, "adapter", selected):
                        record = selected.record_uri(cache.projects["a"]["raw"][0], "a")
                        query = {"scope": selected.scope_uri("a"), "id": record}
                        self.assertEqual(fetch(query), (200, legacy))
                        self.assertEqual(fetch({**query, "scope": selected.scope_uri("b")})[0], 404)
                        self.assertEqual(fetch({**query, "scope": "a"})[0], 400)
                        self.assertEqual(fetch({**query, "project": "a"})[0], 400)
            finally:
                httpd.shutdown()
                thread.join()


if __name__ == "__main__":
    unittest.main()
