"""Scope handshake and RPC tests using synthetic HTTP responses without sockets."""

import importlib.util
import io
import json
import os
import tempfile
import threading
import unittest
import urllib.request
from email.message import Message
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.error import HTTPError, URLError
from urllib.response import addinfourl


def response(result):
    return io.BytesIO(json.dumps({"result": result}).encode())


def error_body(number, code, **data):
    return json.dumps({"error": {"code": number, "message": code,
                                 "data": {"code": code, **data}}}).encode()


def typed_adapter():
    def scoped_params(method, params, scope):
        return {**params, "_meta": {"scope": scope}}

    return SimpleNamespace(mode="typed", scoped_params=scoped_params)


class TypedTransportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.state = Path(cls.enterClassContext(tempfile.TemporaryDirectory()))
        spec = importlib.util.spec_from_file_location(
            "console_transport_test", Path(__file__).resolve().parents[1] / "server.py")
        cls.server = importlib.util.module_from_spec(spec)
        with patch.dict(os.environ, {"PLUG_CONSOLE_STATE": str(cls.state)}):
            spec.loader.exec_module(cls.server)

    def setUp(self):
        server = self.server
        self.context = threading.local()
        self.store = server.Store()
        self.store.contract_generation = 7
        self.enterContext(patch.multiple(server, store=self.store, _read_context=self.context,
                                         adapter=server.LegacyPlugAdapter(),
                                         cooldown={"until": 0.0, "step": 0},
                                         PLUG_URL="https://fixture.invalid/rpc/v1"))
        self.enterContext(patch.dict(os.environ, {"PLUG_CONSOLE_PLUG_TOKEN_FILE": ""}))
        self.hook = self.enterContext(patch.object(server, "scope_contract_rejected"))

    def assert_wire(self, transport, expected):
        calls = [json.loads(call.args[0].data) for call in transport.call_args_list]
        self.assertEqual([(call["method"], call["params"]) for call in calls], expected)

    def test_legacy_auto_negotiates_with_bare_hello(self):
        hello = {"defaultProject": "work", "incarnation": "same"}
        with patch.object(self.server._opener, "open", return_value=response(hello)) as transport:
            self.assertEqual(self.server.negotiate_scope("auto"), (hello, "legacy"))
        self.assert_wire(transport, [("server.hello", {})])

    def test_typed_auto_requires_literal_true_and_handshake_bypasses_stale_context(self):
        self.context.generation = self.store.contract_generation - 1
        hello = {"incarnation": "same"}
        for capability in (True, False, None, 1, "true"):
            with self.subTest(capability=capability), patch.object(
                self.server._opener, "open", side_effect=[response(hello), response({"typedScopeSelectors": capability})]
            ) as transport:
                if capability is True:
                    self.assertEqual(self.server.negotiate_scope("auto"), (hello, "typed"))
                else:
                    with self.assertRaisesRegex(self.server.PlugError, "scope_mode_unknown"):
                        self.server.negotiate_scope("auto")
                self.assert_wire(transport, [("server.hello", {}), ("node.capabilities", {})])

    def test_default_scope_cannot_substitute_for_capabilities(self):
        hello = {"defaultScope": {"type": "group", "id": "fixture"}}
        for capability_response in (response({}), io.BytesIO(error_body(-32601, "method_not_found"))):
            with patch.object(self.server._opener, "open", side_effect=[response(hello), capability_response]):
                with self.assertRaisesRegex(self.server.PlugError, "scope_mode_unknown"):
                    self.server.negotiate_scope("auto")

    def test_forced_mode_requires_a_matching_handshake(self):
        legacy = {"incarnation": "ledger", "defaultProject": "work"}
        marked = {"incarnation": "ledger"}
        typed = {"typedScopeSelectors": True}
        for mode, hello, caps, accepted in (
            ("legacy", legacy, None, True), ("typed", marked, typed, True),
            ("legacy", marked, None, False), ("typed", legacy, None, False),
            ("typed", marked, {"typedScopeSelectors": False}, False),
            ("auto", {"defaultProject": ""}, None, False),
        ):
            replies = [response(hello)]
            expected = [("server.hello", {})]
            if caps is not None:
                replies.append(response(caps))
                expected.append(("node.capabilities", {}))
            with self.subTest(mode=mode, hello=hello, caps=caps), patch.object(
                    self.server._opener, "open", side_effect=replies) as transport:
                if accepted:
                    self.assertEqual(self.server.negotiate_scope(mode), (hello, mode))
                else:
                    with self.assertRaisesRegex(self.server.PlugError, "scope_mode_unknown"):
                        self.server.negotiate_scope(mode)
                self.assert_wire(transport, expected)

    def test_invalid_mode_sends_nothing(self):
        with patch.object(self.server._opener, "open") as transport:
            with self.assertRaisesRegex(self.server.PlugError, "scope_mode_unknown"):
                self.server.negotiate_scope("guess")
            with self.assertRaises(PermissionError):
                self.server.rpc("bead.close", {})
            transport.assert_not_called()

    def configure_token(self):
        token = "synthetic-fixture-token"
        path = self.state / "bearer-token.txt"
        path.write_text(token + "\n", encoding="ascii")
        self.enterContext(patch.dict(os.environ, {"PLUG_CONSOLE_PLUG_TOKEN_FILE": str(path)}))
        return token

    def test_configured_bearer_is_an_unredirected_header(self):
        token = self.configure_token()
        with patch.object(self.server._opener, "open", return_value=response({})) as transport:
            self.server.rpc("server.hello", {"_meta": {"project": "work"}}, project="work")
        self.assert_wire(transport, [("server.hello", {})])
        req = transport.call_args.args[0]
        self.assertEqual(req.get_header("Authorization"), "Bearer " + token)
        self.assertNotIn("Authorization", req.headers)
        self.assertNotIn(token, req.full_url)
        self.assertNotIn(token.encode(), req.data)

    def test_invalid_token_file_fails_closed(self):
        path = self.state / "bearer-secret-path.txt"
        for contents in (None, "", "synthetic-token\nInjected: yes"):
            if contents is not None:
                path.write_text(contents, encoding="ascii")
            with self.subTest(contents=contents), patch.dict(os.environ, {"PLUG_CONSOLE_PLUG_TOKEN_FILE": str(path)}), \
                    patch.object(self.server._opener, "open") as transport:
                with self.assertRaisesRegex(self.server.PlugError, "plug_auth_config") as raised:
                    self.server.rpc("server.hello", {})
                self.assertNotIn(str(path), str(raised.exception))
                self.assertNotIn("synthetic-token", str(raised.exception))
                transport.assert_not_called()

    def test_redirect_is_not_followed_or_reflected(self):
        token = self.configure_token()
        self.enterContext(patch.object(self.server, "PLUG_URL", "http://127.0.0.1/rpc/v1"))
        for status in (301, 302, 303, 307, 308):
            headers = Message()
            headers["Location"] = "http://redirect.invalid/" + token
            reply = addinfourl(io.BytesIO(token.encode()), headers, self.server.PLUG_URL, status)
            reply.msg = token
            with self.subTest(status=status), patch.object(urllib.request.HTTPHandler, "http_open", return_value=reply) as transport:
                with self.assertRaisesRegex(self.server.PlugError, f"http_{status}") as raised:
                    self.server.rpc("server.hello", {})
                self.assertNotIn(token, str(raised.exception))
                transport.assert_called_once()
                self.assertEqual(transport.call_args.args[0].full_url, self.server.PLUG_URL)

    def test_structured_details_survive_both_error_paths_with_credentials_redacted(self):
        token = self.configure_token()
        hello = {"defaultProject": "work"}
        with patch.object(self.server._opener, "open", return_value=response(hello)):
            self.server.handshake()
        body = json.dumps({"error": {
            "code": -32059, "message": "scope selector removed: " + token,
            "data": {"code": "scope_selector_removed", "hint": "hint " + token, "details": {
                "input": "_meta.project", "replacement": "_meta.scope", "id": token,
                "canonicalURI": {"nested": token}, "authorization": token,
            }},
        }}).encode()
        for status in (None, 400):
            reply = (io.BytesIO(body) if status is None else
                     HTTPError(self.server.PLUG_URL, status, token, Message(), io.BytesIO(body)))
            with self.subTest(status=status), patch.object(self.server._opener, "open", side_effect=[reply]):
                with self.assertRaises(self.server.PlugError) as raised:
                    self.server.rpc("presence.list", {}, project="work")
                error = raised.exception
                self.assertEqual(error.code, "scope_selector_removed")
                self.assertEqual(error.rpc_code, -32059)
                self.assertEqual(error.http_status, status)
                self.assertEqual(error.details, {"input": "_meta.project", "replacement": "_meta.scope", "id": "[redacted]"})
                self.assertEqual(error.hint, "hint [redacted]")
                self.assertNotIn(token, str(error))

    def test_retention_and_size_limits_survive_wire_and_public_projection(self):
        samples = ((-32019, "cursor_expired", "floor"), (-32040, "history_gone", "floor"),
                   (-32044, "scope_too_large", "cap"))
        for number, code, field in samples:
            for status in (None, 400):
                details = {"floor": 17, "cap": 20000, "other": 1}
                expected = {field: details[field]}
                body = error_body(number, code, details=details)
                reply = (io.BytesIO(body) if status is None else
                         HTTPError(self.server.PLUG_URL, status, code, Message(), io.BytesIO(body)))
                with self.subTest(code=code, http_status=status), patch.object(
                        self.server._opener, "open", side_effect=[reply]):
                    with self.assertRaises(self.server.PlugError) as raised:
                        self.server.rpc("server.hello", {})
                    self.assertEqual(raised.exception.details, expected)
                    self.store.error = str(raised.exception)
                    self.store.error_details = raised.exception.details
                    plug = self.store.plug_status()
                    self.assertEqual(plug["errorDetails"], expected)
                    self.assertEqual(self.server.adapter.redact_snapshot({"plug": plug})["plug"]["errorDetails"], expected)

    def test_cached_numeric_details_must_match_the_code_and_be_unsigned_integers(self):
        for error, value, expected in (("history_gone", 0, {"floor": 0}), ("busy", 0, {}),
                                       ("cursor_expired", True, {}), ("scope_too_large", -1, {}),
                                       ("scope_too_large", "42", {})):
            with self.subTest(error=error, value=value):
                plug = {"error": error + ": fixture", "errorDetails": {"floor": value, "cap": value}}
                self.assertEqual(self.server.adapter.redact_snapshot({"plug": plug})["plug"]["errorDetails"], expected)

    def test_unstructured_failures_never_echo_body_or_network_error(self):
        token = self.configure_token()
        for failure, code in (
            (io.BytesIO(token.encode()), "bad_response"),
            (HTTPError(self.server.PLUG_URL, 401, token, Message(), io.BytesIO(token.encode())), "http_401"),
            (URLError(token), "unreachable"),
        ):
            self.server._note_success()
            with self.subTest(code=code), patch.object(self.server._opener, "open", side_effect=[failure]):
                with self.assertRaisesRegex(self.server.PlugError, code) as raised:
                    self.server.rpc("server.hello", {})
                self.assertNotIn(token, str(raised.exception))

    def test_legacy_refusal_rehandshakes_after_unlock_without_replaying_read(self):
        server = self.server
        original_adapter = server.adapter
        self.context.generation = self.store.contract_generation
        hello = {"incarnation": "same"}
        refusal = error_body(-32059, "scope_selector_removed", details={"input": "_meta.project"})

        def renegotiate(adapter, error):
            self.assertFalse(server._rpc_lock.locked())
            self.assertIs(adapter, original_adapter)
            self.store.contract_generation += 1
            self.assertEqual(server.negotiate_scope("auto"), (hello, "typed"))
            server.adapter = typed_adapter()
            return error

        self.hook.side_effect = renegotiate
        selector = {"type": "group", "id": "immutable-id"}
        with patch.object(server._opener, "open", side_effect=[
            io.BytesIO(refusal), response(hello), response({"typedScopeSelectors": True}),
            response({"scope": selector, "presence": []}),
        ]) as transport:
            with self.assertRaisesRegex(server.PlugError, "scope_selector_removed") as original:
                server.rpc("presence.list", {}, project="work")
            self.assertIs(self.hook.call_args.args[1], original.exception)
            self.context.generation = self.store.contract_generation
            server.rpc("presence.list", {}, project=selector)
        self.assert_wire(transport, [
            ("presence.list", {"_meta": {"project": "work"}, "project": "work"}),
            ("server.hello", {}), ("node.capabilities", {}),
            ("presence.list", {"_meta": {"scope": selector}}),
        ])

    def test_only_selector_invalid_params_triggers_typed_rehandshake(self):
        server = self.server
        server.adapter = typed_adapter()
        for number, code, hint, rejects in (
            (-32602, "invalid_params", 'params._meta: unknown member "scope"', True),
            (-32602, "invalid_params", "params._meta.scope.type: expected string", True),
            (-32602, "invalid_params", "params.asOf.revision: expected integer", False),
            (-32060, "scope_selector_required", "supply _meta.scope with type and id", False),
        ):
            self.hook.reset_mock()
            body = error_body(number, code, hint=hint)
            with self.subTest(hint=hint), patch.object(server._opener, "open", return_value=io.BytesIO(body)):
                with self.assertRaisesRegex(server.PlugError, code):
                    server.rpc("history.query", {}, project={"type": "group", "id": "immutable-id"})
                self.assertEqual(self.hook.call_count, int(rejects))

    def test_data_reads_are_fenced_before_the_rejection_hook_has_swapped_adapter(self):
        server = self.server

        def renegotiate(adapter, error):
            with self.assertRaisesRegex(server.PlugError, "scope_changed"):
                server.rpc("history.query", {}, project="work", queue_deadline=0)
            raise server.PlugError("scope_mode_unknown", "fixture did not confirm a mode")

        self.hook.side_effect = renegotiate
        with patch.object(server._opener, "open", side_effect=[
            io.BytesIO(error_body(-32059, "scope_selector_removed")), response({}),
        ]) as transport:
            with self.assertRaisesRegex(server.PlugError, "scope_mode_unknown"):
                server.rpc("history.query", {}, project="work")
            transport.assert_called_once()
            server.rpc("history.query", {}, project="work")
            self.assertEqual(transport.call_count, 2)

    def test_stale_requests_never_reach_transport(self):
        server = self.server
        self.context.generation = self.store.contract_generation - 1
        with patch.object(server._opener, "open") as transport:
            with self.assertRaisesRegex(server.PlugError, "scope_changed"):
                server.rpc("view.run", {}, project="work")
            transport.assert_not_called()

    def test_capture_adapter_and_generation_before_waiting_for_transport_lock(self):
        server = self.server
        for change_identity in (False, True):
            def acquire(**kwargs):
                if change_identity:
                    server.adapter = server.LegacyPlugAdapter()
                else:
                    self.store.contract_generation += 1
                return True

            lock = Mock(acquire=Mock(side_effect=acquire))
            with self.subTest(change_identity=change_identity), patch.object(server, "_rpc_lock", lock), \
                    patch.object(server._opener, "open") as transport:
                with self.assertRaisesRegex(server.PlugError, "scope_changed"):
                    server.rpc("view.run", {}, project="work")
                transport.assert_not_called()
                lock.release.assert_called_once()

    def test_old_results_and_errors_are_discarded_if_contract_changes_in_flight(self):
        server = self.server
        for reply in (response({"fixture": "old"}), io.BytesIO(error_body(-32059, "scope_selector_removed"))):
            def open_request(*args, **kwargs):
                server.adapter = server.LegacyPlugAdapter()
                return reply

            with patch.object(server._opener, "open", side_effect=open_request):
                with self.assertRaisesRegex(server.PlugError, "scope_changed"):
                    server.rpc("view.run", {}, project="work")
        self.hook.assert_not_called()


if __name__ == "__main__":
    unittest.main()
