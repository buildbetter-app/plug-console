"""Run the console against two synthetic Plug contracts on one HTTP endpoint."""

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from collections import Counter
from contextlib import closing
from datetime import datetime, timezone
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import NamedTuple
from urllib.parse import urlencode


ROOT = Path(__file__).resolve().parents[1]
INCARNATION = "synthetic-incarnation"
LEGACY_PROJECT = "synthetic-work"
LEGACY_ONLY = "11111111111111111111111111111111"
GHOST_PROJECT = "synthetic-revoked"
NEGATIVE_PROJECT = "synthetic-negative"
MAIN_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
EMPTY_ID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
DENIED_ID = "cccccccccccccccccccccccccccccccc"
ISSUE_ID = "22222222222222222222222222222222"
SECOND_ID = "33333333333333333333333333333333"
LEGACY_REV = 20
MARKED_REV = 22
SYNTHETIC_TIME = "2026-12-01T00:00:00Z"
LEGACY_SESSION = "Pre-R synthetic session"
TYPED_SESSION = "Typed synthetic session"
WRONG_SESSION = "Wrong-scope synthetic session"
TOKEN = "synthetic-http-test-token"
DISCOVERY_METHODS = {"server.hello", "node.capabilities"}
REQUIRED_SCOPE = {"ontology.get", "bead.blocked", "history.query", "presence.list"}
READ_METHODS = DISCOVERY_METHODS | REQUIRED_SCOPE | {"view.run", "bead.get", "history.get"}


def pin(revision):
    return {"incarnation": INCARNATION, "revision": revision}


def selector(id_, type_="project"):
    return {"type": type_, "id": id_}


def wire_error(number, code, **data):
    return {"error": {"code": number, "message": code,
                      "data": {"code": code, "retryable": False, **data}}}


def project_uri(name):
    return "plug://legacy/project/" + hashlib.sha256(name.encode()).hexdigest()[:24]


def typed_uri(ident):
    return "plug:///" + ident


def inventory_view(call):
    return (call.method == "view.run"
            and bool(call.params.get("definition", {}).get("filter", {}).get("types")))


def request(address, method, path, *, body=None, headers=None):
    with closing(HTTPConnection(*address, timeout=3)) as conn:
        conn.request(method, path, body, headers or {})
        with conn.getresponse() as response:
            return response.status, json.loads(response.read())


class Call(NamedTuple):
    phase: str
    method: str
    params: dict
    error: str | None

    @property
    def scope(self):
        return self.params.get("_meta", {}).get("scope")


class FakePlug:
    def __init__(self, *, marked=False, selector_type="project", default=None,
                 hide_default=False, capabilities=True, token=None, scope_names=None, listen=True):
        self.phase = "marked" if marked else "legacy"
        self.revision = MARKED_REV if marked else LEGACY_REV
        self.selector_type = selector_type
        self.default = self.scope(default) if default else None
        self.hide_default = hide_default
        self.capabilities = capabilities
        self.token = token
        self.scope_names = scope_names if scope_names is not None else {
            MAIN_ID: "Main synthetic scope", EMPTY_ID: "Empty synthetic scope",
        }
        self.mismatch = False
        self.flip_after_history_page = False
        self.reject_typed_head = False
        self.blockers_fault = None
        self.marked_hello_gate = None
        self.calls = []
        self.lock = threading.Lock()

        if not listen:
            return

        plug = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                if (self.path != "/rpc/v1" or self.headers.get("Plug-RPC") != "1"
                        or self.headers.get_content_type() != "application/json"):
                    self.send_error(400, "expected the Plug JSON-RPC transport")
                    return
                envelope = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                method, params = envelope["method"], envelope["params"]
                with plug.lock:
                    gate = plug.marked_hello_gate if method == "server.hello" and plug.phase == "marked" else None
                if gate:
                    entered, resume = gate
                    entered.set()
                    resume.wait(timeout=5)
                with plug.lock:
                    phase = plug.phase
                    bearer = "Bearer " + plug.token if plug.token else None
                    if self.headers.get("Authorization") != bearer:
                        status = 401
                        reply = wire_error(-32001, "unauthenticated")
                    else:
                        status = 200
                        reply = plug.dispatch(method, params)
                        if method == "bead.blocked" and plug.blockers_fault:
                            status, reply = plug.blockers_fault
                    plug.calls.append(Call(phase, method, params, reply.get("error", {}).get("message")))
                body = json.dumps({"jsonrpc": "2.0", "id": envelope["id"], **reply}).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.02})
        self.thread.start()

    def close(self):
        self.httpd.shutdown()
        self.thread.join()
        self.httpd.server_close()

    def rpc(self, method, params):
        headers = {"Plug-RPC": "1", "Content-Type": "application/json"}
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        envelope = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
        return request(self.httpd.server_address, "POST", "/rpc/v1",
                       body=json.dumps(envelope), headers=headers)

    def recorded_calls(self):
        with self.lock:
            return list(self.calls)

    def scope(self, id_):
        return selector(id_, self.selector_type)

    def cutover(self):
        with self.lock:
            self.phase, self.revision = "marked", MARKED_REV

    def cutover_on_next_history_page(self):
        with self.lock:
            self.revision = LEGACY_REV + 1
            self.flip_after_history_page = True

    def mismatch_presence(self):
        with self.lock:
            self.mismatch = True

    def reject_next_typed_head(self):
        with self.lock:
            self.reject_typed_head = True

    def pause_marked_hello(self):
        with self.lock:
            self.marked_hello_gate = threading.Event(), threading.Event()
            return self.marked_hello_gate

    def dispatch(self, method, params):
        if method not in READ_METHODS:
            return wire_error(-32601, "method_not_found")
        marked = self.phase == "marked"
        meta = params.get("_meta") or {}
        scope = meta.get("scope")
        if marked:
            removed = "_meta.project" if "project" in meta else "project" if "project" in params else None
            if removed:
                return wire_error(-32059, "scope_selector_removed",
                                  details={"input": removed, "replacement": "_meta.scope"})
            if "scope" in meta and not self.valid_selector(scope):
                return wire_error(-32602, "invalid_params")
            scope = scope or self.default
            if scope is None and method in REQUIRED_SCOPE:
                return wire_error(-32060, "scope_selector_required", hint="supply _meta.scope with type and id")
            if scope is not None and method not in DISCOVERY_METHODS:
                if scope["type"] != self.selector_type or scope["id"] not in self.scope_names:
                    return wire_error(-32000, "not_found")
        elif "scope" in meta:
            return wire_error(-32602, "invalid_params")
        if method in DISCOVERY_METHODS and params:
            return wire_error(-32602, "invalid_params")

        if method == "server.hello":
            result = {"incarnation": INCARNATION, "serverVersion": "0.1.0", "protocolVersion": 1,
                      "methodsHash": "fixture-" + self.phase, "ontologyRevision": 4,
                      "authMode": "token" if self.token else "anonymous"}
            if not marked:
                result["defaultProject"] = LEGACY_PROJECT
            elif self.default and not self.hide_default:
                result["defaultScope"] = self.default
            return {"result": result}
        if method == "node.capabilities":
            if not marked:
                return wire_error(-32601, "method_not_found")
            result = {"scalarWriteReferences": True}
            if self.capabilities:
                result["typedScopeSelectors"] = True
            if self.default and not self.hide_default:
                result["defaultScope"] = self.default
            return {"result": result}

        as_of = params.get("asOf") or pin(self.revision)
        if as_of.get("incarnation") != INCARNATION or as_of.get("revision", -1) > self.revision:
            return wire_error(-32602, "invalid_params")
        revision = as_of["revision"]
        project = params.get("project") or meta.get("project") or LEGACY_PROJECT
        scope_id = scope["id"] if scope else MAIN_ID if project == LEGACY_PROJECT else None
        main = scope_id == MAIN_ID
        items = self.scoped_records(scope_id, revision)

        if method == "view.run":
            if self.reject_typed_head and marked and scope is not None:
                self.reject_typed_head = False
                return wire_error(-32602, "invalid_params", details={"input": "_meta.scope"})
            return self.view(params, scope, as_of, items)
        if method == "bead.blocked":
            if "asOf" in params:
                return wire_error(-32602, "invalid_params")
            blocked = [
                {"bead": {"id": items[0]["id"]}, "blockedBy": [{"id": items[1]["id"]}],
                 "blockedByCount": 1, "hiddenBlockers": 0},
                {"bead": {"id": items[1]["id"]}, "blockedBy": [],
                 "blockedByCount": 1, "hiddenBlockers": 1},
            ] if len(items) == 2 else []
            return self.page(method, params, scope, as_of, blocked)
        if method == "history.query":
            if "asOf" not in params:
                return wire_error(-32602, "invalid_params")
            reply = self.page(method, params, scope, as_of, items)
            if self.flip_after_history_page and reply.get("result", {}).get("nextCursor"):
                self.flip_after_history_page = False
                self.phase, self.revision = "marked", MARKED_REV
            return reply
        if method == "ontology.get":
            return {"result": {"revision": 4, "document": self.ontology(main), "problems": [], "drifted": False}}
        if method == "presence.list":
            title = LEGACY_SESSION if not marked else TYPED_SESSION
            if self.mismatch and marked and main:
                title = WRONG_SESSION
            presence = [{"displayName": title, "sessionId": title, "workingOn": ["bead/" + ISSUE_ID]}] if main else []
            result = {"presence": presence}
            if marked:
                result["scope"] = self.scope(EMPTY_ID) if self.mismatch and main else scope
            return {"result": result}
        if method == "bead.get":
            ident = (params.get("id") or {}).get("id")
            bead = next((row for row in self.records(revision) if row["id"] == ident), None)
            if marked and ident in self.scope_names:
                bead = self.scope_node(ident)
            if not bead:
                return wire_error(-32000, "not_found")
            return {"result": {"bead": bead, "attachments": [], "lease": {}}}
        if method == "history.get":
            ident = (params.get("ref") or {}).get("id")
            row = next((row for row in self.records(revision) if row["id"] == ident), None)
            if not row:
                return wire_error(-32000, "not_found")
            return {"result": {"ref": {"id": ident}, "revision": row["revision"], "base": True,
                               "patch": [], "createdAt": SYNTHETIC_TIME, "body": row}}
        raise AssertionError(method)

    @staticmethod
    def valid_selector(scope):
        return (isinstance(scope, dict) and scope.keys() == {"id", "type"}
                and all(isinstance(value, str) and value and value == value.strip()
                        for value in scope.values()))

    @staticmethod
    def records(revision):
        ids = [ISSUE_ID, LEGACY_ONLY] if revision < MARKED_REV else [ISSUE_ID, SECOND_ID]
        rows = []
        for ident in ids:
            row = {"id": ident, "type": "issue", "revision": min(revision, MARKED_REV),
                   "name": "Synthetic issue " + ident[:4], "slug": None, "status": "open",
                   "fields": {"title": "Synthetic issue " + ident[:4], "priority": 2}}
            if revision < MARKED_REV:
                row["project"] = LEGACY_PROJECT
            rows.append(row)
        return rows

    def scoped_records(self, scope_id, revision):
        return self.records(revision) if scope_id == MAIN_ID else []

    def scope_node(self, ident):
        return {"id": ident, "type": "project", "name": self.scope_names[ident], "slug": None,
                "revision": MARKED_REV, "status": "open", "fields": {}}

    def view(self, params, scope, as_of, items):
        filters = (params.get("definition") or {}).get("filter") or {}
        types = filters.get("types") or []
        if types:
            # Stock view rows have IDs and node types but no core name or slug.
            # DefaultScope turns this into a member query. Neither scope node
            # self-members or belongs to the other scope in this fixture.
            rows = ([{"id": ident, "type": "project", "revision": MARKED_REV, "status": "open"}
                     for ident in sorted(self.scope_names)]
                    if self.phase == "marked" and scope is None and "project" in types else [])
            budget = params["definition"].get("budgetTokens") or 100
            return self.page("inventory", params, scope, as_of, rows, size=budget)
        if params.get("countOnly"):
            return {"result": {"asOf": as_of, "items": [], "count": len(items) + len(self.scope_names)}}
        rows = [{"id": row["id"], "type": row["type"], "revision": row["revision"]} for row in items[:1]]
        return {"result": {"asOf": as_of, "items": rows}}

    def page(self, method, params, scope, as_of, items, *, size=1):
        key = scope["type"] + "/" + scope["id"] if scope else "unscoped"
        token = f"{self.phase}:{method}:{key}:{as_of['revision']}:page-two"
        cursor = params.get("cursor")
        if cursor is not None and cursor != token:
            return wire_error(-32602, "invalid_params")
        result = {"asOf": as_of, "items": items[size:] if cursor else items[:size]}
        if len(items) > size and not cursor:
            result["nextCursor"] = token
        return {"result": result}

    def ontology(self, main):
        return {
            "types": {"issue": {"workflow": "work"}, "project": {"workflow": "work"}},
            "statuses": {"open": {"category": "active" if main else "unstarted"}},
            "workflows": {"work": {"statuses": ["open"]}},
            "scope_types": {self.selector_type: {"node_type": "project",
                                                 "active": {"status_categories": ["active", "unstarted"]}}},
            "edge_kinds": {"belongs-to": {"directed": True}},
            "scope_relations": {"roster": {"edge_kind": "belongs-to", "directed": True,
                                            "source_types": ["issue"], "target_scope_types": [self.selector_type],
                                            "membership": {"active": {"min": 0}, "overlay": {"mode": "none"}}}},
        }


class DeploymentPlug(FakePlug):
    sv2 = f"{1:032x}"
    coordinator = f"{2:032x}"
    sv2_issue = "44444444444444444444444444444444"
    coordinator_gate = "55555555555555555555555555555555"
    memberships = {ISSUE_ID: MAIN_ID, SECOND_ID: MAIN_ID, sv2_issue: sv2, coordinator_gate: coordinator}

    def __init__(self):
        self.sealed_names = {
            MAIN_ID: "ops", self.sv2: "sv2", self.coordinator: "plugs-coordinator",
            **{f"{index + 3:032x}": f"synthetic-history-{index + 1:02d}" for index in range(16)},
        }
        super().__init__(marked=True, scope_names={
            ident: f"Project {name}" for ident, name in self.sealed_names.items()
        })

    def records(self, revision):
        issue, gate = super().records(revision)
        return [
            issue, {**gate, "type": "gate", "name": "Ops gate", "fields": {"title": "Ops gate"}},
            {**issue, "id": self.sv2_issue, "name": "Signals issue", "fields": {"title": "Signals issue"}},
            {**gate, "id": self.coordinator_gate, "type": "gate", "name": "Coordinator gate",
             "fields": {"title": "Coordinator gate"}},
        ]

    def scoped_records(self, scope_id, revision):
        return [row for row in self.records(revision) if self.memberships.get(row["id"]) == scope_id]

    def ontology(self, main):
        document = super().ontology(main)
        document["types"]["gate"] = {"workflow": "work"}
        document["edge_kinds"] = {"belongs_to": {"properties": {"primary": {"type": "boolean"}}}}
        document["scope_relations"] = {"in_project": {
            "edge_kind": "belongs_to", "directed": True, "source_types": ["issue", "gate"],
            "target_scope_types": ["project"], "membership": {
                "active": {"min": 0}, "predicates": [{"property": "primary", "equals": True, "min": 0, "max": 1}],
                "overlay": {"mode": "from_predicate", "property": "primary", "equals": True},
            },
        }}
        return document


# Let main() start the real poll, history, discovery and HTTP handlers. The
# subclass only reports the ephemeral port after the listener is ready.
CONSOLE_LAUNCH = """
import errno
import json
import sys
from functools import partial
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import server

if len(sys.argv) > 3:
    server.rpc = partial(server.rpc, timeout=float(sys.argv[3]))

class TestServer(server.Server):
    def server_activate(self):
        super().server_activate()
        Path(sys.argv[2]).write_text(str(self.server_port))

fault_path = Path(sys.argv[2]).with_name("retirement-fault")
original_write = server._write
original_prune = server.prune_projections

def check_fault(phase):
    try:
        fault = fault_path.read_text()
    except FileNotFoundError:
        return
    if fault == phase:
        raise OSError(errno.ENOSPC, "synthetic retirement failure: " + phase)

def write(name, data, **kwargs):
    if name == "scope-contract.json":
        check_fault(json.loads(data)["mode"])
    elif name == "last-snapshot.json":
        check_fault("publish-snapshot")
    elif name == "observed.json" and "changes" in json.loads(data):
        check_fault("publish-observations")
    return original_write(name, data, **kwargs)

def prune(keep=None):
    if keep is None:
        check_fault("cleanup")
    return original_prune(keep)

assert server.BIND == ["127.0.0.1"] and server.PORT == 0
server._write = write
server.prune_projections = prune
server.Server = TestServer
server.main()
"""


class ConsoleProcess:
    def __init__(self, temp, plug, *, inventory=None, state=None, mode='auto', rpc_timeout=None, plug_url=None, fault=None):
        self.temp = temp
        self.state = state or temp / "state"
        self.port_file = temp / "port"
        self.retirement_fault = temp / "retirement-fault"
        self.log = temp / "console.log"
        if fault:
            self.retirement_fault.write_text(fault)
        host, port = plug.httpd.server_address
        env = {key: value for key, value in os.environ.items() if not key.startswith("PLUG_CONSOLE_")}
        env.update({
            "PLUG_CONSOLE_PLUG_URL": plug_url or f"http://{host}:{port}/rpc/v1",
            "PLUG_CONSOLE_PLUG_CONFIG": str(temp / "unused-config.yaml"),
            "PLUG_CONSOLE_STATE": str(self.state),
            "PLUG_CONSOLE_SCOPE_MODE": mode,
            "PLUG_CONSOLE_BIND": "127.0.0.1",
            "PLUG_CONSOLE_PORT": "0",
            "PLUG_CONSOLE_POLL": "0.04",
            "PLUG_CONSOLE_PRESENCE": "0.05",
            "PLUG_CONSOLE_FULL_REFRESH": "0.12",
            "PLUG_CONSOLE_DISCOVERY": "0.07",
            "PLUG_CONSOLE_DISCOVER_PASEO": "0",
        })
        if inventory is not None:
            path = temp / "inventory.json"
            path.write_text(json.dumps(inventory))
            env["PLUG_CONSOLE_SCOPES"] = str(path)
        if plug.token:
            path = temp / "token"
            path.write_text(plug.token + "\n")
            env["PLUG_CONSOLE_PLUG_TOKEN_FILE"] = str(path)
        launch = [sys.executable, "-I", "-B", "-u", "-c", CONSOLE_LAUNCH, str(ROOT), str(self.port_file)]
        if rpc_timeout is not None:
            launch.append(str(rpc_timeout))
        with self.log.open("wb") as log:
            self.process = subprocess.Popen(launch, cwd=ROOT, env=env, stdout=log, stderr=log)

    def close(self):
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=3)

    def get(self, path, **params):
        if params:
            path += "?" + urlencode(params)
        port = int(self.port_file.read_text() or "0")
        if not port:
            raise FileNotFoundError(self.port_file)
        return request(("127.0.0.1", port), "GET", path)

    def wait_for(self, description, check, *, timeout=8):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and self.process.poll() is None:
            try:
                result = check()
                if result:
                    return result
            except FileNotFoundError:
                pass
            time.sleep(0.02)
        raise AssertionError(f"Timed out waiting for {description}\n{self.log.read_text()[-6000:]}")

    def publication(self, revision, *, after=None):
        def matching_publication():
            if not self.port_file.exists() or not self.port_file.stat().st_size:
                return None
            snap_status, snapshot = self.get("/api/snapshot")
            graph_status, graph = self.get("/api/graph")
            plug = snapshot.get("plug") or {}
            if (snap_status == graph_status == 200 and plug.get("status") == "live"
                    and plug.get("incarnation") == graph.get("pl:incarnation") == INCARNATION
                    and plug.get("revision") == graph.get("pl:revision") == revision
                    and snapshot.get("version") == graph.get("pl:version")
                    and (after is None or snapshot["version"] > after)):
                return snapshot, graph
            return None

        return self.wait_for(f"matching live snapshot and graph at revision {revision}", matching_publication)


class PlugFixtureTest(unittest.TestCase):
    def fake(self, **kwargs):
        plug = FakePlug(**kwargs)
        self.addCleanup(plug.close)
        return plug


class MarkedWireTests(PlugFixtureTest):
    def test_removed_positions_take_precedence_on_same_incarnation(self):
        plug = self.fake()
        _, before = plug.rpc("server.hello", {})
        self.assertEqual(before["result"]["defaultProject"], LEGACY_PROJECT)
        typed = {"scope": plug.scope(MAIN_ID)}
        self.assertEqual(plug.rpc("presence.list", {"_meta": typed})[1]["error"]["code"], -32602)
        self.assertIn("result", plug.rpc("presence.list", {"project": LEGACY_PROJECT})[1])

        plug.cutover()
        _, after = plug.rpc("server.hello", {})
        self.assertEqual(after["result"]["incarnation"], before["result"]["incarnation"])
        self.assertNotIn("defaultProject", after["result"])
        self.assertIs(plug.rpc("node.capabilities", {})[1]["result"]["typedScopeSelectors"], True)
        for params, position in (
            ({"_meta": {"project": LEGACY_PROJECT}}, "_meta.project"),
            ({"project": LEGACY_PROJECT}, "project"),
            ({"_meta": {**typed, "project": None}}, "_meta.project"),
            ({"project": "", "_meta": typed}, "project"),
            ({"project": "", "_meta": {**typed, "project": None}}, "_meta.project"),
        ):
            with self.subTest(params=params):
                status, reply = plug.rpc("presence.list", params)
                self.assertEqual(status, 200)
                self.assertEqual(reply["error"], wire_error(
                    -32059, "scope_selector_removed", details={"input": position, "replacement": "_meta.scope"}
                )["error"])
        self.assertEqual(plug.rpc("presence.list", {"_meta": typed})[1]["result"]["scope"], typed["scope"])

    def test_missing_scope_only_on_required_reads_without_a_default(self):
        plug = self.fake(marked=True)
        for method in sorted(REQUIRED_SCOPE):
            with self.subTest(method=method):
                params = {"asOf": pin(MARKED_REV)} if method == "history.query" else {}
                status, reply = plug.rpc(method, params)
                self.assertEqual(status, 200)
                self.assertEqual(reply["error"], wire_error(
                    -32060, "scope_selector_required", hint="supply _meta.scope with type and id"
                )["error"])
        self.assertEqual(plug.rpc("presence.list", {"_meta": {"scope": None}})[1]["error"]["code"], -32602)
        for method, params in (
            ("bead.get", {"id": {"id": ISSUE_ID}}),
            ("history.get", {"ref": {"id": ISSUE_ID}, "asOf": pin(MARKED_REV)}),
            ("view.run", {"definition": {"filter": {}, "fields": []}}),
        ):
            with self.subTest(method=method):
                self.assertIn("result", plug.rpc(method, params)[1])

    def test_default_changes_unscoped_view_from_inventory_to_members(self):
        definition = {"definition": {"filter": {"types": ["project"]}, "fields": [], "budgetTokens": 1}}
        no_default = self.fake(marked=True)
        first = no_default.rpc("view.run", definition)[1]["result"]
        self.assertEqual([row["id"] for row in first["items"]], [MAIN_ID])
        second = no_default.rpc("view.run", {**definition, "cursor": first["nextCursor"]})[1]["result"]
        self.assertEqual([row["id"] for row in second["items"]], [EMPTY_ID])
        for hidden in (False, True):
            with self.subTest(hidden=hidden):
                configured = self.fake(marked=True, default=MAIN_ID, hide_default=hidden)
                self.assertEqual(configured.rpc("view.run", definition)[1]["result"]["items"], [])
                result = configured.rpc("presence.list", {})[1]["result"]
                self.assertEqual(result["scope"], configured.scope(MAIN_ID))

    def test_cursor_remains_bound_to_its_scope_pin_and_contract(self):
        plug = self.fake()
        request = {"asOf": pin(LEGACY_REV), "_meta": {"project": LEGACY_PROJECT}}
        first = plug.rpc("history.query", request)[1]["result"]
        cursor = first["nextCursor"]
        plug.cutover()
        typed = {"asOf": pin(LEGACY_REV), "_meta": {"scope": plug.scope(MAIN_ID)}}
        self.assertEqual(plug.rpc("history.query", {**typed, "cursor": cursor})[1]["error"]["code"], -32602)
        first = plug.rpc("history.query", typed)[1]["result"]
        self.assertEqual(first["items"][0]["project"], LEGACY_PROJECT)
        second = plug.rpc("history.query", {**typed, "cursor": first["nextCursor"]})[1]["result"]
        self.assertEqual(second["asOf"], pin(LEGACY_REV))
        self.assertEqual([row["id"] for row in second["items"]], [LEGACY_ONLY])


class MarkedConsoleTests(PlugFixtureTest):
    def setUp(self):
        self.temp = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def console(self, plug, name, **kwargs):
        temp = self.temp / name
        temp.mkdir()
        console = ConsoleProcess(temp, plug, **kwargs)
        self.addCleanup(console.close)
        return console

    def node(self, graph, uri):
        nodes = [node for node in graph["@graph"] if node["@id"] == uri]
        self.assertEqual(len(nodes), 1, f"expected one graph node for {uri}")
        return nodes[0]

    def assert_scoped_marked_reads(self, calls, plug):
        selectors = [plug.scope(ident) for ident in plug.scope_names]
        for call in calls:
            if call.phase != "marked" or call.error == "scope_selector_removed":
                continue
            self.assertIn(call.method, READ_METHODS)
            meta = call.params.get("_meta", {})
            self.assertNotIn("project", call.params, call)
            self.assertNotIn("project", meta, call)
            if call.method in DISCOVERY_METHODS:
                self.assertEqual(call.params, {}, call)
            elif call.method == "ontology.get" and not call.params:
                self.assertIn(call.error, ("scope_selector_required", "not_found"), call)
            elif not inventory_view(call):
                self.assertIn(call.scope, selectors, call)

    def test_warm_cutover_during_cursor_continuation_rehandshakes_and_publishes(self):
        plug = self.fake()
        console = self.console(plug, "warm", inventory=[plug.scope(MAIN_ID)])
        legacy, graph = console.publication(LEGACY_REV)
        legacy_status = console.get("/api/status")[1]["plug"]
        self.assertEqual(legacy_status["scopeMode"], "legacy")
        self.assertEqual(legacy_status["contractGeneration"], graph["pl:freshness"]["contractGeneration"])
        self.assertEqual(legacy_status["defaultProject"], LEGACY_PROJECT)
        self.assertEqual(self.node(graph, project_uri(LEGACY_PROJECT))["pl:name"], LEGACY_PROJECT)
        record = self.node(graph, "plug://legacy/" + ISSUE_ID)
        self.assertEqual(record["pl:readCommand"], ["plug", "--project", LEGACY_PROJECT, "--json", "get", ISSUE_ID])
        self.assertIn(LEGACY_SESSION, json.dumps(legacy))
        self.assertEqual(console.get("/api/issue", id=ISSUE_ID, project=LEGACY_PROJECT, lease=1)[0], 200)
        console.wait_for("legacy history backfill",
                         lambda: console.get("/api/health")[1]["historyQueue"] == 0)
        before = plug.recorded_calls()
        self.assertEqual(before[0][:3], ("legacy", "server.hello", {}))
        self.assertTrue(any(call.method == "history.query" and call.params.get("cursor") for call in before))
        self.assertFalse(any(call.method == "node.capabilities" for call in before))

        entered, resume = plug.pause_marked_hello()
        try:
            plug.cutover_on_next_history_page()
            self.assertTrue(entered.wait(timeout=3), "legacy refusal did not promptly trigger a new hello")
            self.assertNotIn(LEGACY_ONLY, json.dumps(console.get("/api/snapshot")[1]))
            self.assertNotIn(LEGACY_SESSION, json.dumps(console.get("/api/graph")[1]))
            self.assertFalse(console.get("/api/health")[1]["ok"])
        finally:
            resume.set()
        typed, graph = console.publication(MARKED_REV, after=legacy["version"])
        typed_status = console.get("/api/status")[1]["plug"]
        self.assertEqual(typed_status["scopeMode"], "typed")
        self.assertGreater(typed_status["contractGeneration"], legacy_status["contractGeneration"])
        self.assertCountEqual([row["id"] for row in typed["items"]], [ISSUE_ID, SECOND_ID])
        self.assertNotIn(LEGACY_ONLY, json.dumps([typed, graph]))
        self.assertNotIn(LEGACY_SESSION, json.dumps([typed, graph]))
        self.assertIn(TYPED_SESSION, json.dumps(typed))
        self.node(graph, typed_uri(MAIN_ID))
        self.node(graph, typed_uri(EMPTY_ID))

        query = {"scope": typed_uri(MAIN_ID), "id": typed_uri(ISSUE_ID), "lease": 1}
        status, detail = console.get("/api/issue", **query)
        self.assertEqual(status, 200, detail)
        self.assertEqual((detail["id"], detail["revision"], detail["incarnation"]),
                         (ISSUE_ID, MARKED_REV, INCARNATION))
        self.assertEqual(console.get("/api/issue", **{**query, "scope": typed_uri(EMPTY_ID)})[0], 404)
        self.assertEqual(console.get("/api/issue", project=LEGACY_PROJECT, id=LEGACY_ONLY)[0], 400)
        calls = plug.recorded_calls()
        marked = [call for call in calls if call.phase == "marked"]
        refused = marked[0]
        self.assertEqual((refused.method, refused.error), ("history.query", "scope_selector_removed"))
        self.assertTrue(refused.params["cursor"].startswith("legacy:history.query:"))
        self.assertEqual([call.method for call in marked[1:3]], ["server.hello", "node.capabilities"])
        self.assertFalse(any(call.params.get("cursor") == refused.params["cursor"] for call in marked[1:]))
        self.assertTrue(any(call.method == "history.query" and call.params.get("cursor", "").startswith(
            "marked:history.query:project/" + MAIN_ID) for call in marked))
        inventory_reads = [call for call in marked if inventory_view(call)]
        self.assertTrue(inventory_reads)
        self.assertTrue(all("cursor" not in call.params and call.scope is None for call in inventory_reads))
        for phase in ("legacy", "marked"):
            self.assertTrue(any(call.phase == phase and call.method == "bead.blocked" and call.params.get("cursor")
                                and call.error is None for call in calls))
        self.assertFalse(any(call.method in ("bead.get", "history.get") and call.scope == plug.scope(EMPTY_ID)
                             and {"id": ISSUE_ID} in (call.params.get("id"), call.params.get("ref"))
                             for call in calls))
        self.assertIn(Call("marked", "ontology.get", {}, "scope_selector_required"), marked)
        self.assertTrue(any(call.method == "ontology.get" and call.scope == plug.scope(MAIN_ID)
                            for call in marked))
        self.assertTrue(any(call.method == "bead.get" and call.params.get("id") == {"id": ISSUE_ID}
                            for call in marked))
        self.assertTrue(any(call.method == "history.get" and call.params["asOf"] == pin(MARKED_REV)
                            for call in marked))
        self.assert_scoped_marked_reads(calls, plug)

    def test_operator_inventory_uses_selector_key_with_visible_or_hidden_default(self):
        for hidden in (False, True):
            with self.subTest(hidden_default=hidden):
                plug = self.fake(marked=True, selector_type="portfolio", default=DENIED_ID if hidden else MAIN_ID,
                                 hide_default=hidden, token=TOKEN)
                inventory = [{**plug.scope(MAIN_ID), "name": LEGACY_PROJECT}, plug.scope(EMPTY_ID)]
                console = self.console(plug, f"inventory-{hidden}", inventory=inventory)
                snapshot, graph = console.publication(MARKED_REV)
                main = self.node(graph, typed_uri(MAIN_ID))
                self.assertEqual(main["@type"], "pl:Project")
                self.assertEqual(main["pl:scopeType"], "portfolio")
                self.assertIn(LEGACY_PROJECT, main["pl:legacyNames"])
                ontology = self.node(graph, main["pl:ontology"]["@id"])
                self.assertIn("portfolio", ontology["pl:scopeTypes"])
                self.assertIn("roster", ontology["pl:scopeRelations"])
                membership = next(node for node in graph["@graph"] if node.get("pl:membership")
                                  and node.get("pl:from") == {"@id": typed_uri(ISSUE_ID)})
                self.assertEqual((membership["pl:relation"], membership["pl:kind"]), ("roster", "belongs-to"))
                command = self.node(graph, typed_uri(ISSUE_ID))["pl:readCommand"]
                self.assertEqual(command, ["plug", "--scope", "portfolio/" + MAIN_ID, "--json", "get", ISSUE_ID])
                calls = plug.recorded_calls()
                self.assertEqual([call.method for call in calls[:2]], ["server.hello", "node.capabilities"])
                self.assertFalse(any(inventory_view(call) for call in calls), calls)
                if hidden:
                    self.assertIn(Call("marked", "ontology.get", {}, "not_found"), calls)
                self.assertTrue(any(call.method == "history.query" and call.scope == plug.scope(MAIN_ID)
                                    for call in calls))
                self.assert_scoped_marked_reads(calls, plug)
                self.assertNotIn(TOKEN, json.dumps([snapshot, graph, console.get("/api/status"), console.get("/api/health")]))
                self.assertNotIn(TOKEN, console.log.read_text())

    def test_deployment_inventory_retains_all_19_scopes_after_warm_polls(self):
        plug = DeploymentPlug()
        self.addCleanup(plug.close)
        staged = [{**plug.scope(ident), "name": name} for ident, name in plug.sealed_names.items()]
        console = self.console(plug, "deployment", inventory=staged)
        initial, _ = console.publication(MARKED_REV)
        self.assertEqual(initial["plug"]["authMode"], "anonymous")
        self.assertNotIn("defaultScope", initial["plug"])

        counts = Counter(plug.memberships.values())
        empty_ids = plug.scope_names.keys() - counts.keys()
        self.assertEqual((len(plug.scope_names), len(empty_ids)), (19, 16))
        expected = [(f"project/{ident}", counts[ident]) for ident in plug.scope_names]
        self.assertCountEqual([(row["name"], row["count"]) for row in initial["projects"]], expected)

        def each_empty_scope_was_polled_four_times():
            visits = Counter(call.scope["id"] for call in plug.recorded_calls()
                             if call.method == "history.query" and call.error is None and call.scope
                             and not call.params.get("cursor"))
            return all(visits[ident] >= 4 for ident in empty_ids)

        console.wait_for("four successful polls of each empty scope", each_empty_scope_was_polled_four_times)
        _, current = console.get("/api/snapshot")
        warm, graph = console.publication(MARKED_REV, after=current["version"])
        self.assertCountEqual([(row["name"], row["count"]) for row in warm["projects"]], expected)
        self.assertEqual(warm["plug"]["bootId"], initial["plug"]["bootId"])
        self.assertEqual(warm["plug"]["contractGeneration"], initial["plug"]["contractGeneration"])

        for ident, legacy_name in plug.sealed_names.items():
            scope = self.node(graph, typed_uri(ident))
            self.assertEqual(scope["pl:scopeKey"], f"project/{ident}")
            self.assertEqual(scope["pl:legacyNames"], [legacy_name])
            self.assertEqual(scope["pl:name"], plug.scope_names[ident])
            self.assertEqual(scope["pl:recordCount"], counts[ident])
        ops = self.node(graph, typed_uri(MAIN_ID))
        ontology = self.node(graph, ops["pl:ontology"]["@id"])
        self.assertEqual(set(ontology["pl:scopeTypes"]), {"project"})
        self.assertEqual(ontology["pl:scopeTypes"]["project"]["node_type"], "project")
        self.assertEqual(set(ontology["pl:scopeRelations"]), {"in_project"})
        relation = ontology["pl:scopeRelations"]["in_project"]
        self.assertEqual(relation["edge_kind"], "belongs_to")
        self.assertCountEqual(relation["source_types"], ["issue", "gate"])
        self.assertEqual(relation["target_scope_types"], ["project"])
        predicate, = relation["membership"]["predicates"]
        self.assertEqual(predicate["property"], "primary")
        self.assertIs(predicate["equals"], True)
        overlay = relation["membership"]["overlay"]
        self.assertEqual((overlay["mode"], overlay["property"]), ("from_predicate", "primary"))
        self.assertIs(overlay["equals"], True)
        edge_kind_ref, = ontology["pl:edgeKinds"]
        edge_kind = self.node(graph, edge_kind_ref["@id"])
        self.assertEqual(edge_kind["pl:name"], "belongs_to")
        self.assertEqual(edge_kind["pl:properties"], {"primary": {"type": "boolean"}})

        edges = [node for node in graph["@graph"] if node.get("pl:membership")]
        self.assertCountEqual(
            [(node["pl:from"]["@id"], node["pl:to"]["@id"]) for node in edges],
            [(typed_uri(record), typed_uri(ident)) for record, ident in plug.memberships.items()],
        )
        for edge in edges:
            self.assertEqual((edge["pl:relation"], edge["pl:kind"]), ("in_project", "belongs_to"))
            self.assertEqual(edge["pl:properties"], {})  # A scoped read does not disclose the stored edge properties.

        calls = plug.recorded_calls()
        views = [call for call in calls if inventory_view(call)]
        self.assertTrue(views)
        for call in views:
            self.assertNotIn("cursor", call.params)
            self.assertIsNone(call.scope, call)
            self.assertEqual(call.params["definition"]["filter"]["types"], ["project"])
            self.assertIsNone(call.error, call)
        qualified = {call.params["id"]["id"] for call in calls
                     if (call.method == "bead.get" and call.params.get("asOf") == pin(MARKED_REV)
                         and call.scope and call.params.get("id") == {"id": call.scope["id"]})}
        self.assertEqual(qualified, plug.sealed_names.keys())
        self.assert_scoped_marked_reads(calls, plug)

    def test_stock_related_links_and_changes_require_scoped_retained_locality(self):
        hidden = "unreadable-fixture-link-target"

        class LinkedPlug(FakePlug):
            def records(self, revision):
                rows = super().records(revision)
                for row in rows:
                    row["revision"] = min(revision, MARKED_REV + 2)
                    if revision == MARKED_REV + 1:
                        target = SECOND_ID if row["id"] == ISSUE_ID else ISSUE_ID
                        row["links"] = [{"kind": "related", "to": {"id": target, "branch": 0}}]
                        if row["id"] == SECOND_ID:
                            row["links"][0]["targetKind"] = "external"
                    if revision >= MARKED_REV + 3 and row["id"] == ISSUE_ID:
                        row["revision"] = min(revision, MARKED_REV + 4)
                        if revision == MARKED_REV + 3:
                            row["links"] = [
                                {"kind": "related", "to": {"id": SECOND_ID, "branch": 0}},
                                {"kind": "related", "to": {"id": hidden, "branch": 0}},
                            ]
                return rows

            def scoped_records(self, scope_id, revision):
                rows = self.records(revision)
                if revision >= MARKED_REV + 3:
                    if revision == MARKED_REV + 5 and scope_id != MAIN_ID:
                        return []
                    return [row for row in rows if row["id"] == (ISSUE_ID if scope_id == MAIN_ID else SECOND_ID)]
                return rows if scope_id == MAIN_ID else []

            def dispatch(self, method, params):
                if method in ("history.get", "bead.get") and {"id": hidden} in (params.get("ref"), params.get("id")):
                    return wire_error(-32000, "not_found")
                reply = super().dispatch(method, params)
                if method == "history.query" and "result" in reply:
                    for row in reply["result"]["items"]:
                        if "links" in row:
                            if params["asOf"]["revision"] >= MARKED_REV + 3:
                                # Stock scoped rows omit this cross-project edge.
                                row.pop("links")
                                continue
                            row["links"] = [{**{k: v for k, v in link.items() if k != "targetKind"},
                                             "from": row["id"]} for link in row["links"]]
                return reply

        plug = LinkedPlug(marked=True)
        self.addCleanup(plug.close)
        inventory = [plug.scope(ident) for ident in plug.scope_names]
        console = self.console(plug, "stock-links", mode="typed", inventory=inventory)
        self.assertNotIn(plug.httpd.server_port, (7790, 7791, 7792))

        def settled(revision, app=console, count=2, await_ops=()):
            expected = set(await_ops)

            def with_history():
                snap, graph = app.publication(revision)
                if len(snap["items"]) != count or not all(item.get("historyLoaded") for item in snap["items"]):
                    return None
                observed = {(e["op"], e["revision"] - MARKED_REV) for e in snap["feed"] if e["kind"] == "link"}
                if expected <= observed:
                    return snap, graph
            return app.wait_for(f"pinned history and link observations at revision {revision}", with_history)

        def assert_links(publication, expected_edge_count, expected_ops):
            snap, graph = publication
            self.assertNotIn(hidden, json.dumps([snap, graph]))
            edges = [node for node in graph["@graph"] if node.get("pl:source") == "history.query.link"]
            self.assertEqual([(e["pl:from"]["@id"], e["pl:to"]["@id"], e["pl:kind"]) for e in edges],
                             [(typed_uri(ISSUE_ID), typed_uri(SECOND_ID), "related")] * expected_edge_count)
            changes = [node for node in graph["@graph"] if node["@type"] == "pl:Change"
                       and node["pl:kind"] == "link"]
            events = [event for event in snap["feed"] if event["kind"] == "link"]
            for event in events:
                self.assertEqual((event["id"], event["to"], event["linkKind"], event["scopeNodes"]),
                                 (ISSUE_ID, SECOND_ID, "related", [typed_uri(MAIN_ID)]))
                self.assertFalse(any(key.startswith("_") for key in event))
            self.assertCountEqual([(event["op"], event["revision"] - MARKED_REV) for event in events], expected_ops)
            self.assertCountEqual([(node["pl:op"], node["pl:revision"] - MARKED_REV) for node in changes], expected_ops)

        assert_links(settled(MARKED_REV), 0, [])
        for step, edge_count, ops in ((1, 1, [("added", 1)]), (2, 0, [("added", 1), ("removed", 2)])):
            with plug.lock:
                plug.revision = MARKED_REV + step
            with self.subTest(revision=plug.revision):
                assert_links(settled(plug.revision, await_ops=ops), edge_count, ops)

        calls = plug.recorded_calls()
        self.assertTrue(any(call.method == "history.get" and call.scope == plug.scope(MAIN_ID)
                            and call.params.get("ref") == {"id": ISSUE_ID}
                            and call.params["asOf"] == pin(MARKED_REV + 1) for call in calls))

        def removal_saved():
            try:
                journal = json.loads((console.state / "observed.json").read_text())
            except FileNotFoundError:
                return False
            return any(event.get("op") == "removed" and event.get("id") == ISSUE_ID
                       for event in journal["changes"])

        console.wait_for("saved removal observation", removal_saved)
        console.close()
        restarted = self.console(plug, "stock-links-restarted", mode="typed", inventory=inventory,
                                 state=console.state)
        with self.subTest(restarted=True):
            assert_links(settled(MARKED_REV + 2, restarted), 0, [("added", 1), ("removed", 2)])

        historical = [("added", 1), ("removed", 2)]
        for step, count, edges, ops in (
            (3, 2, 1, [*historical, ("added", 3)]),
            (4, 2, 0, [*historical, ("added", 3), ("removed", 4)]),
            (5, 1, 0, []),
            (6, 2, 0, []),
        ):
            with plug.lock:
                plug.revision = MARKED_REV + step
            with self.subTest(revision=plug.revision):
                assert_links(settled(plug.revision, restarted, count, ops), edges, ops)
        self.assertFalse(any(call.method in ("history.get", "bead.get")
                             and {"id": hidden} in (call.params.get("ref"), call.params.get("id"))
                             for call in plug.recorded_calls()))

    def test_presence_echo_mismatch_clears_prior_presence_and_retains_empty_scope(self):
        plug = self.fake(marked=True)
        console = self.console(plug, "presence", inventory=[plug.scope(MAIN_ID)])
        first, graph = console.publication(MARKED_REV)
        main = self.node(graph, typed_uri(MAIN_ID))
        self.assertIs(main["pl:presenceOk"], True)
        self.assertEqual(main["pl:presence"][0]["workingOn"], [typed_uri(ISSUE_ID)])
        empty = self.node(graph, typed_uri(EMPTY_ID))
        self.assertIs(empty["pl:presenceOk"], True)
        self.assertEqual(empty["pl:presence"], [])
        self.assertIn(TYPED_SESSION, json.dumps(first))

        plug.mismatch_presence()
        empty_key = "project/" + EMPTY_ID

        def enough_empty_reads():
            return sum(call.method == "history.query" and call.error is None
                       and call.scope == plug.scope(EMPTY_ID)
                       for call in plug.recorded_calls()) >= 4

        console.wait_for("four successful empty cohort reads", enough_empty_reads)
        final, graph = console.publication(MARKED_REV, after=first["version"])
        self.assertIs(self.node(graph, typed_uri(MAIN_ID))["pl:presenceOk"], False)
        self.assertEqual(self.node(graph, typed_uri(EMPTY_ID))["pl:recordCount"], 0)
        self.assertIn(empty_key, console.get("/api/health")[1]["projects"])
        self.assertNotIn(WRONG_SESSION, json.dumps([final, graph]))
        self.assertNotIn(TYPED_SESSION, json.dumps([final, graph]))
        self.assert_scoped_marked_reads(plug.recorded_calls(), plug)

    def test_denied_inventory_cannot_publish_a_successful_empty_scope(self):
        plug = self.fake(marked=True, default=DENIED_ID, hide_default=True)
        console = self.console(plug, "denied", inventory=[plug.scope(DENIED_ID)])

        def denied():
            _, health = console.get("/api/health")
            error = health.get("error") or ""
            return health if "not_found" in error or "scope_inventory" in error else None

        status = console.wait_for("visible denied inventory error", denied)
        self.assertFalse(status["ok"])
        self.assertNotIn("project/" + DENIED_ID, status["projects"])
        self.assertNotIn(DENIED_ID, json.dumps(console.get("/api/graph")[1]))
        self.assertTrue(any(call.error == "not_found"
                            and call.scope == plug.scope(DENIED_ID)
                            for call in plug.recorded_calls()))

    def test_forced_legacy_against_marked_stays_down_without_a_head_probe(self):
        plug = self.fake(marked=True)
        console = self.console(plug, "wrong-mode", mode="legacy")
        def settled():
            _, health = console.get("/api/health")
            return health if health.get("ok") or health.get("error") else None
        health = console.wait_for("scope contract decision", settled)
        self.assertFalse(health["ok"], "a forced legacy mismatch must keep the board unavailable")
        self.assertIn("scope_mode_unknown", health["error"])
        self.assertEqual({call.method for call in plug.recorded_calls()}, {"server.hello"})

    def test_auto_requires_positive_typed_capability(self):
        plug = self.fake(marked=True, capabilities=False)
        console = self.console(plug, "unknown")
        console.wait_for("visible unknown scope mode error", lambda: "scope_mode_unknown" in (
            console.get("/api/health")[1].get("error") or ""
        ))
        self.assertEqual([call.method for call in plug.recorded_calls()], ["server.hello", "node.capabilities"])

    def test_typed_selector_refusal_rehandshakes_without_an_unscoped_retry(self):
        plug = self.fake(marked=True, default=MAIN_ID)
        console = self.console(plug, "typed-refusal", inventory=[plug.scope(MAIN_ID)])
        before, _ = console.publication(MARKED_REV)
        original = console.get("/api/status")[1]["plug"]["contractGeneration"]
        plug.reject_next_typed_head()

        def renegotiated():
            status = console.get("/api/status")[1]["plug"]
            return status.get("scopeMode") == "typed" and status.get("contractGeneration", 0) > original

        console.wait_for("a new typed contract generation", renegotiated)
        console.publication(MARKED_REV, after=before["version"])
        calls = plug.recorded_calls()
        rejected = [idx for idx, call in enumerate(calls) if call.error == "invalid_params"]
        self.assertEqual(len(rejected), 1, calls)
        start = rejected[0]
        self.assertEqual(calls[start].scope, plug.scope(MAIN_ID))
        self.assertEqual([call.method for call in calls[start + 1:start + 3]], ["server.hello", "node.capabilities"])
        self.assert_scoped_marked_reads(calls, plug)

    def test_rpc_failure_keeps_safe_details_for_both_http_response_paths(self):
        for status in (200, 403):
            with self.subTest(http_status=status):
                plug = self.fake(marked=True, default=MAIN_ID, token=TOKEN)
                with plug.lock:
                    plug.blockers_fault = (status, wire_error(
                        -32004, "forbidden", details={"input": "_meta.scope",
                                                    "replacement": TOKEN, "private": "synthetic private diagnostic"}
                    ))
                console = self.console(plug, f"diagnostic-{status}", inventory=[plug.scope(MAIN_ID)])

                def details():
                    payload = console.get("/api/status")[1]["plug"]
                    return payload if payload.get("errorDetails") else None

                failure = console.wait_for("safe RPC diagnostics in console status", details)
                self.assertIn("forbidden", failure["error"])
                self.assertEqual(failure["errorDetails"], {"input": "_meta.scope", "replacement": "[redacted]"})
                self.assertNotIn(TOKEN, console.log.read_text())

    def test_restart_retires_pre_r_persisted_state_at_same_incarnation(self):
        plug = self.fake()
        legacy = self.console(plug, "pre-r")
        before, before_graph = legacy.publication(LEGACY_REV)
        disk_path = legacy.state / "last-snapshot.json"
        disk = legacy.wait_for("pre-R snapshot written to disk", lambda: json.loads(disk_path.read_text()))
        self.assertIn(LEGACY_ONLY, json.dumps(disk))
        self.assertIn(LEGACY_SESSION, json.dumps(disk))
        self.assertEqual(disk["plug"]["incarnation"], INCARNATION)
        self.assertTrue(list(legacy.state.glob("projection-*.json")))
        self.node(before_graph, project_uri(LEGACY_PROJECT))
        self.assertEqual(legacy.get("/api/issue", id=LEGACY_ONLY, project=LEGACY_PROJECT)[0], 200)
        legacy.wait_for("pre-R history cache written to disk",
                        lambda: "entries" in json.loads((legacy.state / "history.json").read_text()))
        legacy.close()

        # Exercise the compatibility path for state written before scope-contract.json existed.
        (legacy.state / "scope-contract.json").unlink(missing_ok=True)
        (legacy.state / "projects.json").write_text(json.dumps({
            "known": [LEGACY_PROJECT, GHOST_PROJECT],
            "negative": {NEGATIVE_PROJECT: time.time()},
        }))
        (legacy.state / "observed.json").write_text(json.dumps({
            "incarnation": INCARNATION,
            "changes": [{"kind": "field", "time": datetime.now(timezone.utc).isoformat(),
                         "id": LEGACY_ONLY, "revision": LEGACY_REV, "project": GHOST_PROJECT,
                         "field": "title", "to": "Revoked synthetic observation"}],
        }))
        plug.cutover()
        start = len(plug.recorded_calls())
        entered, resume = plug.pause_marked_hello()
        try:
            restarted = self.console(plug, "restart", state=legacy.state, inventory=[plug.scope(MAIN_ID)])
            self.assertTrue(entered.wait(timeout=3), "restart did not begin its handshake")
            _, startup = restarted.wait_for("cold HTTP listener", lambda: restarted.get("/api/snapshot"))
            self.assertNotIn(LEGACY_ONLY, json.dumps(startup))
            self.assertNotIn(LEGACY_SESSION, json.dumps(restarted.get("/api/graph")[1]))
            self.assertFalse(restarted.get("/api/health")[1]["ok"])
        finally:
            resume.set()
        snapshot, graph = restarted.publication(MARKED_REV)
        self.assertNotEqual(snapshot["plug"]["bootId"], before["plug"]["bootId"])
        self.assertFalse(snapshot["plug"].get("restored"))
        self.assertEqual(restarted.get("/api/status")[1]["plug"]["scopeMode"], "typed")
        self.assertCountEqual([row["id"] for row in snapshot["items"]], [ISSUE_ID, SECOND_ID])
        self.assertEqual(restarted.get("/api/issue", id=LEGACY_ONLY, project=GHOST_PROJECT)[0], 400)
        persisted = restarted.wait_for("typed snapshot replacing the persisted image",
                                       lambda: json.loads(disk_path.read_text())["plug"]["revision"] == MARKED_REV)
        self.assertTrue(persisted)
        # Cutover saves the typed snapshot first, then atomically replaces the handoff journal.
        restarted.wait_for("qualified journal replacing the handoff", lambda:
                           "changes" in json.loads((legacy.state / "observed.json").read_text()))
        public = json.dumps([snapshot, graph])
        for forbidden in (LEGACY_ONLY, LEGACY_SESSION, GHOST_PROJECT, NEGATIVE_PROJECT, "Revoked synthetic observation"):
            self.assertNotIn(forbidden, public)
            for path in legacy.state.glob("*.json"):
                self.assertNotIn(forbidden, path.read_text(), path.name)
        calls = plug.recorded_calls()[start:]
        self.assertEqual(calls[0][:3], ("marked", "server.hello", {}))
        self.assertNotIn("scope_selector_removed", [call.error for call in calls])
        self.assert_scoped_marked_reads(calls, plug)

    def assert_retired_publication(self, console, before, forbidden):
        _, snapshot = console.get("/api/snapshot")
        _, graph = console.get("/api/graph")
        _, health = console.get("/api/health")
        _, heartbeat = console.get("/api/status")
        for image in (snapshot, graph, health, heartbeat):
            self.assertNotIn(forbidden, json.dumps(image))
        self.assertFalse(health["ok"])
        self.assertEqual(heartbeat["plug"]["status"], "down")
        self.assertEqual(snapshot["plug"]["status"], "down")
        generation = snapshot["plug"]["contractGeneration"]
        self.assertGreater(generation, before["plug"]["contractGeneration"])
        self.assertEqual(graph["pl:freshness"]["contractGeneration"], generation)
        self.assertEqual(heartbeat["plug"]["contractGeneration"], generation)
        self.assertEqual(snapshot["version"], graph["pl:version"])
        return generation

    def test_cutover_stays_retired_while_the_resetting_marker_cannot_be_written(self):
        self.check_cutover_retirement_failure("resetting")

    def test_cutover_stays_retired_when_removing_the_old_projection_fails(self):
        self.check_cutover_retirement_failure("cleanup")

    def test_cutover_stays_retired_until_the_new_mode_marker_is_written(self):
        self.check_cutover_retirement_failure("typed")

    def check_cutover_retirement_failure(self, phase):
        plug = self.fake()
        console = self.console(plug, "failed-cutover", inventory=[plug.scope(MAIN_ID)])
        before, _ = console.publication(LEGACY_REV)
        snapshot_path = console.state / "last-snapshot.json"
        console.wait_for("pre-cutover image on disk", snapshot_path.is_file)
        console.retirement_fault.write_text(phase)
        plug.cutover()
        diagnostic = f"synthetic retirement failure: {phase}"
        console.wait_for("local retirement fault", lambda: diagnostic in console.log.read_text())
        generation = self.assert_retired_publication(console, before, LEGACY_ONLY)
        self.assertEqual(console.get("/api/issue", id=LEGACY_ONLY, project=LEGACY_PROJECT)[0], 503)
        if phase == "resetting":
            self.assertIn(LEGACY_ONLY, snapshot_path.read_text())
        else:
            self.assertFalse(snapshot_path.exists())
            marker = json.loads((console.state / "scope-contract.json").read_text())
            self.assertEqual(marker, {"mode": "resetting", "generation": generation})
        console.retirement_fault.unlink()
        after, graph = console.publication(MARKED_REV, after=before["version"])
        self.assertEqual(after["plug"]["contractGeneration"], generation)
        self.assertNotIn(LEGACY_ONLY, json.dumps([after, graph]))
        console.wait_for("replacement snapshot on disk", lambda: (
            snapshot_path.exists() and json.loads(snapshot_path.read_text())["plug"]["revision"] == MARKED_REV
        ))

    def test_blocker_denial_retires_secondary_scope_and_retries_after_marker_failure(self):
        revoked_id = "44444444444444444444444444444444"

        class RevocablePlug(FakePlug):
            revoke_on_blockers = False
            denied_blocker_read = False

            def scoped_records(self, scope_id, revision):
                if scope_id == EMPTY_ID:
                    return [{**self.records(revision)[0], "id": revoked_id}]
                return super().scoped_records(scope_id, revision)

            def dispatch(self, method, params):
                if self.revoke_on_blockers and params.get("_meta", {}).get("scope") == self.scope(EMPTY_ID):
                    if method == "bead.blocked":
                        self.denied_blocker_read = True
                    if self.denied_blocker_read and method in ("bead.blocked", "presence.list"):
                        return wire_error(-32000, "not_found")
                return super().dispatch(method, params)

        plug = RevocablePlug(marked=True, token=TOKEN)
        self.addCleanup(plug.close)
        console = self.console(plug, "failed-revocation", inventory=[plug.scope(MAIN_ID)])
        before, _ = console.publication(MARKED_REV)
        self.assertIn(revoked_id, json.dumps(before))
        console.retirement_fault.write_text("typed")
        with plug.lock:
            plug.revoke_on_blockers = True
            plug.revision += 1
        console.wait_for("secondary scope blocker denial", lambda: any(
            call.method == "bead.blocked" and call.scope == plug.scope(EMPTY_ID) and call.error == "not_found"
            for call in plug.recorded_calls()
        ))
        console.wait_for("failed retirement marker", lambda: (
            "synthetic retirement failure: typed" in console.log.read_text()
        ))
        generation = self.assert_retired_publication(console, before, revoked_id)
        self.assertEqual(console.get("/api/issue", scope=typed_uri(EMPTY_ID), id=typed_uri(revoked_id))[0], 503)
        with plug.lock:
            del plug.scope_names[EMPTY_ID]
        console.retirement_fault.unlink()
        after, graph = console.publication(MARKED_REV + 1, after=before["version"])
        self.assertEqual(after["plug"]["contractGeneration"], generation)
        self.assertNotIn(revoked_id, json.dumps([after, graph]))

    def test_authenticated_legacy_restart_requires_record_reads_before_publication(self):
        plug = self.fake(token=TOKEN)
        warm = self.console(plug, "authenticated")
        before, _ = warm.publication(LEGACY_REV)
        snapshot_path = warm.state / "last-snapshot.json"
        warm.wait_for("authenticated snapshot on disk", snapshot_path.is_file)
        warm.close()
        self.assertIn(LEGACY_ONLY, snapshot_path.read_text())
        with plug.lock:
            plug.blockers_fault = (200, wire_error(-32000, "busy"))
        restarted = self.console(plug, "authenticated-restart", state=warm.state)
        restarted.wait_for("authorized handshake followed by a failed blocker read", lambda: (
            "plug read failed (busy:" in restarted.log.read_text()
        ))
        self.assert_retired_publication(restarted, before, LEGACY_ONLY)
        with plug.lock:
            plug.blockers_fault = None
        after, _ = restarted.publication(LEGACY_REV)
        self.assertFalse(after["plug"].get("restored"))
