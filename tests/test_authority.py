"""Exercise admission changes against a published, synthetic typed cohort."""

import io
import json
import os
import tempfile
import threading
import unittest
import urllib.error
from email.message import Message
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from tests.test_invariants import load_server


server = load_server()
A = "project/scope-a"
B = "project/scope-b"
PRIVATE = "private-fixture-b"
TOKEN = "fixture-bearer-original"
ROTATED = "fixture-bearer-replacement"


def result(value):
    return io.BytesIO(json.dumps({"result": value}).encode())


def rejection(number, code):
    return io.BytesIO(json.dumps({
        "error": {"code": number, "message": code, "data": {"code": code}},
    }).encode())


def http_rejection(status, code, url):
    return urllib.error.HTTPError(url, status, "synthetic denial", Message(),
                                  rejection(-32001, code))


class AuthorityTests(unittest.TestCase):
    def setUp(self):
        self.state = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.token = self.state / "bearer"
        self.token.write_text(TOKEN)
        self.enterContext(patch.dict(os.environ, {"PLUG_CONSOLE_PLUG_TOKEN_FILE": str(self.token)}))
        self.cache = server.Store()
        self.enterContext(patch.multiple(
            server, STATE=str(self.state), store=self.cache, adapter=server.LegacyPlugAdapter(),
            _read_context=threading.local(), PLUG_URL="https://fixture.invalid/rpc/v1",
            SCOPE_MODE="typed", cooldown={"until": 0, "step": 0},
        ))
        self.hello = {"incarnation": "ledger", "methodsHash": "same", "authMode": "token"}
        with patch.object(server._opener, "open", side_effect=[result(self.hello), result({"typedScopeSelectors": True})]):
            server.handshake()
        self.publish_fixture()

    def publish_fixture(self):
        cache = self.cache
        cache.inventory = {A: "Fixture A", B: "Fixture B"}
        cache.aliases = {"legacy-b": B}
        cache.known = set(cache.inventory)
        cache.inventory_at = server.time.monotonic()
        cache.global_rev = 7
        public = {"id": "fixture-a", "revision": 7, "type": "issue", "fields": {"title": "Fixture A"}}
        private = {"id": PRIVATE, "revision": 7, "type": "issue", "fields": {"title": PRIVATE}}
        cache.projects = {A: {"raw": [public], "ontology": {}},
                          B: {"raw": [private], "ontology": {}}}
        cache.hist[server.history_key(PRIVATE, 7, B)] = {
            "inc": "ledger", "comments": [{"id": "comment-b", "body": PRIVATE}],
        }
        cache.lease_cache[("ledger", B, PRIVATE, 7)] = (server.time.time(), {"holder": PRIVATE})
        cache.observed = [{"id": PRIVATE, "project": B, "time": server.now_iso(), "kind": "field",
                           "field": "title", "revision": 7, "to": PRIVATE}]
        cache.loaded_once = True
        cache.last_ok_at = server.now_iso()
        cache.error = None
        cache.last_persist = server.time.time()
        cache.rebuild()

    def assert_withdrawn(self, *, global_denial):
        self.assertNotIn(PRIVATE.encode(), self.cache.snapshot)
        self.assertNotIn(PRIVATE.encode(), self.cache.domain_graph)
        self.assertNotIn(b"legacy-b", self.cache.domain_graph)
        self.assertNotEqual(self.cache.plug_status()["status"], "live")
        self.assertNotIn(B, self.cache.projects)
        self.assertNotIn(B, self.cache.inventory)
        self.assertNotIn(B, self.cache.aliases.values())
        self.assertNotIn(PRIVATE, repr(self.cache.hist))
        self.assertNotIn(PRIVATE, repr(self.cache.lease_cache))
        self.assertNotIn(PRIVATE, repr(self.cache.observed))
        self.assertIsNone(server.issue_detail(PRIVATE, B, False))
        if global_denial:
            self.assertEqual(self.cache.projects, {})
            self.assertNotIn(b"fixture-a", self.cache.snapshot)
        else:
            self.assertIn(b"fixture-a", self.cache.snapshot)

    def test_safety_0_expired_credential_immediately_withdraws_protected_publications(self):
        generation = self.cache.contract_generation
        with patch.object(server._opener, "open",
                          side_effect=http_rejection(401, "token_expired", server.PLUG_URL)):
            with self.assertRaisesRegex(server.PlugError, "token_expired"):
                server.head_probe(A)
        self.assert_withdrawn(global_denial=True)
        self.assertGreater(self.cache.contract_generation, generation)
        with patch.object(server._opener, "open") as transport:
            with self.assertRaisesRegex(server.PlugError, "scope_changed"):
                server.point_rpc(generation, "history.get", {}, B)
            with self.assertRaisesRegex(server.PlugError, "scope_changed"):
                server.rpc("view.run", {}, project=A)
            transport.assert_not_called()

    def test_http_403_inside_background_history_cannot_leave_the_board_available(self):
        job = (server.history_job_key(PRIVATE, B), (7, B, "ledger"))
        self.cache.hist_queue[job[0]] = job[1]
        with patch.object(server._opener, "open",
                          side_effect=http_rejection(403, "forbidden", server.PLUG_URL)):
            server._backfill_history_job(job, self.cache.contract_generation)
        self.assert_withdrawn(global_denial=True)
        self.assertFalse(self.cache.hist_queue)

    def test_http_401_inside_detail_lease_read_withdraws_cached_detail_and_graph(self):
        self.cache.lease_cache.clear()
        with patch.object(server._opener, "open",
                          side_effect=http_rejection(401, "token_expired", server.PLUG_URL)):
            with self.assertRaisesRegex(server.PlugError, "token_expired"):
                server.issue_detail(PRIVATE, B, True)
        self.assert_withdrawn(global_denial=True)

    def test_safety_1_rotation_fences_old_generation_before_using_changed_credential(self):
        generation = self.cache.contract_generation
        self.token.write_text(ROTATED)
        with patch.object(server._opener, "open", side_effect=[result(self.hello), result({"typedScopeSelectors": True})]) as transport:
            with self.assertRaisesRegex(server.PlugError, "scope_changed"):
                server.point_rpc(generation, "view.run", {}, A)
            transport.assert_not_called()
            self.assert_withdrawn(global_denial=True)
            server.handshake()
        self.assertEqual(transport.call_args.args[0].get_header("Authorization"), "Bearer " + ROTATED)
        self.assert_withdrawn(global_denial=True)

    def test_token_rotation_during_read_discards_success_from_the_old_credential(self):
        def exchange(request, **_kwargs):
            self.assertEqual(request.get_header("Authorization"), "Bearer " + TOKEN)
            self.token.write_text(ROTATED)
            return result({"private": PRIVATE})

        with patch.object(server._opener, "open", side_effect=exchange):
            with self.assertRaisesRegex(server.PlugError, "scope_changed"):
                server.rpc("history.get", {}, project=B)
        self.assert_withdrawn(global_denial=True)

    def test_cached_http_reads_observe_rotation_without_waiting_for_a_poll(self):
        def get(port, path):
            conn = HTTPConnection("127.0.0.1", port, timeout=3)
            try:
                conn.request("GET", path)
                reply = conn.getresponse()
                return reply.status, reply.read()
            finally:
                conn.close()

        with ThreadingHTTPServer(("127.0.0.1", 0), server.Handler) as httpd:
            listener = threading.Thread(target=httpd.serve_forever, daemon=True)
            listener.start()
            try:
                self.assertIn(PRIVATE.encode(), get(httpd.server_port, "/api/snapshot")[1])
                self.token.write_text(ROTATED)
                with patch.object(server._opener, "open") as transport:
                    for path in ("/api/snapshot", "/api/graph"):
                        with self.subTest(path=path):
                            status, image = get(httpd.server_port, path)
                            self.assertEqual(status, 200)
                            self.assertNotIn(PRIVATE.encode(), image)
                    health = json.loads(get(httpd.server_port, "/api/health")[1])
                    self.assertFalse(health["ok"])
                    detail = f"/api/issue?id={PRIVATE}&project={B}"
                    self.assertEqual(get(httpd.server_port, detail)[0], 503)
                    transport.assert_not_called()
            finally:
                httpd.shutdown()
                listener.join()

    def test_fencing_3_inventory_1_presence_denial_withdraws_scope_at_same_head(self):
        self.cache.hello["defaultScope"] = {"type": "project", "id": "scope-b"}
        self.cache.rebuild()
        self.assertIn("defaultScope", self.cache.plug_status())
        generation = self.cache.contract_generation
        record_pin = {"incarnation": "ledger", "revision": 7}
        with patch.object(server._opener, "open", side_effect=[
            result({"asOf": record_pin, "items": [{"revision": 7}]}),
            result({"scope": {"type": "project", "id": "scope-a"}, "presence": []}),
            rejection(-32000, "not_found"),
        ]) as transport:
            self.assertEqual(server.head_probe(A)[0], record_pin)
            try:
                server.refresh_presence([A, B])
            except server.PlugError as error:
                self.assertEqual(error.code, "not_found")

        self.assertEqual([json.loads(call.args[0].data)["method"] for call in transport.call_args_list],
                         ["view.run", "presence.list", "presence.list"])
        self.assert_withdrawn(global_denial=False)
        self.assertNotIn("defaultScope", self.cache.plug_status())
        self.assertGreater(self.cache.contract_generation, generation)
        self.assertGreaterEqual(server.time.monotonic() - self.cache.inventory_at, server.DISCOVERY_SECONDS)
        with patch.object(server._opener, "open") as transport:
            with self.assertRaisesRegex(server.PlugError, "scope_changed"):
                server.point_rpc(generation, "history.get", {}, B)
            transport.assert_not_called()

    def test_echo_mismatch_and_retryable_presence_errors_keep_the_scope(self):
        for reply in (result({"scope": {"type": "project", "id": "wrong"}, "presence": []}),
                      rejection(-32007, "busy")):
            with self.subTest(reply=reply), patch.object(server._opener, "open", return_value=reply):
                server._note_success()
                generation = self.cache.contract_generation
                self.cache.projects[B].update(presenceOk=True, presence=[{}])
                server.refresh_presence([B])
                self.assertFalse(self.cache.projects[B]["presenceOk"])
                self.assertIn(PRIVATE.encode(), self.cache.snapshot)
                self.assertEqual(self.cache.contract_generation, generation)

    def test_object_or_ontology_not_found_rechecks_scope_without_withdrawing_it(self):
        for method, params in (
            ("history.get", {"ref": {"id": PRIVATE}, "asOf": {"incarnation": "ledger", "revision": 6}}),
            ("bead.get", {"id": {"id": PRIVATE}}),
            ("ontology.get", {}),
        ):
            with self.subTest(method=method), patch.object(server._opener, "open", side_effect=[
                rejection(-32000, "not_found"),
                result({"scope": {"type": "project", "id": "scope-b"}, "presence": []}),
            ]) as transport:
                generation = self.cache.contract_generation
                with self.assertRaisesRegex(server.PlugError, "not_found"):
                    server.rpc(method, params, project=B)
                requests = [json.loads(call.args[0].data) for call in transport.call_args_list]
                self.assertEqual([req["method"] for req in requests], [method, "presence.list"])
                self.assertEqual(requests[1]["params"], {"_meta": {"scope": {"type": "project", "id": "scope-b"}}})
                self.assertIn(PRIVATE.encode(), self.cache.snapshot)
                self.assertEqual(self.cache.contract_generation, generation)

    def test_history_missing_after_scope_revocation_fences_on_presence_recheck(self):
        job = (server.history_job_key(PRIVATE, B), (7, B, "ledger"))
        self.cache.hist_queue[job[0]] = job[1]
        with patch.object(server._opener, "open", side_effect=[
            rejection(-32000, "not_found"),
            rejection(-32000, "not_found"),
        ]) as transport:
            self.assertFalse(server._backfill_history_job(job, self.cache.contract_generation))
            self.assertEqual([json.loads(call.args[0].data)["method"] for call in transport.call_args_list],
                             ["history.get", "presence.list"])
        self.assert_withdrawn(global_denial=False)
        self.assertFalse(self.cache.hist_queue)

    def test_detail_object_not_found_followed_by_http_denial_fences_globally(self):
        self.cache.lease_cache.clear()
        with patch.object(server._opener, "open", side_effect=[
            rejection(-32000, "not_found"),
            http_rejection(403, "forbidden", server.PLUG_URL),
        ]) as transport:
            with self.assertRaisesRegex(server.PlugError, "forbidden"):
                server.issue_detail(PRIVATE, B, True)
            self.assertEqual([json.loads(call.args[0].data)["method"] for call in transport.call_args_list],
                             ["bead.get", "presence.list"])
        self.assert_withdrawn(global_denial=True)

    def test_safety_3_bearer_requires_https_or_literal_loopback(self):
        for url in ("http://remote.invalid/rpc/v1", "http://localhost/rpc/v1",
                    "http://127.0.0.1@remote.invalid/rpc/v1"):
            with self.subTest(url=url), patch.object(server, "PLUG_URL", url), \
                    patch.object(server._opener, "open", return_value=result({})) as transport:
                with self.assertRaisesRegex(server.PlugError, "plug_auth_config") as failure:
                    server.rpc("server.hello", {})
                transport.assert_not_called()
                self.assertNotIn(TOKEN, str(failure.exception))
                self.assertNotIn(url, str(failure.exception))
