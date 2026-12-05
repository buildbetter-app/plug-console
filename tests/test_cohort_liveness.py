"""R3-1 acceptance against a synthetic stock-wire Plug and the console HTTP API.

Run python3 -B -m tests.test_cohort_liveness for the JSON acceptance report.
"""

from bisect import bisect_left, bisect_right, insort
from collections import Counter
from contextlib import closing, contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from heapq import heappop, heappush
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
from itertools import pairwise
import json
import os
from pathlib import Path
import random
import subprocess
import tempfile
import threading
import traceback
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parent.parent
EPOCH = datetime(2026, 1, 1, tzinfo=timezone.utc)
INCARNATION = "synthetic-typed"
SCOPES = tuple(f"p{i:02d}" for i in range(19))
PROJECTS = {f"project/{scope}" for scope in SCOPES}
MEMBERS = {"p00": ("issue-primary", "issue-blocker"), "p06": ("issue-six",), "p12": ("issue-twelve",)}
RECORDS = {item for items in MEMBERS.values() for item in items}
SEEDS = (2, 3, 17, 42)
LATENCY_MS = {
    "ontology.get": 650, "bead.blocked": 200, "history.query": 300, "history.get": 300,
    "presence.list": 35, "view.run": 27, "bead.get": 30, "server.hello": 15, "node.capabilities": 15,
}


@dataclass(frozen=True)
class Case:
    name: str
    duration: int
    cadence: int = 15
    seed: int | None = None
    onset: int | None = None
    burst_at: int | None = None
    inventory_fault: str | None = None


def periodic_cases(mode):
    for cadence in (10, 15):
        for seed in (None, *SEEDS):
            latency = "fixed" if seed is None else f"jitter-{seed}"
            if mode == "cold":
                yield Case(f"cold-{cadence}s-{latency}", 90 if seed is None else 150, cadence, seed, onset=0)
            else:
                yield Case(f"warm-{cadence}s-{latency}", 295, cadence, seed, onset=55)


BURST_CASES = tuple(
    Case("burst-fixed" if seed is None else f"burst-jitter-{seed}", 211, seed=seed, onset=55, burst_at=91)
    for seed in (None, *SEEDS)
)
CONTROL_CASES = (
    Case("idle-deadline", 180, cadence=10, onset=130),
    Case("inventory-stable-head-error", 700, inventory_fault="steady"),
    Case("inventory-write-race", 700, inventory_fault="write"),
)
CASES = (*periodic_cases("cold"), *periodic_cases("warm"), *BURST_CASES, *CONTROL_CASES)


class HorizonReached(BaseException):
    pass


class VirtualClock:
    """Schedule real poll, history, and observer threads at deterministic yields."""

    def __init__(self):
        self.ms = 0
        self.pending = []
        self.order = 0
        self.stopping = False
        self.local = threading.local()
        self.yielded = threading.Semaphore(0)

    def monotonic(self):
        return self.ms / 1000

    def time(self):
        return EPOCH.timestamp() + self.monotonic()

    def now(self):
        return (EPOCH + timedelta(milliseconds=self.ms)).isoformat()

    def wake_at(self, when, worker):
        self.order += 1
        heappush(self.pending, (when, self.order, worker))

    def yield_worker(self):
        self.yielded.release()
        self.local.worker.acquire()
        if self.stopping:
            raise HorizonReached()

    def sleep(self, seconds):
        self.wake_at(self.ms + round(seconds * 1000), self.local.worker)
        self.yield_worker()

    def run(self, horizon, **targets):
        workers, failures = [], []

        def run_worker(worker, target):
            self.local.worker = worker
            worker.acquire()
            try:
                if not self.stopping:
                    target()
            except HorizonReached:
                pass
            except BaseException as error:
                failures.append(error)
            finally:
                self.yielded.release()

        try:
            for name, target in targets.items():
                worker = threading.Semaphore(0)
                thread = threading.Thread(name=name, target=run_worker, args=(worker, target), daemon=True)
                workers.append((thread, worker))
                self.wake_at(0, worker)
                thread.start()
            while self.pending:
                at, _, worker = heappop(self.pending)
                if at > horizon:
                    self.ms = horizon
                    break
                self.ms = at
                worker.release()
                if not self.yielded.acquire(timeout=8):
                    raise RuntimeError(f"worker blocked virtual time at {self.ms} ms")
                if failures:
                    raise failures[0]
        finally:
            self.stopping = True
            for thread, worker in workers:
                worker.release()
            for thread, _ in workers:
                thread.join(timeout=4)
                if thread.is_alive():
                    raise RuntimeError(f"worker did not stop: {thread.name}")


class ClockedLock:
    """Keep the real RPC mutex and let a waiting worker yield virtual time."""

    def __init__(self, lock, clock):
        self.lock = lock
        self.clock = clock
        self.waiter = None
        self.contentions = 0

    def acquire(self, timeout=-1):
        assert timeout in (-1, 0), timeout
        if not self.lock.acquire(blocking=False):
            self.contentions += 1
            if timeout == 0:
                return False
            assert self.waiter is None
            self.waiter = self.clock.local.worker
            self.clock.yield_worker()
        return True

    def release(self):
        if self.waiter is None or self.clock.stopping:
            self.lock.release()
        else:
            # Transfer the held mutex before another call can take it.
            self.clock.wake_at(self.clock.ms, self.waiter)
            self.waiter = None

    def __enter__(self):
        return self.acquire()

    def __exit__(self, *_):
        self.release()


def pin(revision):
    return {"incarnation": INCARNATION, "revision": revision}


def wire_error(number, code, message):
    return {"error": {"code": number, "message": message, "data": {"code": code, "retryable": False}}}


def internal_error():
    return wire_error(-32603, "internal_error", "internal error")


@dataclass
class Call:
    start: int
    end: int
    method: str
    scope: str | None
    cursor: bool
    head_before: int
    head_after: int | None = None
    pin: int | None = None
    error: str | None = None
    inventory: bool = False


class StockPlug:
    def __init__(self, case, clock):
        self.case, self.clock = case, clock
        start = case.onset * 1000 if case.onset is not None else None
        cadence = case.cadence * 1000
        if case.burst_at is not None:
            burst = case.burst_at * 1000
            self.writes = [*range(start, burst, cadence), *range(burst, burst + 60_000, 2_000)]
        else:
            self.writes = list(range(start, case.duration * 1000 + 1, cadence)) if start is not None else []
        self.random = random.Random(case.seed)
        self.inflight = {}
        self.max_inflight = 0
        self.calls = []
        self.faults = []
        self.inventory_fault = None

    def head(self, at):
        return 100 + bisect_right(self.writes, at)

    def start(self, req):
        params = req["params"]
        method = req["method"]
        scope = params.get("_meta", {}).get("scope", {}).get("id")
        start = self.clock.ms
        latency = 20 if method == "ontology.get" and not scope else LATENCY_MS[method]
        if self.case.seed is not None and not (method == "ontology.get" and not scope):
            latency = round(latency * self.random.uniform(0.5, 3))
        call = Call(start, start + latency, method, scope, bool(params.get("cursor")), self.head(start),
                    pin=params.get("asOf", {}).get("revision"), inventory=method == "view.run" and not scope)
        if (self.case.inventory_fault and self.inventory_fault is None and start >= 600_000
                and method == "ontology.get" and scope):
            self.inventory_fault = call
            if self.case.inventory_fault == "write":
                insort(self.writes, start + latency // 2)
        self.calls.append(call)
        self.inflight[req["id"]] = call
        self.max_inflight = max(self.max_inflight, len(self.inflight))
        return call

    def record(self, item, revision):
        changed = revision if item == "issue-primary" else 96
        return {
            "id": item, "type": "issue", "name": f"Task {item}", "revision": changed, "status": "open",
            "fields": {"title": f"{item} version {changed}", "status": "open"},
            "links": [], "createdAt": "2025-12-28T00:00:00Z", "updatedAt": self.clock.now(),
        }

    def dispatch(self, params, call):
        method, scope, revision = call.method, call.scope, call.head_before
        latest = call.head_after = self.head(call.end)
        as_of = pin(revision)
        selector = params.get("_meta", {}).get("scope")
        assert "project" not in params and "project" not in params.get("_meta", {})
        if scope:
            assert scope in SCOPES and params["_meta"] == {"scope": {"type": "project", "id": scope}}
        if method == "server.hello":
            assert params == {}
            return {"result": {"authMode": "anonymous", "incarnation": INCARNATION,
                               "ontologyRevision": 1, "methodsHash": "synthetic-marked"}}
        if method == "node.capabilities":
            assert params == {}
            return {"result": {"typedScopeSelectors": True}}
        if method == "view.run":
            types = params["definition"]["filter"].get("types")
            if not scope:
                assert types == ["project"], params
                return {"result": {"asOf": as_of, "items": [
                    {"id": key, "type": "project", "revision": 92} for key in SCOPES
                ]}}
            assert types is None
            return {"result": {"asOf": params.get("asOf", as_of), "items": []}}
        if method == "ontology.get":
            if not scope:
                return wire_error(-32060, "scope_selector_required", "no default scope")
            # The stock RPC boundary sanitizes a failed ontology integrity scan.
            if revision != latest or call is self.inventory_fault:
                return internal_error()
            return {"result": {"revision": 77, "drifted": False, "problems": [], "document": {
                "scope_types": {"project": {"node_type": "project"}},
                "scope_relations": {"in_project": {"edge_kind": "belongs_to", "source_types": ["issue"],
                                                 "target_types": ["project"], "predicate": {"primary": True}}},
                "edge_kinds": {"belongs_to": {}},
                "statuses": {"open": {"category": "open", "label": f"{scope} display"}},
                "types": {"issue": {"workflow": "standard"}, "project": {}},
                "workflows": {"standard": {"statuses": ["open"]}},
            }}}
        assert scope
        if method == "bead.get":
            assert params["id"]["id"] == scope and params.get("asOf", as_of)["incarnation"] == INCARNATION
            return {"result": {"bead": {"id": scope, "type": "project", "name": f"Fixture {scope}", "revision": 92}}}
        if method == "presence.list":
            return {"result": {"scope": selector, "presence": [
                {"sessionId": f"session-{scope}", "displayName": "Synthetic reader", "workingOn": []},
            ]}}
        if method == "bead.blocked":
            assert "asOf" not in params and params["limit"] == 1000
            next_cursor = f"blocked:{scope}:{revision}"
            # Stock collection rechecks the head even before page one's cursor exists.
            if revision != latest or (call.cursor and params["cursor"] != next_cursor):
                return wire_error(-32018, "cursor_invalid", "blocked graph changed during collection; restart paging")
            if scope == "p00" and not call.cursor:
                return {"result": {"asOf": as_of, "nextCursor": next_cursor, "items": [
                    {"bead": {"id": "issue-primary"}, "blockedBy": [{"id": "issue-blocker"}],
                     "blockedByCount": 1, "hiddenBlockers": 0},
                ]}}
            return {"result": {"asOf": as_of, "items": []}}
        assert method in ("history.query", "history.get"), method
        assert params["asOf"] == pin(call.pin) and call.pin <= revision
        members = MEMBERS.get(scope, ())
        if method == "history.get":
            item = params["ref"]["id"]
            assert item in members, params
            body = self.record(item, call.pin)
            body["comments"] = [{"author": "fixture", "body": f"Synthetic comment on {item}",
                                 "time": "2025-12-31T00:00:00Z"}]
            return {"result": {"ref": {"id": item, "branch": 0}, "revision": body["revision"],
                               "body": body, "base": False, "createdAt": "2025-12-31T00:00:00Z"}}
        next_cursor = f"history:{scope}:{call.pin}"
        assert (not call.cursor or params["cursor"] == next_cursor) and params["limit"] == 1000
        page = members[1:] if call.cursor else members[:1]
        return {"result": {"asOf": pin(call.pin), "items": [self.record(item, call.pin) for item in page],
                           **({"nextCursor": next_cursor} if len(members) > 1 and not call.cursor else {})}}

    def handler(self):
        plug = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                try:
                    assert self.path == "/rpc/v1" and self.headers["Plug-RPC"] == "1"
                    assert not self.headers.get("Authorization")
                    req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    call = plug.inflight[req["id"]]
                    reply = plug.dispatch(req["params"], call)
                    call.error = reply.get("error", {}).get("data", {}).get("code")
                    body = json.dumps({"jsonrpc": "2.0", "id": req["id"], **reply}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                except Exception as error:
                    plug.faults.append(error)
                    raise

            def log_message(self, *_):
                pass

        return Handler


@contextmanager
def loopback(server_class, handler):
    with server_class(("127.0.0.1", 0), handler) as server:
        assert server.server_address[1] not in (7788, 7790, 7791, 7792)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        thread.start()
        try:
            yield server.server_address
        finally:
            server.shutdown()
            thread.join(timeout=4)
            assert not thread.is_alive()


def get(connection, path):
    connection.request("GET", path)
    response = connection.getresponse()
    assert response.status == 200, (path, response.status)
    return json.load(response)


def presence_times(rows):
    return {
        row["name"]: round((datetime.fromisoformat(row["presenceAt"]) - EPOCH).total_seconds() * 1000)
        for row in rows if row.get("presenceOk") and row.get("presenceAt") and row.get("presence")
    }


def simulate(case, *, probe_health=False):
    clock = VirtualClock()
    plug = StockPlug(case, clock)
    with tempfile.TemporaryDirectory(prefix="cohort-liveness-") as tmp, \
            loopback(ThreadingHTTPServer, plug.handler()) as (host, port):
        tmp = Path(tmp)
        inventory = tmp / "scopes.json"
        inventory.write_text(json.dumps([{"type": "project", "id": scope} for scope in SCOPES]))
        url = f"http://{host}:{port}/rpc/v1"
        env = {k: v for k, v in os.environ.items() if not k.startswith("PLUG_CONSOLE_")}
        env.update(PLUG_CONSOLE_STATE=str(tmp / "state"), PLUG_CONSOLE_DISCOVER_PASEO="0",
                   PLUG_CONSOLE_PLUG_CONFIG=str(tmp / "absent-config"), PLUG_CONSOLE_SCOPES=str(inventory),
                   PLUG_CONSOLE_SCOPE_MIGRATION_PIN=json.dumps(pin(90)), PLUG_CONSOLE_PLUG_URL=url,
                   PLUG_CONSOLE_PORT="0", PLUG_CONSOLE_SCOPE_MODE="auto")
        with patch.dict(os.environ, env, clear=True):
            spec = importlib.util.spec_from_file_location("cohort_console_fixture", ROOT / "server.py")
            console = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(console)
            console.time = clock
            console.now_iso = clock.now
            console.log = lambda *_: None
            mutex = console._rpc_lock = ClockedLock(console._rpc_lock, clock)
            upstream_open = console._opener.open

            def open_with_latency(request, *args, **kwargs):
                assert request.full_url == url
                req = json.loads(request.data)
                call = plug.start(req)
                try:
                    # The request has captured its arrival head. Poll/history can
                    # contend while that RPC is in flight and the write clock moves.
                    clock.sleep((call.end - call.start) / 1000)
                    return upstream_open(request, *args, **kwargs)
                finally:
                    del plug.inflight[req["id"]]

            console._opener.open = open_with_latency
            console.store.hold_restored = True
            console.store.rebuild()
            publications, withdrawals, views, samples = [], [], [], []
            comments = set()
            health_swaps = []
            original_project = console.project_domain_graph
            original_swap = console.store._swap_publication
            original_withdraw = console.store._withdraw_publication

            def withdraw():
                if publications:
                    withdrawals.append(clock.ms)
                original_withdraw()

            def observe_publication():
                with closing(HTTPConnection(*address, timeout=3)) as connection:
                    documents = {key: get(connection, f"/api/{key}")
                                 for key in ("health", "status", "snapshot", "graph")}
                return {**documents, "waitAt": console.store.cohort_wait_at, "observedAt": clock.monotonic()}

            def project(snapshot):
                old = (console.store.published_plug or {}).get("revision")
                new = snapshot["plug"].get("revision")
                if type(old) is int and type(new) is int and new > old:
                    # The poller is building while independent HTTP handler
                    # threads read the previous publication.
                    health_swaps.append({"old": old, "new": new, "pre": observe_publication()})
                return original_project(snapshot)

            def swap(snapshot, graph):
                raw = original_swap(snapshot, graph)
                if (health_swaps and "post" not in health_swaps[-1]
                        and snapshot["plug"].get("revision") == health_swaps[-1]["new"]):
                    health_swaps[-1]["post"] = observe_publication()
                binding, rows = snapshot["plug"], snapshot.get("projects", [])
                revision = binding.get("revision")
                complete = (binding.get("scopeMode") == "typed" and type(revision) is int
                            and {row["name"] for row in rows} == PROJECTS
                            and {row["id"] for row in snapshot["items"]} == RECORDS
                            and graph["pl:revision"] == revision)
                if not complete:
                    if publications:
                        withdrawals.append(clock.ms)
                    return raw
                if not publications or revision != publications[-1][1]:
                    assert not publications or revision > publications[-1][1]
                    publications.append((clock.ms, revision))
                views.append((clock.ms, revision, binding["contractGeneration"], presence_times(rows)))
                comments.update((row["id"], row["revision"]) for row in snapshot["items"]
                                if (row.get("lastComment") or {}).get("text", "").startswith("Synthetic comment on "))
                return raw

            if probe_health:
                console.project_domain_graph = project
            console.store._swap_publication = swap
            console.store._withdraw_publication = withdraw

            def observe():
                connection = HTTPConnection(*address, timeout=3)
                last_version = None
                snapshot = {}
                try:
                    while True:
                        health = get(connection, "/api/health")
                        status = get(connection, "/api/status")
                        binding = status["plug"]
                        if status["version"] != last_version or binding.get("revision") is None:
                            snapshot = get(connection, "/api/snapshot")
                            last_version = status["version"]
                        samples.append((clock.ms, health["ok"], binding, snapshot.get("plug", {}).get("status"),
                                        len(snapshot.get("items", [])), presence_times(snapshot.get("projects", []))))
                        clock.sleep(0.5)
                finally:
                    connection.close()

            class ObserverHandler(console.Handler):
                # Keep HTTP observations on one connection across virtual polls.
                protocol_version = "HTTP/1.1"
                disable_nagle_algorithm = True

            with loopback(console.Server, ObserverHandler) as address:
                clock.run(case.duration * 1000, poll=console.poll_loop, history=console.history_loop, observe=observe)
    if plug.faults:
        raise plug.faults[0]
    result = summarize(plug, mutex.contentions, publications, withdrawals, views, samples, comments)
    result["pollSettings"] = {
        "pollSeconds": console.TYPED_POLL_SECONDS, "presenceSeconds": console.PRESENCE_SECONDS,
        "emptyPresenceSeconds": console.TYPED_EMPTY_PRESENCE_SECONDS,
        "inventorySeconds": console.DISCOVERY_SECONDS, "sampleMs": 500,
    }
    if probe_health:
        result["healthSwaps"] = health_swaps
    return result


def summarize(plug, contentions, pubs, withdrawals, views, samples, comments):
    case = plug.case
    horizon = case.duration * 1000
    calls = [call for call in plug.calls if call.start < horizon]
    starts = [call.start for call in calls]
    failures = []

    def require(condition, label):
        if not condition:
            failures.append(label)

    first = pubs[0][0] if pubs else None
    warm_samples = [s for s in samples if first is not None and s[0] >= first]
    unhealthy = [(at, binding.get("error")) for at, ok, binding, _, _, _ in warm_samples if not ok]
    row = {
        "case": case.name, "durationMs": horizon, "writeOnsetMs": case.onset * 1000 if case.onset is not None else None,
        "seed": case.seed, "firstCompleteMs": first, "publications": len(pubs),
        "firstRevision": pubs[0][1] if pubs else None, "lastRevision": pubs[-1][1] if pubs else None,
        "scopeCount": len(PROJECTS) if pubs else 0, "withdrawals": len(withdrawals),
        "firstWithdrawalMs": withdrawals[0] if withdrawals else None,
        "generations": sorted({generation for _, _, generation, _ in views}),
        "unhealthyLoadedSamples": len(unhealthy), "firstUnhealthy": unhealthy[0] if unhealthy else None,
        "publicCommentVersions": len(comments),
        "rpcCount": len(calls), "avgRpcPerMin": round(len(calls) * 60_000 / horizon, 2),
        "peakRollingRpcPerMin": max((bisect_left(starts, start + 60_000) - i
                                     for i, start in enumerate(starts)), default=0),
        "maxInFlight": plug.max_inflight, "rpcLockContentions": contentions,
        "rpcByMethod": dict(sorted(Counter(c.method for c in calls).items())),
        "ontologyRaces": sum(c.method == "ontology.get" and c.error == "internal_error"
                             and c.head_before != c.head_after for c in calls),
        "firstPageBlockerRaces": sum(c.method == "bead.blocked" and not c.cursor and c.error == "cursor_invalid"
                                    for c in calls),
        "continuationBlockerRaces": sum(c.method == "bead.blocked" and c.cursor and c.error == "cursor_invalid"
                                       for c in calls),
        "failures": failures,
    }
    require(plug.max_inflight == 1, "one observed in-flight RPC at a time")
    require(not withdrawals and all(n == len(RECORDS) for _, _, _, _, n, _ in warm_samples),
            "loaded public snapshot and graph never withdraw")
    require(len(row["generations"]) <= 1, "confirmed generation stays bound")

    # Forwarding page-one cursor errors to the retry path must still require
    # the complete blocker pin before any history page can be queried.
    blocked = {}
    wrong_pin = None
    for c in calls:
        if c.head_after is None or c.error is not None:
            continue
        if c.method == "bead.blocked":
            blocked.setdefault(c.head_before, set()).add((c.scope, c.cursor))
        if c.method == "history.query":
            pages = blocked.get(c.pin, set())
            if pages != ({(scope, False) for scope in SCOPES} | {("p00", True)}):
                wrong_pin = c.pin
                break
    require(wrong_pin is None, "each pinned history cohort has all blocker pages before history")

    if case.onset == 0:
        limit = 90_000 if case.seed is None else 150_000
        require(not unhealthy, "HTTP health remains ok after the cold board first publishes")
        row["coldLimitMs"] = limit
        require(first is not None and first <= limit, "complete cold publication within bound")
        if case.cadence == 10 and case.seed is None:
            first_inventory = next((c.start for c in calls if c.inventory), horizon)
            qualified = Counter(c.scope for c in calls if c.method == "ontology.get" and c.scope
                                and c.start < first_inventory and c.head_after is not None and c.error is None)
            reused = [scope for scope in SCOPES[1:] if qualified[scope] == 1]
            row["coldScopesQualifiedOnceBeforeInventory"] = len(reused)
            require(row["ontologyRaces"] > 0 and len(reused) == len(SCOPES) - 1,
                    "cold ontology wire race preserves the qualified non-primary prefix")
    elif case.burst_at is not None:
        start = case.burst_at * 1000
        end = start + 60_000
        target = plug.head(end)
        burst = [s for s in warm_samples if start <= s[0] < end]
        burst_views = [v for v in views if start <= v[0] < end]
        pre = next((v for v in reversed(views) if v[0] < start), None)
        first_head = next((at for at, rev in pubs if rev == target), None)
        fresh = next((at for at, _, binding, _, _, presence in warm_samples
                      if end <= at and binding.get("revision") == target and presence.keys() == PROJECTS
                      and min(presence.values()) >= end and at - min(presence.values()) <= 30_000), None)
        stale = sum(state == "stale" and binding["status"] == "stale" and binding["revision"] < plug.head(at)
                    for at, _, binding, state, _, _ in burst)
        missing = sum(presence.keys() != PROJECTS for _, _, _, _, _, presence in burst)
        missing += sum(presence.keys() != PROJECTS for _, _, _, presence in burst_views)
        published_at = {revision: at for at, revision in pubs}
        refreshed = {scope for _, revision, _, presence in burst_views for scope, at in presence.items()
                     if at >= start and at > published_at[revision]}
        row.update(burstStartMs=start, writesStopMs=end, burstWrites=target - plug.head(start - 1),
                   postBurstTarget=target, firstPostBurstHeadMs=first_head,
                   catchupAfterStopMs=first_head - end if first_head is not None else None,
                   freshPresenceAfterStopMs=fresh - end if fresh is not None else None,
                   visiblyStaleBurstSamples=stale, presenceWithdrawalsDuringBurst=missing,
                   scopesRefreshedDuringBurstOnPublishedPin=len(refreshed))
        require(pre is not None and pre[3].keys() == PROJECTS and burst, "complete visible board before burst")
        require(row["burstWrites"] == 30 and max(plug.writes) < end, "60-second burst followed by zero writes")
        require(stale > 0, "lag is visibly stale during burst")
        require(not missing, "known presence remains visible throughout the burst")
        require(refreshed == PROJECTS, "presence refreshes independently on the prior pin during blocker retries")
        require(first_head is not None and end <= first_head <= end + 60_000,
                "first publication of post-burst head within 60 seconds")
        require(fresh is not None and fresh <= end + 60_000, "all presence fresh with post-burst head within 60 seconds")
    elif case.inventory_fault:
        fault = plug.inventory_fault
        retry_gets = [c for c in calls if fault and c.start >= fault.end and c.method == "bead.get"
                      and c.error is None and c.head_after is not None]
        pins = {c.pin for c in retry_gets}
        confirmed = max((len({c.scope for c in retry_gets if c.pin == revision}) for revision in pins), default=0)
        stale = [s for s in warm_samples if fault and s[0] >= fault.end and s[3] == "stale"]
        generic = [s for s in stale if (s[2].get("error") or "").startswith("internal_error:")]
        row.update(inventoryFaultMs=fault.end if fault else None,
                   inventoryFaultHeadBefore=fault.head_before if fault else None,
                   inventoryFaultHeadAfter=fault.head_after if fault else None,
                   staleSamplesAfterFault=len(stale), genericErrorSamples=len(generic), retryConfirmedScopes=confirmed)
        require(first is not None and first < 600_000, "warm complete board before scheduled inventory")
        require(fault is not None and fault.error == "internal_error", "inventory receives sanitised stock error")
        require(confirmed == len(SCOPES), "inventory retry confirms all targets at one pin")
        if case.inventory_fault == "steady":
            require(all(not s[1] and not s[2].get("refreshing") for s in generic),
                    "real inventory errors make HTTP health unhealthy")
        require(bool(warm_samples) and warm_samples[-1][1] and warm_samples[-1][3] == "live",
                "inventory retry restores live status")
        if case.inventory_fault == "steady":
            require(fault is not None and fault.head_before == fault.head_after and bool(generic),
                    "stable-head internal error is visible as a real stale refresh error")
        else:
            require(fault is not None and fault.head_before != fault.head_after and row["lastRevision"] == plug.head(horizon),
                    "inventory write race recovers to the advanced head")
    else:
        onset = case.onset * 1000
        advances = [at for at, _ in pubs if at >= onset]
        gaps = [b - a for a, b in pairwise([onset, *advances, horizon])]
        limit = (45_000 if case.seed is None else 90_000) if case.cadence == 15 else None
        row.update(warmAdvances=len(advances), firstAdvanceAfterWritesMs=advances[0] - onset if advances else None,
                   maxBetweenPublicationsMs=max((b - a for a, b in pairwise(advances)), default=None),
                   maxWarmGapMs=max(gaps), warmGapLimitMs=limit)
        require(first is not None and first < onset, "complete board before warm writes")
        require(len(advances) >= 2, "warm board advances under periodic writes")
        require(not unhealthy, "HTTP health remains ok while cohorts advance")
        require(limit is None or max(gaps) < limit, "warm publication gap is below bound")
        if case.name == "idle-deadline":
            lag = [s for s in warm_samples if onset <= s[0] and advances and s[0] < advances[0]
                   and s[2].get("refreshing")]
            row["firstLagHealthSamples"] = len(lag)
            require(first is not None and onset - first > 60_000 and lag and all(s[1] for s in lag),
                    "first catch-up after more than 60 seconds idle gets a fresh health deadline")
        else:
            require(contentions > 0 and len(comments) >= 3, "real history worker contends and enriches public snapshots")
    row["status"] = "RED" if failures else "PASS"
    return row


class CohortLivenessTests(unittest.TestCase):
    def check_cases(self, cases):
        for case in cases:
            with self.subTest(case=case.name):
                result = simulate(case)
                self.assertEqual(result["failures"], [], json.dumps(result, sort_keys=True))

    def test_cold_periodic_writes(self):
        self.check_cases(periodic_cases("cold"))

    def test_warm_periodic_writes(self):
        self.check_cases(periodic_cases("warm"))

    def test_burst_then_quiet(self):
        self.check_cases(BURST_CASES)

    def test_idle_health_and_inventory(self):
        self.check_cases(CONTROL_CASES)


class PublicationHealthTests(unittest.TestCase):
    def test_stock_wire_health_across_successful_swaps(self):
        result = simulate(Case("health-swap", 174, onset=55), probe_health=True)
        self.assertEqual(result["maxInFlight"], 1)
        self.assertEqual(result["withdrawals"], 0)
        swaps = result["healthSwaps"]
        self.assertGreaterEqual(len(swaps), 2)
        self.assertEqual({swap["post"]["status"]["plug"]["status"] for swap in swaps}, {"live", "stale"})
        for swap in swaps:
            self.assertLess(swap["pre"]["status"]["version"], swap["post"]["status"]["version"])
            for phase, revision in (("pre", swap["old"]), ("post", swap["new"])):
                with self.subTest(old=swap["old"], new=swap["new"], phase=phase):
                    documents = swap[phase]
                    health, status = documents["health"], documents["status"]
                    snapshot, graph = documents["snapshot"], documents["graph"]
                    plug = status["plug"]
                    self.assertEqual(health["version"], status["version"])
                    self.assertEqual(status["version"], snapshot["version"])
                    self.assertEqual(snapshot["version"], graph["pl:version"])
                    self.assertEqual(plug["revision"], revision)
                    self.assertEqual(snapshot["plug"]["revision"], revision)
                    self.assertEqual(graph["pl:revision"], revision)
                    self.assertEqual(health["lastOkAt"], plug["lastOkAt"])
                    self.assertEqual(plug["lastOkAt"], snapshot["plug"]["lastOkAt"])
                    if phase == "pre" or plug["status"] == "stale":
                        self.assertEqual(plug["status"], "stale")
                        self.assertTrue(plug.get("refreshing"))
                    self.assertTrue(health["ok"], health["error"])
                    self.assertIsNone(health["error"])
                    if phase == "pre":
                        self.assertLess(documents["waitAt"], documents["observedAt"])
                    elif plug["status"] == "stale":
                        self.assertEqual(documents["waitAt"], documents["observedAt"])
                    else:
                        self.assertIsNone(documents["waitAt"])

    def test_stock_wire_health_expires_without_publication_progress(self):
        case = Case("health-no-progress", 150, cadence=2, onset=55)
        result = simulate(case)
        self.assertEqual(result["lastRevision"], result["firstRevision"])
        self.assertGreater(result["firstPageBlockerRaces"] + result["continuationBlockerRaces"], 0)
        self.assertEqual(result["withdrawals"], 0)
        first_unhealthy, error = result["firstUnhealthy"]
        self.assertGreater(first_unhealthy, case.onset * 1000 + 60_000)
        self.assertLess(first_unhealthy, case.onset * 1000 + 75_000)
        self.assertTrue(error.startswith("refreshing: "), error)


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).splitlines()


def main():
    head, tree, parent = git("rev-parse", "HEAD", "HEAD^{tree}", "HEAD^")
    worktree_status = git("status", "--porcelain")
    file_sha256 = {name: sha256((ROOT / name).read_bytes()).hexdigest() for name in
                   ("server.py", "typed_inventory.py", "tests/test_cohort_liveness.py", "tests/test_typed_cohort.py")}
    results = []
    for case in CASES:
        try:
            results.append(simulate(case))
        except Exception as error:
            traceback.print_exc()
            results.append({"case": case.name, "status": "NOT_RUN", "harnessError": repr(error)})
    statuses = {row["status"] for row in results}
    outcome = next(state for state in ("NOT_RUN", "RED", "PASS") if state in statuses)
    print(json.dumps({
        "schema": "r3-1-stock-wire-liveness/v1", "status": outcome,
        "head": head, "tree": tree, "parent": parent, "worktreeStatusAtStart": worktree_status,
        "fileSha256AtStart": file_sha256,
        "pollSettings": next((row["pollSettings"] for row in results if "pollSettings" in row), None),
        "latencyMs": LATENCY_MS, "jitterMultiplier": [0.5, 3],
        "peakCalculation": "Most request starts in any half-open rolling 60000 ms window",
        "results": results,
    }, separators=(",", ":")))
    return {"PASS": 0, "RED": 1, "NOT_RUN": 2}[outcome]


if __name__ == "__main__":
    raise SystemExit(main())
