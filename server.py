#!/usr/bin/env python3
"""Plug console: a same-origin web console for the Plug ledger.

The process serves the static UI and a small JSON API. Ledger reads use an
allowlisted RPC client. An optional, fixed POST endpoint appends issue comments.

Run:  python3 -I server.py      (configuration via PLUG_CONSOLE_* variables)
"""
from __future__ import annotations

import gzip
import hashlib
import ipaddress
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.error
import urllib.request
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from http.client import HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

# `python -I server.py` intentionally removes the script directory from
# `sys.path`. Keep local, read-only adapter modules importable under the same
# isolated invocation used by the systemd unit.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from graph import CohortAdmission, PUBLIC_EVENT_KEYS, _legacy_project_id, _node_type, canonical_id, change_key, legacy_domain_graph, public_ontology
from ui_graph import ui_graph
import ontology_catalog
import typed_inventory

ROOT = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(ROOT, "static")


def _asset_build(root):
    """Digest the browser assets this process serves, so open tabs can tell
    that the console they loaded from has been replaced."""
    digest = hashlib.sha256()
    for base, dirs, files in sorted(os.walk(root)):
        dirs.sort()
        for name in sorted(files):
            path = os.path.join(base, name)
            digest.update(os.path.relpath(path, root).encode())
            try:
                with open(path, "rb") as fh:
                    digest.update(hashlib.sha256(fh.read()).digest())
            except OSError:
                digest.update(b"?")
    return digest.hexdigest()[:16]


ASSET_BUILD = _asset_build(STATIC)
STATE = os.environ.get("PLUG_CONSOLE_STATE", os.path.join(ROOT, "state"))
PLUG_URL = os.environ.get("PLUG_CONSOLE_PLUG_URL", "http://127.0.0.1:7788/rpc/v1")
PLUG_CONFIG = os.environ.get("PLUG_CONSOLE_PLUG_CONFIG", os.path.expanduser("~/plug/ledger/.plug/config.yaml"))
BIND = [a.strip() for a in os.environ.get("PLUG_CONSOLE_BIND", "127.0.0.1").split(",") if a.strip()]
PORT = int(os.environ.get("PLUG_CONSOLE_PORT", "7790"))
COMMENTS_ENABLED = os.environ.get("PLUG_CONSOLE_COMMENTS") == "1"
ME = os.environ.get("PLUG_CONSOLE_ME", "").strip().lower()
POLL_SECONDS = float(os.environ.get("PLUG_CONSOLE_POLL", "10"))
TYPED_POLL_SECONDS = float(os.environ.get("PLUG_CONSOLE_POLL", "12"))
FULL_REFRESH_SECONDS = float(os.environ.get("PLUG_CONSOLE_FULL_REFRESH", "1800"))
PRESENCE_SECONDS = float(os.environ.get("PLUG_CONSOLE_PRESENCE", "30"))
TYPED_EMPTY_PRESENCE_SECONDS = float(os.environ.get("PLUG_CONSOLE_PRESENCE", "45"))
DISCOVERY_SECONDS = float(os.environ.get("PLUG_CONSOLE_DISCOVERY", "600"))
DISCOVERY_BUDGET = int(os.environ.get("PLUG_CONSOLE_DISCOVERY_BUDGET", "40"))
NEGATIVE_TTL = float(os.environ.get("PLUG_CONSOLE_NEGATIVE_TTL", "3600"))
DISCOVER_PASEO = os.environ.get("PLUG_CONSOLE_DISCOVER_PASEO", "1") == "1"
EXTRA_HOSTS = [h.strip().lower() for h in os.environ.get("PLUG_CONSOLE_HOSTS", "").split(",") if h.strip()]
# Tailscale logins allowed to use the non-loopback listener. Loopback is always allowed.
ALLOW_LOGINS = {x.strip().lower() for x in os.environ.get("PLUG_CONSOLE_ALLOW_LOGINS", "").split(",") if x.strip()}
MAX_STREAMS = int(os.environ.get("PLUG_CONSOLE_MAX_STREAMS", "48"))
FEED_DAYS = 14
RPC_TIMEOUT = 25
BOOT_ID = os.urandom(6).hex()
HIST_FORMAT = 2  # bump for incompatible changes to cached history entries
BACKGROUND_HISTORY_TIMEOUT = 2
HISTORY_RETRY_DELAYS = (5, 10, 20)
HISTORY_SLOW_RETRY_SECONDS = 60
HISTORY_SLOW_RETRY_SPACING = 15
LINK_TRANSITION_BATCH_LIMIT = 64
LINK_TRANSITION_LIMIT = 5000
SCOPE_MODE = os.environ.get("PLUG_CONSOLE_SCOPE_MODE", "auto")
_contract_lock = threading.RLock()
_read_context = threading.local()
_UNOBSERVED_CREDENTIAL = object()
_INVALID_CREDENTIAL = object()
_SCOPE_DENIAL_CODES = {"not_found", "forbidden"}

try:
    _EXPORT_FIELD_POLICY = json.loads(os.environ.get("PLUG_CONSOLE_EXPORT_FIELDS", "{}"))
except (TypeError, ValueError):
    _EXPORT_FIELD_POLICY = {}
if not isinstance(_EXPORT_FIELD_POLICY, dict):
    _EXPORT_FIELD_POLICY = {}
_PUBLIC_SCALARS = (str, int, float, bool)

# Methods available to the generic read client.
READ_METHODS = frozenset({
    "server.hello", "view.run", "history.query", "history.get",
    "bead.blocked", "bead.get", "ontology.get", "presence.list", "node.capabilities",
})
BLOCKING_KINDS = {"blocks", "conditional-blocks"}


def log(*args):
    print(datetime.now(timezone.utc).strftime("%H:%M:%SZ"), *args, file=sys.stderr, flush=True)


def now_iso():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def parse_time(value):
    """Parse RFC3339 (with up to nanosecond fractions) to an aware datetime."""
    if not value or not isinstance(value, str):
        return None
    m = re.match(r"^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$", value.strip())
    if not m:
        return None
    frac = m.group(3)[:7].ljust(7, "0") if m.group(3) else ""
    tz = m.group(4) or "Z"
    tz = "+00:00" if tz == "Z" else (tz if ":" in tz else tz[:3] + ":" + tz[3:])
    try:
        return datetime.fromisoformat(f"{m.group(1)}T{m.group(2)}{frac}{tz}")
    except ValueError:
        return None


def presence_sample_ttl():
    return max(1.0, 2 * PRESENCE_SECONDS)


def presence_sample_recent(sampled_at, as_of):
    sampled = parse_time(sampled_at)
    return sampled is not None and 0 <= (as_of - sampled).total_seconds() <= presence_sample_ttl()


def iso(dt):
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z") if dt else None


def latest(*values):
    best, best_dt = None, None
    for v in values:
        dt = parse_time(v)
        if dt and (best_dt is None or dt > best_dt):
            best, best_dt = v, dt
    return best


# --------------------------------------------------------------------------
# Plug RPC client (serialised, allowlisted, read-only, shared cooldown)
# --------------------------------------------------------------------------

class PlugError(Exception):
    def __init__(self, code, message, retryable=False, *, details=None, rpc_code=None,
                 hint=None, http_status=None):
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message
        self.retryable = retryable
        self.details = details or {}
        self.rpc_code = rpc_code
        self.hint = hint
        self.http_status = http_status


class PlugNoResponse(PlugError):
    """The upstream connection failed before receiving HTTP response headers."""


class _NoRPCRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRPCRedirects())
_rpc_lock = threading.Lock()
_rpc_seq = 0
_scope_rejection_pending = False
_SCOPE_HANDSHAKE_METHODS = {"server.hello", "node.capabilities"}
rpc_stats = {"calls": 0, "errors": 0, "busy": 0, "expectedRefusals": 0, "lastMs": 0}
cooldown = {"until": 0.0, "step": 0}


def in_cooldown():
    return time.time() < cooldown["until"]


def _note_failure(retryable):
    if retryable:
        cooldown["step"] = min(5, cooldown["step"] + 1)
        cooldown["until"] = time.time() + min(60, 2.5 * (2 ** cooldown["step"]))


def _note_success():
    cooldown["step"] = 0
    cooldown["until"] = 0.0


def _plug_token():
    path = os.environ.get("PLUG_CONSOLE_PLUG_TOKEN_FILE")
    if not path:
        return None
    try:
        with open(path, "rb") as handle:
            token = handle.read(4099)
    except (OSError, ValueError):
        raise PlugError("plug_auth_config", "unable to read the Plug bearer token file") from None
    value = token.strip()
    if len(token) > 4098 or b"," in value or not re.fullmatch(rb"[!-~]{1,4096}", value):
        raise PlugError("plug_auth_config", "invalid Plug bearer token file")
    try:
        upstream = urlparse(PLUG_URL)
        host = upstream.hostname
        secure = bool(host) and upstream.username is None and upstream.scheme == "https"
        if host and upstream.username is None and upstream.scheme == "http":
            address = ipaddress.ip_address(host)
            literal = f"[{host}]" if address.version == 6 else host
            port = upstream.port
            authority = f"{literal}:{port}" if port is not None else literal
            secure = (address.is_loopback and "%" not in host
                      and upstream.netloc.lower() == authority)
    except ValueError:
        secure = False
    if not secure:
        raise PlugError("plug_auth_config", "the Plug bearer requires HTTPS or a literal loopback HTTP address")
    return value.decode("ascii")


def _read_credential():
    try:
        token = _plug_token()
    except PlugError as error:
        return None, _INVALID_CREDENTIAL, error
    identity = hashlib.sha256(token.encode("ascii")).digest() if token else None
    return token, identity, None


def _sync_credential():
    """Observe the credential under the same lock used to select publications."""
    with store.lock:
        token, identity, error = _read_credential()
        if identity == store._credential_identity:
            if error:
                raise error
            return token, identity, store.contract_generation
        if identity is None and store._credential_identity is _UNOBSERVED_CREDENTIAL:
            store._credential_identity = None
            return token, identity, store.contract_generation
    with store.publication_lock, store.lock:
        # Read again after changing lock order so an older observation cannot
        # replace a credential that another thread already sampled.
        token, identity, error = _read_credential()
        if identity != store._credential_identity:
            store._credential_identity = identity
            store.fence_admission(error or PlugError("plug_auth_changed", "the Plug credential changed"))
        if error:
            raise error
        return token, identity, store.contract_generation


def _global_admission_denied(error):
    return (error.http_status in (401, 403)
            or error.code in ("token_expired", "unauthenticated", "unauthorized"))


def _possible_scope_denial(error, generation, selected, scope):
    return (error.code in _SCOPE_DENIAL_CODES and not error.retryable
            and selected is adapter and selected.mode == "typed" and isinstance(scope, str)
            and generation == store.contract_generation and scope in store.known)


def _fence_rpc_denial(method, error, identity, generation, selected, scope):
    global_denial = _global_admission_denied(error)
    scoped_denial = method == "presence.list" and error.code in _SCOPE_DENIAL_CODES
    if not (global_denial or scoped_denial):
        return False
    with store.publication_lock, store.lock:
        if global_denial and identity == store._credential_identity:
            if not store._authority_needs_handshake:
                store.fence_admission(error)
            return True
        if scoped_denial and _possible_scope_denial(error, generation, selected, scope):
            store.fence_admission(error, scope=scope)
            return True
    return False


def _check_rpc_scope(adapter_at_start, generation):
    if (_scope_rejection_pending or adapter is not adapter_at_start
            or generation != store.contract_generation or store._authority_needs_handshake):
        raise PlugError("scope_changed", "the Plug scope contract changed during the read", True)


def _selector_rejected(mode, error):
    if mode == "legacy":
        return (error.rpc_code == -32059
                or (error.rpc_code is None and error.code in ("scope_selector_removed", "-32059")))
    if mode != "typed" or not (error.rpc_code == -32602
                               or (error.rpc_code is None and error.code in ("invalid_params", "-32602"))):
        return False
    if error.details.get("input") == "_meta.scope":
        return True
    diagnostics = (f"{error.hint or ''}\n{error.message}").lower()
    return any(marker in diagnostics for marker in (
        "_meta.scope", 'params._meta: unknown member "scope"',
        "scope selector", "invalid scope type", "invalid scope id",
    ))


def background_history_read(method):
    return (method in ("history.get", "presence.list")
            and getattr(_read_context, "background_history", False))


def rpc(method, params, project=None, timeout=RPC_TIMEOUT, queue_deadline=None):
    """Send one read RPC. Calls are serialised so the console never has more
    than one request in flight against the live server."""
    if method not in READ_METHODS:
        raise PermissionError(f"refusing non-read Plug method {method!r}")
    return _scoped_rpc(method, params, project, timeout, queue_deadline)


def _scoped_rpc(method, params, project, timeout, queue_deadline, *, check_target=None):
    global _scope_rejection_pending
    if background_history_read(method):
        timeout, queue_deadline = BACKGROUND_HISTORY_TIMEOUT, 0
    bare = method in _SCOPE_HANDSHAKE_METHODS
    adapter_at_start = adapter
    generation = None if bare else getattr(_read_context, "generation", store.contract_generation)
    if not _rpc_lock.acquire(timeout=queue_deadline if queue_deadline is not None else -1):
        raise PlugError("console_busy", "the console is already talking to Plug; try again", True)
    rejected = False
    attempted = False
    try:
        try:
            if not bare:
                _check_rpc_scope(adapter_at_start, generation)
            token, identity, credential_generation = _sync_credential()
            if bare:
                generation = credential_generation
            else:
                _check_rpc_scope(adapter_at_start, generation)
            if in_cooldown():
                raise PlugError("cooldown", "waiting before the next Plug read", True)
            if check_target is not None:
                check_target()
            wire_params = {} if bare else adapter_at_start.scoped_params(method, params, project)
            try:
                attempted = True
                result = _rpc_exchange(method, wire_params, timeout, token)
            except PlugError as error:
                _sync_credential()
                if _fence_rpc_denial(method, error, identity, generation, adapter_at_start, project):
                    raise
                if not bare:
                    _check_rpc_scope(adapter_at_start, generation)
                    rejected = _selector_rejected(adapter_at_start.mode, error)
                    if rejected:
                        # Handshakes can run while the lifecycle hook fences the
                        # old contract. Data queued during that window is stale.
                        _scope_rejection_pending = True
                raise
            _sync_credential()
            if generation != store.contract_generation:
                raise PlugError("scope_changed", "the Plug scope contract changed during the read", True)
            if method == "presence.list" and adapter_at_start.mode == "typed":
                selector = wire_params["_meta"]["scope"]
                if result.get("scope") != selector or not isinstance(result.get("presence"), list):
                    store.withdraw_presence(f"{selector['type']}/{selector['id']}", generation)
                    raise PlugError("scope_mismatch", "presence.list did not confirm the requested scope", True)
        finally:
            _rpc_lock.release()
    except PlugError as error:
        if rejected:
            try:
                scope_contract_rejected(adapter_at_start, error)
            finally:
                with _rpc_lock:
                    _scope_rejection_pending = False
        elif (attempted and not bare and method != "presence.list" and not _global_admission_denied(error)
              and not getattr(_read_context, "inventory_probe", False)):
            with store.lock:
                recheck = _possible_scope_denial(error, generation, adapter_at_start, project)
            if recheck:
                # The first read may have failed on an object, version or
                # member. Presence checks the selector even with no sessions.
                try:
                    point_rpc(generation, "presence.list", {}, project, timeout=timeout, queue_deadline=queue_deadline)
                except PlugError as admission_error:
                    if (_global_admission_denied(admission_error)
                            or admission_error.code in ("scope_changed", "plug_auth_config")):
                        raise
        raise
    if not bare:
        _check_rpc_scope(adapter_at_start, generation)
    return result


def _rpc_exchange(method, params, timeout, token):
    global _rpc_seq
    _rpc_seq += 1
    body = json.dumps({"jsonrpc": "2.0", "id": _rpc_seq, "method": method, "params": params}).encode()
    started = time.monotonic()
    rpc_stats["calls"] += 1
    status = None
    received_headers = False
    try:
        req = urllib.request.Request(PLUG_URL, data=body, method="POST", headers={
            "Content-Type": "application/json", "Plug-RPC": "1", "Plug-Agent": "plug-console",
        })
        if token:
            req.add_unredirected_header("Authorization", f"Bearer {token}")
        try:
            with _opener.open(req, timeout=timeout) as resp:
                received_headers = True
                raw = resp.read()
        except urllib.error.HTTPError as error:
            with error:
                status = error.code
                if method == "server.hello" and status in (401, 403):
                    with store.lock:
                        provisional = store.contract_mode is None and (store.published_plug or {}).get("restored")
                    if provisional:
                        # The status already denies admission. Do not keep a
                        # provisional startup image visible for a stalled body.
                        return _rpc_result(method, b"", http_status=status, token=token)
                raw = b"" if 300 <= status < 400 else error.read()
    except (OSError, ValueError, HTTPException) as error:
        if status in (401, 403):
            return _rpc_result(method, b"", http_status=status, token=token)
        rpc_stats["errors"] += 1
        if not background_history_read(method):
            _note_failure(True)
        reason = error.reason if isinstance(error, urllib.error.URLError) else error
        failure = PlugError
        if (not received_headers and status is None
                and isinstance(reason, (ConnectionRefusedError, ConnectionResetError, TimeoutError))):
            # RemoteDisconnected is a ConnectionResetError. A timeout
            # reading a response body is a different failure.
            failure = PlugNoResponse
        raise failure("unreachable", "unable to reach Plug", True) from None
    finally:
        rpc_stats["lastMs"] = round((time.monotonic() - started) * 1000, 1)
    return _rpc_result(method, raw, http_status=status, token=token)


def _safe_error_text(value, token):
    if not isinstance(value, str) or not value.isprintable():
        return None
    if token:
        value = value.replace(token, "[redacted]")
    return value[:512] or None


_LIMIT_DETAILS = {
    "cursor_expired": "floor", "-32019": "floor",
    "history_gone": "floor", "-32040": "floor",
    "scope_too_large": "cap", "-32044": "cap",
}


def _public_error_details(code, raw, token=None):
    if not isinstance(raw, dict):
        return {}
    details = {}
    for key in ("input", "replacement", "id", "canonicalURI", "fromIncarnation", "toIncarnation"):
        value = _safe_error_text(raw.get(key), token)
        if value is not None:
            details[key] = value
    for key in ("archiveBytes", "limitBytes", _LIMIT_DETAILS.get(code)):
        value = raw.get(key)
        if key and type(value) is int and value >= 0:
            details[key] = value
    return details


def _rpc_result(method, raw, *, http_status=None, token=None):
    retryable_http = http_status in (429, 502, 503, 504)
    try:
        doc = json.loads(raw)
    except (ValueError, RecursionError):
        doc = None
    err = doc.get("error") if isinstance(doc, dict) else None
    if isinstance(err, dict):
        data = err.get("data")
        data = data if isinstance(data, dict) else {}
        rpc_code = err.get("code")
        rpc_code = rpc_code if type(rpc_code) is int else None
        code = _safe_error_text(data.get("code"), token)
        if not code or not re.fullmatch(r"[a-z][a-z0-9_]{0,63}", code):
            fallback = f"http_{http_status}" if http_status is not None else "rpc_error"
            code = str(rpc_code) if rpc_code is not None else fallback
        message = _safe_error_text(err.get("message"), token) or "Plug returned an RPC error"
        hint = _safe_error_text(data.get("hint"), token)
        details = _public_error_details(code, data.get("details"), token)
        retryable = data.get("retryable", retryable_http) is True or code == "busy"
        failure = PlugError(code, message, retryable,
                            details=details, rpc_code=rpc_code, hint=hint, http_status=http_status)
    elif http_status is not None:
        failure = PlugError(f"http_{http_status}", f"Plug returned HTTP {http_status}",
                            retryable_http, http_status=http_status)
    elif isinstance(doc, dict) and "error" not in doc and isinstance(doc.get("result"), dict):
        if not background_history_read(method):
            _note_success()
        return doc["result"]
    else:
        failure = PlugError("bad_response", f"{method} returned an invalid JSON-RPC response", True)
    # The scheduled inventory deliberately sends one bare ontology.get to prove
    # the endpoint has no default scope; Plug's -32060 refusal is the expected
    # answer, not a failure. Count it apart so health errors mean something.
    if (method == "ontology.get" and failure.rpc_code == -32060
            and getattr(_read_context, "inventory_probe", False) is True):
        rpc_stats["expectedRefusals"] += 1
    else:
        rpc_stats["errors"] += 1
    if failure.code == "busy":
        rpc_stats["busy"] += 1
    # Stock typed presence can race with a session update. Normal sampling
    # supplies the next attempt without delaying unrelated ledger reads.
    presence_contention = (method == "presence.list" and adapter.mode == "typed"
                           and http_status is None and failure.code == "busy")
    if not (presence_contention or background_history_read(method)):
        _note_failure(failure.retryable)
    raise failure


TYPED_AUTHORITY_KEYS = ("incarnation", "methodsHash", "defaultScope", "ontologyRevision", "authMode")


def same_typed_authority(previous, current):
    return all(previous.get(key) == current.get(key) for key in TYPED_AUTHORITY_KEYS)


def negotiate_scope(mode):
    if mode not in ("auto", "legacy", "typed"):
        raise PlugError("scope_mode_unknown", "expected auto, legacy, or typed scope mode")
    hello = rpc("server.hello", {})
    if "defaultProject" in hello:
        default = hello["defaultProject"]
        if not isinstance(default, str) or not default.strip():
            raise PlugError("scope_mode_unknown", "Plug did not supply a usable legacy default project")
        if mode == "typed":
            raise PlugError("scope_mode_unknown", "typed mode requires a marked Plug endpoint")
        return hello, "legacy"
    if mode == "legacy":
        raise PlugError("scope_mode_unknown", "legacy mode requires a default project in server.hello")
    try:
        capabilities = rpc("node.capabilities", {})
    except PlugError as error:
        if _global_admission_denied(error) or error.code in ("scope_changed", "plug_auth_config"):
            raise
        with store.lock:
            if error.retryable and store.contract_mode == "typed" and same_typed_authority(store.hello, hello):
                raise
        raise PlugError("scope_mode_unknown", "Plug did not confirm typed scope selectors", error.retryable,
                        details=error.details, rpc_code=error.rpc_code, hint=error.hint,
                        http_status=error.http_status) from error
    if capabilities.get("typedScopeSelectors") is True:
        return hello, "typed"
    raise PlugError("scope_mode_unknown", "Plug did not confirm typed scope selectors")


def head_probe(project, as_of=None):
    """Cheapest read we know: the newest record in a project plus the global head."""
    params = {"definition": {"filter": {}, "fields": [], "sort": ["-revision", "id"], "budgetTokens": 1}}
    if as_of:
        params["asOf"] = {"incarnation": as_of.get("incarnation"), "revision": as_of.get("revision")}
    res = rpc("view.run", params, project=project)
    pin = res.get("asOf")
    if (not isinstance(pin, dict) or not isinstance(pin.get("incarnation"), str)
            or not pin["incarnation"] or type(pin.get("revision")) is not int or pin["revision"] < 0):
        raise PlugError("bad_response", "view.run returned no asOf", True)
    if as_of and (pin["incarnation"], pin["revision"]) != (as_of["incarnation"], as_of["revision"]):
        raise PlugError("snapshot_mismatch", "view.run did not confirm the requested pin", True)
    items = res.get("items") or []
    return {"incarnation": pin["incarnation"], "revision": pin["revision"]}, (items[0].get("revision") if items else None), bool(items)


# --------------------------------------------------------------------------
# Persistent state
# --------------------------------------------------------------------------

def load_json(name, default):
    try:
        with open(os.path.join(STATE, name)) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


_persist_lock = threading.Lock()
_persist_gen = {}


def save_bytes(name, data, gen=None):
    """Atomically replace a state file. With `gen`, an older image never
    overwrites a newer one even if writers finish out of order."""
    with _persist_lock:
        if gen is not None:
            if gen < _persist_gen.get(name, -1):
                return
            _persist_gen[name] = gen
        _write(name, data)


def _write(name, data, *, durable=False):
    os.makedirs(STATE, exist_ok=True)
    path = os.path.join(STATE, name)
    fd, tmp = tempfile.mkstemp(dir=STATE, prefix=f".{name}.")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            if durable:
                f.flush()
                os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def save_json(name, value):
    save_bytes(name, json.dumps(value, separators=(",", ":")).encode())


def json_bytes(value):
    return json.dumps(value, separators=(",", ":")).encode()


def load_scope_contract():
    try:
        with open(os.path.join(STATE, "scope-contract.json")) as f:
            contract = json.load(f)
    except FileNotFoundError:
        return {}  # State written before contract markers existed.
    except (OSError, ValueError):
        return None
    if (isinstance(contract, dict) and contract.get("mode") in ("legacy", "typed", "resetting")
            and type(contract.get("generation")) is int and contract["generation"] >= 0):
        return contract
    return None


def sync_state_directory():
    fd = os.open(STATE, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_scope_contract(mode, generation):
    """Commit a retirement barrier or its replacement under _persist_lock."""
    _write("scope-contract.json", json_bytes({"mode": mode, "generation": generation}), durable=True)
    sync_state_directory()


def load_publication():
    """The legacy snapshot is the commit point for its approved graph inputs."""
    try:
        with open(os.path.join(STATE, "last-snapshot.json"), "rb") as f:
            data = f.read()
        snapshot = json.loads(data)
        if not isinstance(snapshot, dict) or not isinstance(snapshot.get("plug"), dict):
            return None, None
    except (OSError, ValueError):
        return None, None
    digest = hashlib.sha256(data).hexdigest()
    cache = load_json(f"projection-{digest}.json", None)
    if (not isinstance(cache, dict) or cache.get("snapshotSha256") != digest
            or cache.get("policy") != adapter.export_policy_id()
            or cache.get("incarnation") != snapshot["plug"].get("incarnation")
            or cache.get("version") != snapshot.get("version")
            or not all(isinstance(cache.get(key), list) and all(isinstance(row, dict) for row in cache[key])
                       for key in ("projects", "items"))):
        cache = None
    return snapshot, cache


def prune_projections(keep=None):
    """Remove sidecars left behind after committing or retiring their snapshot."""
    with os.scandir(STATE) as files:
        for entry in files:
            if entry.name != keep and re.fullmatch(r"projection-[0-9a-f]{64}\.json", entry.name):
                os.unlink(entry.path)


def save_publication(raw, snapshot, projects, items, *, durable=False):
    digest = hashlib.sha256(raw).hexdigest()
    name = f"projection-{digest}.json"
    cache = json_bytes({"snapshotSha256": digest, "policy": adapter.export_policy_id(),
                        "version": snapshot["version"], "incarnation": snapshot["plug"].get("incarnation"),
                        "projects": projects, "items": items})
    with _persist_lock:
        # A crash before the second rename leaves the previous complete pair
        # readable. An older binary can still restore its normal snapshot.
        _write(name, cache, durable=durable)
        _write("last-snapshot.json", raw, durable=durable)
        prune_projections(name)
        if durable:
            sync_state_directory()


# --------------------------------------------------------------------------
# Normalisation helpers
# --------------------------------------------------------------------------

def ref_id(value):
    if isinstance(value, dict):
        value = value.get("id") or value.get("@id")
    return value if isinstance(value, str) and value else None


BLOCKER_LINK_KINDS = {"blocks", "conditional-blocks", "waits-for"}


def typed_link_identity(link, record_id):
    if not isinstance(link, dict):
        return None
    origin, target = link.get("from", record_id), link.get("to")
    if any(isinstance(ref, dict) and ref.get("branch", 0) not in (0, "0") for ref in (origin, target)):
        return None
    origin, target, kind = ref_id(origin), ref_id(target), link.get("kind")
    if origin and target and record_id in (origin, target) and isinstance(kind, str) and kind:
        return origin, target, kind
    return None


def typed_link_may_be_local(link):
    external = link.get("external")
    return (external is None or external is False) and link.get("targetKind") in (None, "local")


def retained_local_links(history, scope, ident, revision, incarnation):
    entry = history.get(history_key(ident, revision, scope)) or {}
    if entry.get("inc") != incarnation or entry.get("error"):
        return None
    # Older caches subtracted external twins. Their positive assertions still
    # identify edges, but absence cannot prove a before/after transition.
    return entry.get("localLinks") if "ambiguousLinks" in entry else None


def link_history_unavailable(history, scope, ident, revision, incarnation, *, source_pin=None):
    entry = history.get(history_key(ident, revision, scope)) or {}
    return (entry.get("inc") == incarnation
            and (source_pin is None or source_pin == entry.get("linkErrorPin", revision))
            and bool(entry.get("error") or (entry.get("linkProofError")
                     and retained_local_links(history, scope, ident, revision, incarnation) is None)))


def typed_scope_mode():
    return getattr(adapter, "mode", "legacy") == "typed"


def history_key(ident, revision, scope):
    """Key a version by its disclosure scope in typed mode; keep legacy disk keys."""
    if typed_scope_mode():
        return json.dumps([scope, ident, revision], separators=(",", ":"))
    return f"{ident}@{revision}"


def history_job_key(ident, scope):
    """Key the queue of (revision, scope, incarnation) jobs by scoped record.

    The typed pair keeps the raw ID available for the wire ref. Legacy jobs
    retain a raw ID key and one pending version per record.
    """
    return (scope, ident) if typed_scope_mode() else ident


def source_fields(md):
    sf = (md or {}).get("beads.source_fields")
    if isinstance(sf, str):
        try:
            sf = json.loads(sf)
        except ValueError:
            sf = {}
    return sf if isinstance(sf, dict) else {}


def clean_str(v):
    if v is None:
        return None
    if isinstance(v, str):
        v = v.strip()
        return v or None
    return v


# Plug's workflow categories (internal/core/ontology/types.go), reduced to the
# lifecycle classes the UI needs. Unknown categories count as not started.
CATEGORY_CLASS = {
    "done": "done", "completed": "done", "canceled": "canceled",
    "wip": "working", "started": "working",
    "frozen": "frozen", "backlog": "frozen",
    "active": "todo", "unstarted": "todo", "triage": "todo",
}


def effective_ontology(reply, records):
    """Resolve native per-record unavailability diagnostics to scoped type facts."""
    reply = reply or {}
    document = reply.get("document") or {}
    # ontology.get reports unavailable field owners on each affected record.
    # Only the resulting type flag belongs in a graph or a persisted snapshot.
    unavailable = set()
    for problem in reply.get("problems") or []:
        if problem.get("code") != "subscriber_unavailable":
            continue
        path = problem.get("path") or ""
        if path.startswith("beads.") and path.endswith(".type"):
            unavailable.add(path[len("beads."):-len(".type")])
    if not unavailable:
        return document
    types = dict(document.get("types") or {})
    for record in records:
        record_type = record.get("type")
        if record.get("id") in unavailable and record_type in types:
            types[record_type] = {**types[record_type], "degraded": True}
    return {**document, "types": types}


def status_class(statuses, status):
    """Native categories come from this scope's effective status declarations."""
    if not statuses and status == "closed":
        # Compatibility for legacy observations recorded without a status catalog.
        return "done"
    spec = (statuses or {}).get(status) or {}
    category = spec.get("category")
    cls = CATEGORY_CLASS.get(category, "todo")
    # The older Beads category "done" encoded cancellation in its outcome.
    if category == "done" and spec.get("outcome") not in (None, "success"):
        return "canceled"
    return cls


def workflow_ready_eligible(ontology, record_type, status):
    """Mirror ontology.Effective.ReadyEligible for a native scope document."""
    document = ontology or {}
    type_spec = (document.get("types") or {}).get(record_type) or {}
    if type_spec.get("archived") or type_spec.get("degraded") or type_spec.get("ready_eligible") is False:
        return False
    workflow = (document.get("workflows") or {}).get(type_spec.get("workflow")) or {}
    if workflow.get("archived") or status not in (workflow.get("statuses") or []):
        return False
    status_spec = (document.get("statuses") or {}).get(status) or {}
    return not status_spec.get("archived") and status_spec.get("category") in ("unstarted", "active")


def decode_comments(body):
    out = []
    for c in (body.get("comments") or [])[-60:]:
        pr = c.get("principal") or {}
        if c.get("sourceAuthor"):
            who, imported = c["sourceAuthor"], True
        elif c.get("origin") == "import":
            who, imported = None, True
        else:
            who, imported = (pr.get("id") if pr.get("kind") not in (None, "anonymous") else None), False
        out.append({"time": c.get("sourceTime") or c.get("time"), "body": (c.get("body") or "")[:6000],
                    "who": who, "imported": imported})
    return out


def hist_entry(res, inc):
    body = (res or {}).get("body") or {}
    return {"v": HIST_FORMAT, "inc": inc, "time": (res or {}).get("createdAt"), "base": bool((res or {}).get("base")),
            "closedAt": body.get("closedAt"), "closeReason": body.get("closeReason"),
            "startedAt": body.get("startedAt"), "comments": decode_comments(body)}


def point_rpc(generation, method, params, scope, **kwargs):
    """Keep the generation captured at scope selection through transport queueing."""
    previous = getattr(_read_context, "generation", None)
    _read_context.generation = generation
    try:
        return rpc(method, params, project=scope, **kwargs)
    finally:
        if previous is None:
            _read_context.__dict__.pop("generation", None)
        else:
            _read_context.generation = previous


def retained_history_version(generation, scope, ident, incarnation, at, *, floor_ceiling=None, **kwargs):
    def read(pin):
        return point_rpc(generation, "history.get", {
            "ref": {"id": ident}, "asOf": {"incarnation": incarnation, "revision": pin},
        }, scope, **kwargs)

    try:
        return read(at), at
    except PlugError as error:
        floor = error.details.get("floor")
        if (error.code != "cursor_expired" or type(floor) is not int or floor_ceiling is None
                or not at < floor <= floor_ceiling):
            raise
    return read(floor), floor


def read_history_entry(ident, revision, scope, incarnation, generation, *, typed, detail=False, cohort_pin=None,
                       source_pin=None):
    kwargs = {"queue_deadline": 20} if detail else {}

    def read_version(at, *, exact=True, floor_ceiling=None):
        result, _ = retained_history_version(generation, scope, ident, incarnation, at,
                                             floor_ceiling=floor_ceiling, **kwargs)
        if typed:
            ref = result.get("ref") if isinstance(result, dict) else None
            observed = result.get("revision") if isinstance(result, dict) else None
            if (not isinstance(ref, dict) or ref.get("id") != ident or ref.get("branch", 0) != 0
                    or type(observed) is not int or not (observed == revision if exact else 0 < observed <= at)
                    or not isinstance(result.get("body"), dict)):
                raise PlugError("bad_response", "history.get returned a different record or revision", True)
        return result

    current = read_version(revision if source_pin is None else source_pin,
                           floor_ceiling=cohort_pin if typed else None)
    entry = hist_entry(current, incarnation)
    if typed:
        # An empty proof is distinct from an entry cached by an older build.
        body = current["body"]
        if (current.get("deleted") or body.get("id", ident) != ident
                or body.get("revision", revision) != revision):
            raise PlugError("bad_response", "history.get returned a deleted or mismatched record body", True)
        parent = body.get("parent")
        if isinstance(parent, dict):
            parent = (parent.get("id") if not parent.get("exists") and not parent.get("key")
                      and parent.get("branch", 0) in (0, "0") and typed_link_may_be_local(parent) else None)
        parent = parent if isinstance(parent, str) and parent else None
        local, other = set(), set()
        # Stored images omit the default local kind. RelationView can omit the
        # discriminator even for external edges. Preserve an explicit empty proof.
        links = body.get("links")
        opaque_blocker = links is not None and not isinstance(links, list)
        for link in links if isinstance(links, list) else ():
            key = typed_link_identity(link, ident)
            is_local = key is not None and key[0] == ident and typed_link_may_be_local(link)
            if key and key[0] == ident:
                (local if is_local else other).add(key[1:])
            if not is_local and (not isinstance(link, dict) or link.get("kind") in BLOCKER_LINK_KINDS
                                 or link.get("kind") == "parent-child"):
                opaque_blocker = True
        entry["opaqueBlockerLink"] = opaque_blocker
        # The retained body distinguishes domains. A query row without that
        # discriminator cannot contribute properties for a colliding pair.
        entry["ambiguousLinks"] = [list(key) for key in sorted(local & other)]
        entry["localLinks"] = [list(key) for key in sorted(local)]
        # Plug also accepts one local parent-child link as the canonical parent.
        # An opaque parent in the returned body still takes precedence.
        hierarchy = {target for target, kind in local if kind == "parent-child"}
        if body.get("parent") is None and len(hierarchy) == 1:
            parent, = hierarchy
        elif hierarchy and hierarchy != {parent}:
            parent = None
        entry["localParent"] = parent
        # Plug coalesces blocker reasons by target ref. An external reason at
        # the same ref keeps it unresolved, even under another dependency kind.
        direct = {target for target, kind in local if kind in ("blocks", "conditional-blocks")}
        entry["unresolvedBlockerRefs"] = sorted({target for target, kind in other if target in direct
                                                 and kind in ("blocks", "conditional-blocks", "waits-for", "parent-child")})
    if typed and store.matches_scope_migration_pin(incarnation, revision) and "project" not in current["body"]:
        # Keep the exact R version for detail and comments. A read at R-1
        # returns the last retained version at or before that ledger revision.
        try:
            prior = read_version(revision - 1, exact=False)
        except PlugError as error:
            if error.retryable or error.code not in ("history_gone", "not_found", "cursor_expired"):
                raise
        else:
            body, rewritten = prior["body"], current["body"]
            project = body.get("project")
            # Plug rewrites current beads at cutover and leaves retained legacy
            # images intact. A later edit already has a typed predecessor.
            if (not isinstance(project, str) or not project.strip()
                    or body.get("id") != ident or rewritten.get("id") != ident
                    or body.get("type") != rewritten.get("type")
                    or rewritten.get("revision") != revision):
                return entry
            entry["scopeMigrationRewrite"] = True
            metadata = body.get("metadata")
            if prior.get("base") and isinstance(metadata, dict) and source_fields(metadata):
                # Imported bases can carry an import commit time. A native
                # edit saved as a full image can still have its own updatedAt.
                entry["previousActivityTime"] = body.get("updatedAt")
            else:
                entry["previousActivityTime"] = prior.get("createdAt")
    return entry


def typed_feed_refs(event):
    """Validate feed refs from raw IDs and typed attribution keys via the adapter."""
    if not isinstance(event.get("id"), str) or not isinstance(event.get("project"), str):
        return {}
    keys = event.get("scopeKeys")
    if not isinstance(keys, list):
        keys = [event["project"]]
    scopes = sorted({uri for key in keys if isinstance(key, str) and (uri := adapter.scope_uri(key))})
    target = adapter.record_uri({"id": event["id"]}, event["project"])
    if not target or not scopes:
        return {}
    return {"nodeId": target, "scopeNode": scopes[0], "scopeNodes": scopes}


def public_feed_event(event):
    """Filter saved observations using the same current field policy as live records."""
    if not isinstance(event, dict) or event.get("kind") not in {
        "created", "closed", "comment", "status", "field", "labels", "link", "removed",
    }:
        return None
    datatype = None
    if event.get("kind") == "field":
        field = event.get("field")
        if not isinstance(field, str):
            return None
        if field in ("title", "priority", "parent"):
            value_type = int if field == "priority" else str
            if any(v is not None and type(v) is not value_type for v in (event.get("from"), event.get("to"))):
                return None
        else:
            datatype = event.get("fieldType")
            if (not isinstance(event.get("nodeType"), str) or not isinstance(datatype, str)
                    or datatype not in EXPORT_DATATYPES or not adapter.exported_event_field(event["nodeType"], field)):
                return None
    out = {}
    for key in PUBLIC_EVENT_KEYS:
        if key not in event:
            continue
        value = event[key]
        if key in ("from", "to") and event["kind"] == "field":
            # Old observed.json files may predate the current exporter.
            # Retain scalar/list field values and only the ID of a node ref.
            clean = adapter._safe_value(value, datatype)
            if value is not None and clean is None:
                return None
            value = clean
        elif key in ("added", "removed") and isinstance(value, list):
            value = [label for label in value if isinstance(label, str)]
        elif value is not None and not isinstance(value, _PUBLIC_SCALARS):
            continue
        out[key] = value
    if typed_scope_mode():
        refs = typed_feed_refs(event)
        if not refs:
            return None
        out.update(refs)
        if isinstance(event.get("scopeKeys"), list):
            out["scopeKeys"] = [key for key in event["scopeKeys"]
                                if isinstance(key, str) and adapter.scope_uri(key) in refs["scopeNodes"]]
    return out


def observation_within_pin(event, revision):
    observed = event.get("revision")
    return type(observed) is int and 0 <= observed <= revision


def feed_link_admitted(event, scope, admission):
    target = event.get("to")
    return isinstance(target, str) and admission.allows(scope, event["id"], target)


def field_label(ontology, node_type, field):
    types = (ontology or {}).get("types") or {}
    type_decl = types.get(node_type) or {}
    decl = type_decl.get("fields") or {}
    spec = decl.get(field) or {}
    label = spec.get("label") if isinstance(spec, dict) else None
    if isinstance(label, str) and label.strip():
        return label.strip()
    words = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", field).replace("_", " ").replace("-", " ")
    return words[:1].upper() + words[1:]


# The legacy adapter supplies these read-model properties even on installations
# whose Plug ontology declares only the writable record fields. A missing
# value is valid; it must not change which queries can be configured.
RECORD_PROJECTION_FIELDS = {
    "id": "string", "title": "string", "description": "string", "status": "string",
    "kind": "string", "category": "string", "lifecycle": "string", "priority": "integer",
    "revision": "integer", "createdAt": "timestamp", "lastActivity": "timestamp",
    "dueAt": "timestamp", "assignee": "string", "owner": "string", "labels": "string_list",
    "readyEligible": "boolean", "markedBlocked": "boolean", "outcome": "string", "blockedHidden": "integer",
    "closedAt": "timestamp", "startedAt": "timestamp", "template": "boolean",
    "lastActivitySource": "string", "commentCount": "integer", "historyLoaded": "boolean",
    "parent": "node_ref", "scope": "node_ref", "name": "string", "slug": "string",
    "readCommand": "string_list", "typeKey": "string",
}
PROJECTION_FIELDS_BY_TYPE = {
    "Project": {
        "name": "string", "title": "string", "slug": "string", "legacy": "boolean",
        "recordCount": "integer", "head": "integer", "fetchedAt": "timestamp", "error": "string",
        "presence": "json", "presenceOk": "boolean", "presenceAt": "timestamp",
    },
    "Milestone": {
        "title": "string", "name": "string", "labels": "string_list", "scope": "node_ref",
        "legacy": "boolean",
    },
    "Change": {
        "kind": "string", "time": "timestamp", "target": "node_ref", "nodeId": "node_ref",
        "scopeNode": "node_ref", "scope": "node_ref", "field": "string", "fieldLabel": "string", "from": "json",
        "to": "json", "op": "string", "linkKind": "string", "text": "string", "actor": "string",
        "who": "string", "canceled": "boolean", "observed": "boolean", "revision": "integer",
        "title": "string", "summary": "string", "sourceEvent": "json",
    },
}


EXPORT_DATATYPES = frozenset(("string", "enum", "integer", "int", "number", "boolean", "strings",
                              "string_list", "date", "datetime", "timestamp", "node_ref"))
SNAPSHOT_RECORD_FIELDS = (
    "id", "project", "type", "kind", "title", "description", "status", "category", "cls", "outcome",
    "readyEligible", "markedBlocked", "priority", "parent", "revision", "createdAt",
    "lastActivity", "lastActivitySource", "closedAt", "closeReason", "startedAt", "dueAt", "assignee",
    "owner", "template", "blockedHidden", "commentCount", "lastComment", "historyLoaded",
)


class LegacyPlugAdapter:
    """Map store scope keys to the current Plug API and its JSON-LD projection.

    The shared poller, transport and cache call this instance for each
    scope-specific decision. The typed adapter can key the store by immutable
    IDs in place of legacy names.
    """

    mode = "legacy"

    def scoped_params(self, method, params, scope):
        params = dict(params or {})
        if scope:
            params["_meta"] = {**(params.get("_meta") or {}), "project": scope}
            if method == "presence.list":
                params["project"] = scope
        return params

    def default_scope(self, hello):
        return hello.get("defaultProject")

    def scope_uri(self, scope):
        return _legacy_project_id(scope)

    def record_uri(self, raw, scope):
        return canonical_id(raw.get("id"))

    def record_scope(self, raw, scope):
        return raw.get("project") or scope

    def record_core(self, raw, scope):
        """Read native core fields and references before normalization."""
        return {
            "id": ref_id(raw.get("id")),
            "name": self._safe_value(raw.get("name"), "string"),
            "slug": self._safe_value(raw.get("slug"), "string"),
            "parent": raw.get("parent"), "scope": raw.get("scope") or scope,
        }

    def exported_event_field(self, node_type, field):
        allowed = _EXPORT_FIELD_POLICY.get(node_type)
        return isinstance(allowed, list) and isinstance(field, str) and field in allowed

    def export_datatype(self, ontology, node_type, field):
        if not self.exported_event_field(node_type, field):
            return None
        types = ontology.get("types") or {}
        spec = types.get(node_type) if isinstance(types, dict) else None
        fields = spec.get("fields") if isinstance(spec, dict) else None
        entry = fields.get(field) if isinstance(fields, dict) else None
        datatype = entry.get("type") if isinstance(entry, dict) else None
        if isinstance(datatype, str) and datatype in EXPORT_DATATYPES:
            return datatype
        return None

    def _safe_value(self, value, datatype=None):
        if datatype == "node_ref" or (datatype is None and isinstance(value, dict)):
            uri = canonical_id(ref_id(value))
            return {"@id": uri} if uri else None
        if datatype in ("strings", "string_list") or (datatype is None and isinstance(value, list)):
            return list(value) if isinstance(value, list) and all(isinstance(v, str) for v in value) else None
        if datatype in ("integer", "int"):
            return value if type(value) is int else None
        if datatype == "number":
            return value if type(value) is int or (type(value) is float and math.isfinite(value)) else None
        if datatype == "boolean":
            return value if type(value) is bool else None
        if datatype in ("string", "enum", "date", "timestamp", "datetime"):
            return value if isinstance(value, str) else None
        if datatype is None and type(value) in (int, str, bool):
            return value
        if datatype is None and type(value) is float and math.isfinite(value):
            return value
        return None

    def export_fields(self, raw, ontology):
        """Apply the startup policy, scoped type declaration and value shape."""
        fields = raw.get("fields")
        node_type = raw.get("type") or (fields.get("type") if isinstance(fields, dict) else None) or "issue"
        if not isinstance(node_type, str) or not isinstance(fields, dict):
            return {}
        selected = {}
        for key, value in fields.items():
            datatype = self.export_datatype(ontology, node_type, key)
            if datatype is not None:
                public = self._safe_value(value, datatype)
                if public is not None and key not in RECORD_PROJECTION_FIELDS:
                    selected[key] = public
        return selected

    def _links(self, links, *, scope_properties=False):
        selected = []
        for link in links if isinstance(links, list) else []:
            if not isinstance(link, dict):
                continue
            target = ref_id(link.get("to"))
            kind = link.get("kind") or "related"
            if not target or not isinstance(kind, str):
                continue
            row = {"to": target, "kind": kind}
            if scope_properties and kind == "scope" and isinstance(link.get("properties"), dict):
                row["properties"] = {key: val for key, val in link["properties"].items()
                                     if key in ("home", "archived") and type(val) is bool}
            selected.append(row)
        return selected

    def _record_row(self, item):
        row = self._scalars(item, SNAPSHOT_RECORD_FIELDS)
        if isinstance(item.get("labels"), list):
            row["labels"] = [value for value in item["labels"] if isinstance(value, str)]
        if isinstance(item.get("blockedBy"), list):
            row["blockedBy"] = [target for value in item["blockedBy"] if (target := ref_id(value))]
        row["links"] = self._links(item.get("links"))
        if isinstance(item.get("lastComment"), dict):
            row["lastComment"] = self._scalars(item["lastComment"], ("time", "text", "who"))
        return row

    def graph_item(self, item, native=None, ontology=None):
        native = native if isinstance(native, dict) else {}
        row = self._record_row(item)
        for key in ("name", "slug"):
            if isinstance(item.get(key), str):
                row[key] = item[key]
        row["exportedFields"] = self.export_fields(native, ontology or {})
        row["links"] = self._links(native.get("links", item.get("links")), scope_properties=True)
        return row

    @staticmethod
    def _scalars(source, names):
        return {key: source[key] for key in names if key in source
                and (source[key] is None or isinstance(source[key], _PUBLIC_SCALARS))}

    def _sessions(self, sessions):
        out = []
        for session in sessions if isinstance(sessions, list) else []:
            if not isinstance(session, dict):
                continue
            row = {key: session[key] for key in ("displayName", "sessionId") if isinstance(session.get(key), str)}
            principal = ref_id(session.get("principal"))
            if principal:
                row["principal"] = {"id": principal}
            refs = session.get("workingOn") or []
            row["workingOn"] = [ident for ref in (refs if isinstance(refs, list) else [refs]) if (ident := ref_id(ref))]
            out.append(row)
        return out

    def _project_row(self, project):
        row = self._scalars(project, ("name", "count", "head", "fetchedAt", "error", "presenceOk", "presenceAt"))
        row["statuses"] = public_ontology({"statuses": project.get("statuses")})["statuses"]
        if "presence" in project:
            observed = project["presence"]
            if not isinstance(observed, list) or any(not isinstance(s, dict) for s in observed):
                row["presenceOk"] = False
            row["presence"] = self._sessions(observed)
        return row

    def graph_project(self, project, ontology=None):
        row = self._project_row(project)
        row["ontology"] = public_ontology(ontology or {})
        return row

    def export_policy_id(self):
        approved = {k: sorted(set(f for f in v if isinstance(f, str)))
                    for k, v in _EXPORT_FIELD_POLICY.items() if isinstance(v, list)}
        policy = {"version": 3, "adapter": type(self).__qualname__, "fields": approved}
        return hashlib.sha256(json.dumps(policy, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

    def redact_snapshot(self, snapshot):
        """Reapply the public schema to both fresh and pre-graph compatibility images."""
        snap = self._scalars(snapshot, ("version", "generatedAt", "me"))
        plug = snapshot.get("plug") or {}
        snap["plug"] = self._scalars(plug, ("url", "me", "incarnation", "revision", "defaultProject",
            "serverVersion", "authMode", "lastCheckAt", "lastOkAt", "error", "errorSince",
            "status", "historyPending", "bootId", "restored", "scopeMode", "contractGeneration", "assetBuild"))
        if isinstance(plug.get("errorDetails"), dict):
            code = str(plug.get("error") or "").partition(":")[0]
            snap["plug"]["errorDetails"] = _public_error_details(code, plug["errorDetails"])
        rejection = plug.get("lastSelectorRejection")
        if isinstance(rejection, dict):
            safe = self._scalars(rejection, ("mode", "code", "at"))
            if isinstance(rejection.get("details"), dict):
                safe["details"] = _public_error_details(safe.get("code"), rejection["details"])
            snap["plug"]["lastSelectorRejection"] = safe
        discovery = snapshot.get("discovery") or {}
        snap["discovery"] = self._scalars(discovery, ("lastSweepAt", "probed", "candidates", "remaining", "intervalSeconds"))
        if isinstance(discovery.get("running"), bool):
            snap["discovery"]["running"] = discovery["running"]
        if isinstance(discovery.get("sources"), list):
            snap["discovery"]["sources"] = [s for s in discovery["sources"] if isinstance(s, str)]
        snap["projects"] = [self._project_row(row) for row in snapshot.get("projects") or [] if isinstance(row, dict)]
        snap["items"] = [self._record_row(row) for row in snapshot.get("items") or [] if isinstance(row, dict)]
        snap["feed"] = [safe for ev in snapshot.get("feed") or [] if (safe := public_feed_event(ev)) is not None]
        return snap

    def read_command(self, scope, record_id):
        for part in (scope, record_id):
            if not isinstance(part, str) or not part.strip() or part.startswith("-"):
                return None
            if any(ord(c) < 32 or ord(c) == 127 for c in part):
                return None
        return ["plug", "--project", scope, "--json", "get", record_id]

    def keep_empty_scope(self, scope, hello):
        return scope == self.default_scope(hello)

    def _presence_fields(self, project, fresh):
        observed = project.get("presence")
        known = (fresh and project.get("presenceOk") is True and isinstance(observed, list)
                 and all(isinstance(session, dict) for session in observed))
        sessions = []
        if known:
            for session in observed:
                names = (session.get("displayName"), ref_id(session.get("principal")), session.get("sessionId"))
                title = next((value for value in names if isinstance(value, str) and value.strip()), "Unnamed session")
                refs = session.get("workingOn") or []
                if not isinstance(refs, list):
                    refs = [refs]
                working_on = [ident for ref in refs if isinstance(ident := ref_id(ref), str) and ident]
                sessions.append({"title": title, "workingOn": working_on})
        return {"presence": sessions, "presenceOk": known, "presenceAt": project.get("presenceAt")}

    def discover_scopes(self, store):
        """Probe legacy name candidates within the shared budget and cooldown."""
        with store.lock:
            generation = getattr(_read_context, "generation", store.contract_generation)
            if generation != store.contract_generation:
                return
        seeds, src = ontology_seeds(store)
        sources = ["server default project"] + ([f"ontology overlays ({src})"] if src else [])
        candidates = set(seeds)
        if DISCOVER_PASEO:
            names = paseo_names()
            if names is not None:
                candidates |= names
                sources.append("Paseo workspace names")
        now = time.time()
        with store.lock:
            todo = [n for n in candidates - store.known if now - store.negative.get(n, 0) > NEGATIVE_TTL]
            todo.sort(key=lambda n: (store.negative.get(n, 0), n))  # never-probed names first
        probed = 0
        for name in todo[:DISCOVERY_BUDGET]:
            if store.error or in_cooldown():
                break
            try:
                _, _, exists = head_probe(name)
            except PlugError as e:
                if generation != store.contract_generation:
                    return
                if e.retryable:
                    break
                with store.lock:
                    if generation == store.contract_generation:
                        store.negative[name] = time.time()
                continue
            probed += 1
            with store.lock:
                if generation != store.contract_generation:
                    return
                if exists:
                    store.known.add(name)
                    store.negative.pop(name, None)
                    log(f"discovered project {name}")
                else:
                    store.negative[name] = time.time()
            time.sleep(0.05)
        with store.lock:
            if generation != store.contract_generation:
                return
            store.known |= {s for s in seeds if s and s not in store.negative}
            for n in list(store.negative):
                if n not in candidates and now - store.negative[n] > NEGATIVE_TTL:
                    store.negative.pop(n)
            store.discovery.update({"sources": sources, "lastSweepAt": now_iso(), "probed": probed,
                                    "candidates": len(candidates), "remaining": max(0, len(todo) - probed),
                                    "intervalSeconds": DISCOVERY_SECONDS})

    def project_domain_graph(self, snapshot):
        """Add source-specific adapter declarations to the graph used by HTTP readers."""
        projects = {}
        for row in snapshot.get("projects") or []:
            if not isinstance(row, dict) or not isinstance(row.get("name"), str):
                continue
            project = self._project_row(row)
            if isinstance(row.get("ontology"), dict):
                project["ontology"] = public_ontology(row["ontology"])
            projects[row["name"]] = project
        record_types = {"Issue", "Gate"}
        items = []
        for item in snapshot.get("items") or []:
            if not isinstance(item, dict):
                continue
            if "readyEligible" not in item:
                scope = projects.get(item.get("project"), {})
                ontology = scope.get("ontology")
                record_type, status = item.get("type") or "issue", item.get("status")
                if ontology is not None:
                    ready = workflow_ready_eligible(ontology, record_type, status)
                else:
                    # Pre-graph Beads snapshots persisted lifecycle and category,
                    # but did not always persist type/workflow declarations.
                    spec = (scope.get("statuses") or {}).get(status) or {}
                    category = spec.get("category") or item.get("category")
                    ready = (record_type in ("issue", "gate") and item.get("cls") == "todo"
                             and category in (None, "active") and not spec.get("archived"))
                item = {**item, "readyEligible": ready}
            # Recheck approved fields even for legacy/imported projection inputs.
            native = {"type": item.get("type"), "fields": item.get("exportedFields"), "links": item.get("links")}
            row = self.graph_item(item, native, projects.get(item.get("project"), {}).get("ontology") or {})
            row["readCommand"] = self.read_command(row.get("project"), row.get("id"))
            items.append(row)
            record_types.add(_node_type(row).removeprefix("pl:"))

        feed = [clean for ev in snapshot.get("feed") or [] if (clean := public_feed_event(ev)) is not None]
        graph = legacy_domain_graph({**snapshot, "projects": list(projects.values()), "items": items, "feed": feed})
        plug = snapshot.get("plug") or {}
        fresh = plug.get("status") == "live" and not plug.get("restored")
        record = None
        edges_by_id = defaultdict(list)
        for node in graph["@graph"]:
            if node["@type"] == "pl:Project" and node.get("pl:legacy"):
                presence = self._presence_fields(projects[node["pl:name"]], fresh)
                node["pl:fields"].update(presence)
                node.update({"pl:" + key: value for key, value in presence.items()})
            if node["@type"] != "pl:Edge" or "pl:relation" not in node:
                record = node["@id"]
                continue
            # Each record is followed by its edges. A parent field emits an
            # incoming edge and must not consume the parent's declared link.
            origin = node.get("pl:source") or "parent"
            if not node["pl:derived"] and node["pl:from"]["@id"] == record:
                origin = "declared"
            edges_by_id[node["@id"]].append((origin, record, node))

        # A parent field and a parent's explicit link can describe the same
        # relationship at the same ordinal. Give the explicit link the old
        # URI and resolve collisions deterministically, without reordering
        # the graph or changing any unambiguous URI.
        for original_id, entries in edges_by_id.items():
            if len(entries) > 1:
                entries.sort(key=lambda e: (e[0] != "declared", e[0], e[1], json.dumps(e[2], sort_keys=True)))
                for ordinal, (_, _, node) in enumerate(entries[1:], 2):
                    node["@id"] = f"{original_id}/{ordinal}"

        for project in projects.values():
            for name in (project.get("ontology") or {}).get("types") or {}:
                record_types.add(_node_type({"type": name}).removeprefix("pl:"))

        for name in sorted(record_types | PROJECTION_FIELDS_BY_TYPE.keys()):
            fields = dict(RECORD_PROJECTION_FIELDS) if name in record_types else {}
            fields.update(PROJECTION_FIELDS_BY_TYPE.get(name, {}))
            graph["@graph"].append({
                "@id": f"urn:plug-console:projection:{name}", "@type": "pl:NodeType",
                "pl:name": name, "pl:source": "legacy.adapter", "pl:derived": True,
                "pl:fields": {field: {"pl:datatype": datatype} for field, datatype in fields.items()},
            })
        return graph


class CohortRelationships:
    """Join exact source assertions to targets read in one committed typed cohort."""

    def __init__(self, scopes, *, anonymous):
        self.anonymous = anonymous
        self.members = cohort_record_versions(scopes)
        self.admission = CohortAdmission(self.members)
        self.target_states = defaultdict(set)
        self.blocked = {}
        for image in scopes.values():
            statuses = (image.get("ontology") or {}).get("statuses") or {}
            for row in image.get("raw") or ():
                status = row.get("status") or (row.get("fields") or {}).get("status")
                declaration = statuses.get(status) or {}
                ident = row["id"]
                self.target_states[ident].add((declaration.get("category"), declaration.get("outcome")))
                self.blocked[ident] = ident in (image.get("blocked") or {}) and self.blocked.get(ident, True)

    def project(self, scope, item, graph_row, proof):
        ident = item["id"]
        links = [link for link in graph_row["links"]
                 if self.admission.allows(scope, link["from"], link["to"])]
        existing = {(e["from"], e["to"], e["kind"]) for e in links}
        proven = proof.get("localLinks") or ()
        for target, kind in proven:
            if self.admission.allows(scope, ident, target) and (ident, target, kind) not in existing:
                links.append({"from": ident, "to": target, "kind": kind, "targetKind": "local"})
        graph_row["links"] = item["links"] = links
        parent = proof.get("localParent")
        if item.get("parentExists") and self.admission.allows(scope, ident, parent):
            graph_row["parent"] = item["parent"] = parent
        hidden = item["blockedHidden"]
        if not hidden or "unresolvedBlockerRefs" not in proof:
            return
        # A scoped blocked row confirms the hidden count, but does not name
        # its causes. Direct reasons take precedence over an inherited parent.
        exclude = set(proof["unresolvedBlockerRefs"]) | set(item["blockedBy"])
        causes = {target for target, kind in proven
                  if kind in ("blocks", "conditional-blocks") and target not in exclude
                  and target not in self.members[scope] and self.admission.allows(scope, ident, target)
                  and self.displayed_blocker(target, kind) is True}
        # An authenticated history read may omit denied direct links. Only
        # infer inheritance from their absence on the anonymous deployment.
        if (self.anonymous and hidden == 1 and not item["blockedBy"]
                and parent == item.get("parent") and self.blocked.get(parent)
                and parent not in self.members[scope] and self.admission.allows(scope, ident, parent)
                and proof.get("opaqueBlockerLink") is False
                and all(self.displayed_blocker(target, kind) is False
                        for target, kind in proven if kind in BLOCKER_LINK_KINDS)):
            causes.add(parent)
        if causes and len(causes) <= hidden:
            # Plug orders branch-zero blocker refs by their native ID before scope filtering.
            graph_row["blockedBy"] = item["blockedBy"] = sorted([*item["blockedBy"], *causes])
            graph_row["blockedHidden"] = item["blockedHidden"] = hidden - len(causes)

    def displayed_blocker(self, target, kind):
        """True or false only when every admitted status gives the same answer."""
        decisions = set()
        for category, outcome in self.target_states.get(target, ()):
            if category not in CATEGORY_CLASS:
                return None
            if kind == "conditional-blocks":
                decisions.add(not (category == "completed" and outcome == "failure"))
            else:
                decisions.add(category not in ("done", "completed", "canceled"))
        return decisions.pop() if len(decisions) == 1 else None


class TypedPlugAdapter(LegacyPlugAdapter):
    """Use typed selectors and project only facts supported by the queried scope."""

    import graph as _graph

    mode = "typed"
    _required_scope = {"history.query", "bead.blocked", "ontology.get", "presence.list"}

    def scoped_params(self, method, params, scope):
        if method in ("server.hello", "node.capabilities"):
            return {}
        params = dict(params or {})
        params.pop("project", None)
        meta = dict(params.pop("_meta", None) or {})
        meta.pop("project", None)
        meta.pop("scope", None)
        if scope is not None:
            selector = self._graph.scope_selector(scope)
            if selector is None:
                raise PlugError("invalid_params", "invalid typed scope key")
            meta["scope"] = selector
        elif method in self._required_scope:
            if method != "ontology.get" or getattr(_read_context, "inventory_probe", False) is not True:
                raise PlugError("scope_selector_required", "a typed scope key is required")
            # The inventory probe needs the actual server's default decision.
            return {}
        if meta:
            params["_meta"] = meta
        return params

    def default_scope(self, hello):
        scope = hello.get("defaultScope")
        if not isinstance(scope, dict) or set(scope) != {"type", "id"}:
            return None
        selector, ident = scope["type"], scope["id"]
        if isinstance(selector, str) and isinstance(ident, str):
            key = f"{selector}/{ident}"
            if self._graph.scope_selector(key) == scope:
                return key
        return None

    def scope_uri(self, scope):
        selector = self._graph.scope_selector(scope)
        return self._graph.typed_record_uri(selector["id"]) if selector else None

    def record_uri(self, raw, scope):
        return self._graph.typed_record_uri(raw.get("id"))

    def record_scope(self, raw, scope):
        return scope

    def record_core(self, raw, scope):
        core = super().record_core(raw, scope)
        parent = core["parent"]
        if isinstance(parent, dict) and (parent.get("exists") is True or parent.get("branch", 0) not in (0, "0")):
            core["parent"] = None
        core["scope"] = scope
        return core

    def read_command(self, scope, record_id):
        if not self._graph.typed_record_uri(record_id) or not self._graph.scope_selector(scope):
            return None
        if "://" in record_id or record_id.lstrip().startswith("{"):
            # The CLI otherwise interprets these spellings as addresses.
            record_id = json.dumps({"id": record_id}, ensure_ascii=False, separators=(",", ":"))
        # A dash-prefixed immutable ID must remain a positional argument.
        arguments = ["--", record_id] if record_id.startswith("-") else [record_id]
        return ["plug", "--scope", scope, "--json", "get", *arguments]

    def keep_empty_scope(self, scope, hello):
        return self._graph.scope_selector(scope) is not None

    def _safe_value(self, value, datatype=None):
        if datatype == "node_ref" or (datatype is None and isinstance(value, dict)):
            if isinstance(value, dict) and "id" not in value:
                uri = value.get("@id")
                if isinstance(uri, str) and uri.startswith(("plug:///", "urn:plug-console:typed:record:")):
                    return {"@id": uri}
                return None
            if isinstance(value, dict) and value.get("branch", 0) not in (0, "0"):
                return None
            uri = self._graph.typed_record_uri(ref_id(value))
            return {"@id": uri} if uri else None
        return super()._safe_value(value, datatype)

    def _typed_links(self, links, record_id, ontology, local_by_origin):
        kinds = ontology.get("edge_kinds") or {}
        if not isinstance(kinds, dict):
            kinds = {}
        selected = []
        for link in links if isinstance(links, list) else []:
            key = typed_link_identity(link, record_id)
            if key is None or not typed_link_may_be_local(link):
                continue
            origin, target, kind = key
            if (link.get("targetKind") != "local" and link.get("external") is not False
                    and (target, kind) not in local_by_origin.get(origin, ())):
                continue
            properties = {}
            declaration = kinds.get(kind)
            declarations = declaration.get("properties") if isinstance(declaration, dict) else None
            values = link.get("properties")
            if isinstance(values, dict) and isinstance(declarations, dict):
                for key, value in values.items():
                    spec = declarations.get(key)
                    datatype = spec.get("type") if isinstance(spec, dict) else None
                    if not isinstance(datatype, str) or datatype not in EXPORT_DATATYPES or datatype == "node_ref":
                        continue
                    safe = self._safe_value(value, datatype)
                    if safe is not None and (datatype != "enum" or safe in (spec.get("values") or ())):
                        properties[key] = safe
            selected.append({"from": origin, "to": target, "kind": kind, "targetKind": "local",
                             "properties": properties})
        return selected

    def _record_row(self, item):
        row = super()._record_row({**item, "links": []})
        row["recordId"] = self.record_uri(row, row.get("project"))
        if item.get("parentExists") is True:
            row["parentExists"] = True
        hidden = row.get("blockedHidden")
        row["blockedHidden"] = hidden if type(hidden) is int and hidden >= 0 else 0
        row["blockedBy"] = list(dict.fromkeys(row.get("blockedBy") or []))
        return row

    def graph_item(self, item, native=None, ontology=None, *, local_by_origin=None):
        ontology = ontology or {}
        row = super().graph_item(item, native, ontology)
        raw = native if isinstance(native, dict) else item
        row["links"] = self._typed_links(raw.get("links"), row.get("id"), ontology, local_by_origin or {})
        parent = raw.get("parent")
        if isinstance(parent, dict):
            if parent.get("exists") is True:
                row["parentExists"] = True
                row["parent"] = None
            elif parent.get("branch", 0) not in (0, "0"):
                row["parent"] = None
        return row

    def _project_row(self, project):
        row = super()._project_row(project)
        if isinstance(project.get("displayName"), str) and project["displayName"]:
            row["displayName"] = project["displayName"]
        aliases = project.get("aliases")
        if isinstance(aliases, list):
            row["aliases"] = sorted({name for name in aliases if isinstance(name, str) and name})
        return row

    def _projects(self, snapshot, *, graph):
        rows, keys_by_uri = {}, defaultdict(set)
        for project in snapshot.get("projects") or []:
            if not isinstance(project, dict):
                continue
            key = project.get("name")
            uri = self.scope_uri(key)
            if not uri:
                continue
            rows[key] = self.graph_project(project, project.get("ontology")) if graph else self._project_row(project)
            keys_by_uri[uri].add(key)
        # Stock scope selectors bind a single native type to a target ID.
        # Conflicting cached keys cannot authorize a canonical graph node.
        return {key: row for key, row in rows.items() if len(keys_by_uri[self.scope_uri(key)]) == 1}

    def _members(self, snapshot, projects):
        members = {scope: set() for scope in projects}
        for item in snapshot.get("items") or []:
            if isinstance(item, dict) and isinstance(scope := item.get("project"), str) and scope in projects:
                ident = item.get("id")
                if self.record_uri(item, scope):
                    members[scope].add(ident)
        return members

    def _scoped_feed(self, snapshot, members):
        feed = []
        admission = self._graph.CohortAdmission(members)
        member_uris = {scope: {self._graph.typed_record_uri(ident) for ident in records}
                       for scope, records in members.items()}
        for event in snapshot.get("feed") or []:
            safe = public_feed_event(event)
            if safe is None:
                continue
            ident = safe.get("id")
            if not isinstance(ident, str):
                continue
            keys = event.get("scopeKeys")
            if not isinstance(keys, list):
                keys = [safe.get("project")]
            target = safe.get("to")
            if safe["kind"] == "link" and (not isinstance(target, str) or not target):
                continue
            scopes = sorted({key for key in keys if isinstance(key, str) and ident in members.get(key, ())
                             and (safe["kind"] != "link" or admission.allows(key, ident, target))})
            if not scopes:
                continue
            for field in ("from", "to"):
                value = safe.get(field)
                if safe.get("field") == "parent" and value and not all(value in members[key] for key in scopes):
                    safe[field] = None
                if isinstance(value, dict) and not all(value.get("@id") in member_uris[key] for key in scopes):
                    safe[field] = None
            uris = [self.scope_uri(key) for key in scopes]
            safe.update({"project": scopes[0], "scopeKeys": scopes, "scopeNode": uris[0],
                         "scopeNodes": uris, "nodeId": self._graph.typed_record_uri(ident)})
            feed.append(safe)
        return feed

    def _scope_presence(self, row, records, snapshot, *, graph=False):
        plug = snapshot.get("plug") or {}
        generated = parse_time(snapshot.get("generatedAt"))
        recent = generated is None or presence_sample_recent(row.get("presenceAt"), generated)
        # Admission and contract fences remove the affected rows before projection.
        row["presenceOk"] = (not plug.get("restored") and recent
                             and row.get("presenceOk") is True and isinstance(row.get("presence"), list))
        if not row["presenceOk"]:
            row["presence"] = []
            return
        target = self._graph.scope_selector(row["name"])["id"]
        sessions = row.get("presence") or []
        for session in sessions:
            observed = []
            for ref in session["workingOn"]:
                resource, _, ident = ref.partition("/")
                if resource == "bead" and (ident == target or ident in records):
                    observed.append(self._graph.typed_record_uri(ident) if graph else ref)
            session["workingOn"] = observed
        if graph:
            display = []
            for session in sessions:
                title = (session.get("displayName") or ref_id(session.get("principal"))
                         or session.get("sessionId") or "Unnamed session")
                display.append({"title": title, "workingOn": session["workingOn"],
                                **self._scalars(session, ("sessionId",))})
            row["presence"] = display

    def redact_snapshot(self, snapshot):
        snap = super().redact_snapshot({**snapshot, "items": [], "projects": [], "feed": []})
        plug = snapshot.get("plug") or {}
        snap["plug"].pop("defaultProject", None)
        if plug.get("scopeMigrationPinNotice") in ("missing", "incarnation_mismatch"):
            snap["plug"]["scopeMigrationPinNotice"] = plug["scopeMigrationPinNotice"]
        if plug.get("refreshing") is True and not plug.get("restored"):
            snap["plug"]["refreshing"] = True
        if (default := self.default_scope(plug)) is not None:
            snap["plug"]["defaultScope"] = self._graph.scope_selector(default)
        projects = self._projects(snapshot, graph=False)
        members = self._members(snapshot, projects)
        admission = self._graph.CohortAdmission(members)
        for key, row in projects.items():
            self._scope_presence(row, members[key], snapshot)
        for item in snapshot.get("items") or []:
            if not isinstance(item, dict) or not isinstance(scope := item.get("project"), str):
                continue
            if not isinstance(ident := item.get("id"), str) or ident not in members.get(scope, ()):
                continue
            row = self._record_row(item)
            if row.get("parent") and not admission.allows(scope, ident, row["parent"]):
                row["parentExists"] = True
                row["parent"] = None
            disclosed = [key for key in row["blockedBy"] if admission.allows(scope, ident, key)]
            row["blockedHidden"] += len(row["blockedBy"]) - len(disclosed)
            row["blockedBy"] = disclosed
            # Keep endpoint direction and locality for a cached snapshot's next projection.
            row["links"] = [{key: link[key] for key in ("from", "to", "kind", "targetKind")}
                            for link in self._typed_links(item.get("links"), ident, {}, {})
                            if admission.allows(scope, link["from"], link["to"])]
            snap["items"].append(row)
        snap["projects"] = list(projects.values())
        snap["feed"] = self._scoped_feed(snapshot, members)
        return snap

    def project_domain_graph(self, snapshot):
        projects = self._projects(snapshot, graph=True)
        members = self._members(snapshot, projects)
        for key, row in projects.items():
            self._scope_presence(row, members[key], snapshot, graph=True)
        record_types = {"Issue", "Gate"}
        items = []
        for item in snapshot.get("items") or []:
            if not isinstance(item, dict) or not isinstance(scope := item.get("project"), str):
                continue
            if not isinstance(ident := item.get("id"), str) or ident not in members.get(scope, ()):
                continue
            ontology = projects[scope]["ontology"]
            if "readyEligible" not in item:
                ready = workflow_ready_eligible(ontology, item.get("type") or "issue", item.get("status"))
                item = {**item, "readyEligible": ready}
            native = {"type": item.get("type"), "fields": item.get("exportedFields"),
                      "links": item.get("links"), "parent": item.get("parent")}
            row = self.graph_item(item, native, ontology)
            row["readCommand"] = self.read_command(scope, ident)
            items.append(row)
            record_types.add(_node_type(row).removeprefix("pl:"))
        graph = self._graph.typed_domain_graph({**snapshot, "projects": list(projects.values()), "items": items,
                                                "feed": self._scoped_feed(snapshot, members)})
        for project in projects.values():
            for name in project["ontology"]["types"]:
                record_types.add(_node_type({"type": name}).removeprefix("pl:"))
        for name in sorted(record_types | PROJECTION_FIELDS_BY_TYPE.keys()):
            fields = dict(RECORD_PROJECTION_FIELDS) if name in record_types else {}
            fields.update(PROJECTION_FIELDS_BY_TYPE.get(name, {}))
            graph["@graph"].append({
                "@id": f"urn:plug-console:projection:{name}", "@type": "pl:NodeType",
                "pl:name": name, "pl:source": "typed.adapter", "pl:derived": True,
                "pl:fields": {field: {"pl:datatype": datatype} for field, datatype in fields.items()},
            })
        return graph


adapter = LegacyPlugAdapter()


def project_domain_graph(snapshot):
    return adapter.project_domain_graph(snapshot)


# --------------------------------------------------------------------------
# Store
# --------------------------------------------------------------------------

def load_scope_migration_pin():
    """Read the operator-verified cutover address from startup configuration."""
    value = os.environ.get("PLUG_CONSOLE_SCOPE_MIGRATION_PIN")
    if value is None:
        return None
    message = "PLUG_CONSOLE_SCOPE_MIGRATION_PIN must be a JSON object with an incarnation and a positive uint64 revision"
    try:
        pin = json.loads(value)
    except ValueError:
        raise ValueError(message) from None
    if not isinstance(pin, dict) or pin.keys() != {"incarnation", "revision"}:
        raise ValueError(message)
    incarnation, revision = pin["incarnation"], pin["revision"]
    if (not isinstance(incarnation, str) or not incarnation or incarnation.strip() != incarnation
            or type(revision) is not int or not 0 < revision < (1 << 64)):
        raise ValueError(message)
    return incarnation, revision


def mapped_feed_event(event, scope, pin, index):
    mapped = {**event, "project": scope, "revision": pin, "_legacyReplayOrder": index}
    mapped.pop("_sourceRevision", None)
    mapped.pop("_previousRevision", None)
    return mapped


class FeedReplay:
    """Pending proofs belonging to the first qualified typed cohort."""

    def __init__(self, generation, hello, roster, aliases, pin, unversioned, pending):
        self.generation = generation
        self.authority = {key: hello.get(key) for key in TYPED_AUTHORITY_KEYS}
        self.roster = sorted(roster)
        self.aliases = dict(aliases)
        self.pin = pin
        self.unversioned = unversioned
        self.pending = pending
        self.retries = {}
        self.versions = {}

    def matches(self, cache, as_of):
        return (self.generation == cache.contract_generation
                and self.authority["incarnation"] == as_of["incarnation"]
                and same_typed_authority(self.authority, cache.hello)
                and self.roster == sorted(cache.known) and self.aliases == cache.aliases
                and self.pin <= as_of["revision"])

    def journal(self):
        return {"generation": self.generation, "authority": self.authority, "roster": self.roster,
                "aliases": self.aliases, "pin": self.pin, "unversioned": self.unversioned,
                "pending": [[index, work] for index, work in self.pending.items()]}

    @classmethod
    def restore(cls, saved, generation, hello):
        if (not isinstance(saved, dict) or type(saved.get("generation")) is not int
                or saved["generation"] != generation or not isinstance(saved.get("authority"), dict)
                or not same_typed_authority(saved["authority"], hello)
                or not isinstance(saved.get("roster"), list)
                or not all(isinstance(scope, str) for scope in saved["roster"])
                or not isinstance(saved.get("aliases"), dict)
                or type(saved.get("pin")) is not int or saved["pin"] < 0
                or type(saved.get("unversioned")) is not bool or not isinstance(saved.get("pending"), list)):
            return None
        pending = {}
        for pair in saved["pending"][:5000]:
            if not isinstance(pair, list) or len(pair) != 2:
                continue
            index, work = pair
            if (type(index) is not int or index < 0 or not isinstance(work, dict)
                    or type(work.get("limit")) is not int or not 0 <= work["limit"] <= saved["pin"]
                    or not isinstance(work.get("scope"), str) or not isinstance(work.get("event"), dict)):
                continue
            event, reopen = work["event"], work.get("reopen")
            if (not isinstance(event.get("id"), str) or not isinstance(event.get("project"), str)
                    or saved["aliases"].get(event["project"]) != work["scope"]
                    or (reopen is not None and (not isinstance(reopen, dict)
                        or type(reopen.get("index")) is not int or reopen["index"] <= index
                        or type(reopen.get("revision")) is not int
                        or not 0 < reopen["revision"] == work["limit"]))):
                continue
            pending[index] = {**work, "reopen": reopen}
        if pending:
            return cls(generation, hello, saved["roster"], saved["aliases"],
                       saved["pin"], saved["unversioned"], pending)

    def remove(self, index):
        self.pending.pop(index, None)
        self.retries.pop(index, None)

    def next(self):
        now = time.monotonic()
        for index, work in self.pending.items():
            reopen = work["reopen"]
            if self.retries.get(index, (0, 0))[1] <= now and (not reopen or reopen["index"] not in self.pending):
                return index, work
        return None

    def read(self, scope, ident, at, *, floor_ceiling=None):
        key = (scope, ident, at, floor_ceiling)
        if key in self.versions:
            return self.versions[key]
        result, read_pin = retained_history_version(self.generation, scope, ident, self.authority["incarnation"],
                                                   at, floor_ceiling=floor_ceiling)
        if not isinstance(result, dict):
            return None, None
        ref, pin, body = result.get("ref"), result.get("revision"), result.get("body")
        if (not isinstance(ref, dict) or ref.get("id") != ident or ref.get("branch", 0) != 0
                or type(pin) is not int or not 0 <= pin <= read_pin
                or not isinstance(body, dict) or body.get("id", ident) != ident
                or body.get("revision", pin) != pin or result.get("deleted")):
            return None, None
        image = pin, {**body, "id": ident, "revision": pin}
        if len(self.versions) >= 256:
            self.versions.pop(next(iter(self.versions)))
        self.versions[key] = image
        return image


def cohort_record_versions(projects):
    return {scope: {row["id"]: row["revision"] for row in image.get("raw") or []}
            for scope, image in projects.items()}


def restore_link_transitions(saved, generation, hello):
    """Restore detached poll comparisons through the typed journal handoff."""
    if (not isinstance(saved, dict) or saved.get("generation") != generation
            or not isinstance(saved.get("authority"), dict)
            or not same_typed_authority(saved["authority"], hello)
            or not isinstance(saved.get("batches"), list)):
        return []
    batches = []
    remaining = LINK_TRANSITION_LIMIT
    for batch in reversed(saved["batches"][-LINK_TRANSITION_BATCH_LIMIT:]):
        if not isinstance(batch, dict) or parse_time(batch.get("time")) is None:
            continue
        before, after = batch.get("before"), batch.get("after")
        if type(before) is not int or type(after) is not int or not 0 <= before < after:
            continue
        old, new, records = batch.get("oldMembers"), batch.get("newMembers"), batch.get("records")
        if not (isinstance(records, list) and all(
                isinstance(cohort, dict) and all(
                    isinstance(ids, list) and all(isinstance(ident, str) for ident in ids)
                    for ids in cohort.values()) for cohort in (old, new))):
            continue
        old, new = ({scope: set(ids) for scope, ids in cohort.items()} for cohort in (old, new))
        valid = [record for record in records[-remaining:] if isinstance(record, list) and len(record) == 4
                 and all(isinstance(value, str) for value in record[:2])
                 and all(type(value) is int for value in record[2:])
                 and 0 <= record[2] <= before < record[3] <= after
                 and record[1] in old.get(record[0], ()) and record[1] in new.get(record[0], ())]
        if valid:
            batches.append({"time": batch["time"], "before": before, "after": after,
                            "oldMembers": batch["oldMembers"], "newMembers": batch["newMembers"], "records": valid})
            remaining -= len(valid)
            if remaining == 0:
                break
    return list(reversed(batches))


class Store:
    def __init__(self):
        self.scope_migration_pin = load_scope_migration_pin()
        self.lock = threading.RLock()
        self.cond = threading.Condition(self.lock)
        self.publication_lock = threading.RLock()
        contract = load_scope_contract()
        self.disk_mode = contract.get("mode", "legacy") if contract is not None else "resetting"
        self.contract_generation = (contract or {}).get("generation", 0)
        self.cleanup_pending = False
        self._credential_identity = _UNOBSERVED_CREDENTIAL
        self._authority_needs_handshake = False
        self.contract_mode = None
        self.hold_restored = False
        self.inventory = {}
        self.aliases = {}
        self.inventory_at = 0
        self.ontology_reports = {}
        self.inventory_ontology_progress = {}
        self.cohort_ontology_progress = {}
        self.feed_to_map = None
        self.error_details = {}
        self.selector_rejection = None
        self.hello = {}
        self.incarnation = None
        self.global_rev = None
        self.last_check_at = None
        self.last_ok_at = None
        self.error = None
        self.error_since = None
        self._typed_poll_publication = None
        persisted = load_json("projects.json", {})
        self.known = set(persisted.get("known", []))
        self.negative = dict(persisted.get("negative", {}))  # name -> epoch of last empty probe
        self.discovery = {"sources": persisted.get("sources", []), "lastSweepAt": persisted.get("lastSweepAt"),
                          "probed": 0, "running": False, "intervalSeconds": DISCOVERY_SECONDS}
        self.projects = {}
        hist = load_json("history.json", {})
        self.hist_incarnation = hist.get("incarnation")
        self.hist = {k: v for k, v in (hist.get("entries") or {}).items() if v.get("v") == HIST_FORMAT} if self.hist_incarnation else {}
        self.hist_dirty = False
        self.link_proofs_changed = False
        self.hist_queue = {}  # record or scoped proof key -> (revision, project, incarnation)
        self.hist_retries = {}
        self.hist_transition_pins = {}  # (scope, record, version) -> observed cohort pin
        obs = load_json("observed.json", {})
        obs = obs if isinstance(obs, dict) else {}
        self.observed_dirty = False
        self.observed_incarnation = obs.get("incarnation")
        self.observed_source = obs.get("source")
        self.feed_replay = None
        self.saved_feed_replay = obs.get("replay")
        self.link_transitions = []
        self.saved_link_transitions = obs.get("linkTransitions")
        self.observed = self.journal_changes(obs) if self.observed_incarnation else []
        handoff = obs.get("handoff")
        self.observation_handoff = None
        if (contract is not None and isinstance(handoff, dict)
                and type(handoff.get("generation")) is int
                and handoff["generation"] in (self.contract_generation, self.contract_generation + 1)
                and isinstance(handoff.get("incarnation"), str)
                and (handoff.get("mode") == "typed" and isinstance(handoff.get("authority"), dict)
                     and type(handoff.get("sourceGeneration")) is int
                     or handoff.get("mode") == "legacy" and type(handoff.get("publishedPin")) is int
                     and (handoff.get("sourcePin") is None or type(handoff["sourcePin"]) is int))):
            self.observation_handoff = {**handoff, "changes": self.journal_changes(handoff)}
        self.version = 0
        self.status_version = 0
        self._withdraw_publication()
        self.rebuild_pending = False
        self.lease_cache = {}  # (inc, id, rev) -> (fetched epoch, lease)
        self.loaded_once = False
        self.last_persist = 0.0
        self.persisted_snapshot, self.persisted_projection = load_publication()
        cached_plug = (self.persisted_snapshot or {}).get("plug", {})
        cached_mode = cached_plug.get("scopeMode")
        credentialed = (cached_plug.get("authMode") not in (None, "anonymous")
                        or os.environ.get("PLUG_CONSOLE_PLUG_TOKEN_FILE"))
        if (self.observation_handoff or self.disk_mode not in ("legacy", "typed") or credentialed
                or (cached_mode in ("legacy", "typed") and cached_mode != self.disk_mode)):
            self.retire_contract(handoff=None if credentialed else self.observation_handoff)

    @staticmethod
    def journal_changes(journal):
        changes = journal.get("changes")
        if not isinstance(changes, list):
            return []
        return [event for event in changes if isinstance(event, dict)
                and isinstance(event.get("id"), str) and isinstance(event.get("project"), str)]

    def can_restore_unconfirmed_legacy(self):
        if (SCOPE_MODE != "legacy" or self.disk_mode != "legacy"
                or self._authority_needs_handshake or self._credential_identity is not None):
            return False
        try:
            upstream = urlparse(PLUG_URL)
            host = upstream.hostname
            address = ipaddress.ip_address(host)
            literal = f"[{host}]" if address.version == 6 else host
            port = upstream.port
            authority = f"{literal}:{port}" if port is not None else literal
        except ValueError:
            return False
        if (not address.is_loopback or "%" in host or upstream.netloc.lower() != authority
                or upstream.scheme not in ("http", "https")):
            return False
        snapshot = self.persisted_snapshot or {}
        plug = snapshot.get("plug", {})
        revision = plug.get("revision")
        generation = plug.get("contractGeneration", 0)
        base_url = f"{upstream.scheme}://{upstream.netloc}"
        # Older snapshots save the base URL. Only the stock RPC path can
        # be recovered unambiguously from that image.
        return (PLUG_URL == base_url + "/rpc/v1"
                and plug.get("url") == base_url
                and plug.get("authMode") == "anonymous"
                and plug.get("scopeMode", "legacy") == "legacy"
                and type(generation) is int and generation == self.contract_generation
                and plug.get("status") == "live"
                and all(isinstance(plug.get(key), str) and plug[key].strip()
                        for key in ("incarnation", "defaultProject"))
                and parse_time(plug.get("lastOkAt")) is not None
                and isinstance(snapshot.get("discovery", {}), dict)
                and type(revision) is int and revision >= 0
                and all(isinstance(snapshot.get(key), list) for key in ("items", "projects", "feed")))

    def restorable_snapshot(self):
        if not self.loaded_once and not self.hold_restored:
            return self.persisted_snapshot
        return None

    def fence_admission(self, error, *, scope=None):
        """Withdraw an authority's data under publication_lock and lock."""
        if scope is None:
            self._authority_needs_handshake = True
            self.selector_rejection = None
            self.retire_contract(error=error)
            return
        self._withdraw_publication()
        self.contract_generation += 1
        self.persisted_snapshot = self.persisted_projection = None
        self.feed_to_map = self.feed_replay = self.saved_feed_replay = None
        self.link_transitions.clear()
        self.hist_transition_pins.clear()
        self.saved_link_transitions = None
        self.hist_retries.clear()
        self.inventory_at = -math.inf
        self.last_persist = 0
        self.inventory.pop(scope, None)
        self.ontology_reports = {}
        self.inventory_ontology_progress = {}
        self.cohort_ontology_progress = {}
        self.aliases = {name: key for name, key in self.aliases.items() if key != scope}
        self.known.discard(scope)
        self.projects.pop(scope, None)
        prefix = "[" + json.dumps(scope) + ","
        self.hist = {key: entry for key, entry in self.hist.items() if not key.startswith(prefix)}
        self.hist_queue = {key: job for key, job in self.hist_queue.items() if job[1] != scope}
        self.lease_cache = {key: lease for key, lease in self.lease_cache.items() if key[1] != scope}
        self.observed = [event for event in self.observed if event.get("project") != scope]
        self.hist_dirty = self.observed_dirty = True
        self.error = str(error)
        self.error_details = error.details
        self.error_since = now_iso()
        self.persist_scope_generation()
        try:
            self.rebuild()
        except Exception:
            # Revocation still takes effect if a remaining row fails to project.
            snap = {"version": self.version + 1, "plug": self.plug_status(building=True),
                    "items": [], "projects": [], "feed": []}
            self._swap_publication(snap, {"@context": {}, "@graph": [], "pl:version": snap["version"]})
            log("could not rebuild the publication after a Plug admission change")
        self.bump_status()

    def persist_scope_generation(self):
        try:
            with _persist_lock:
                write_scope_contract("typed", self.contract_generation)
        except OSError as error:
            log(f"could not persist scope retirement: {error}")
            failure = PlugError("scope_state_unavailable", "unable to persist the authorized scope inventory", True)
            self.retire_contract(error=failure)
            raise failure from None

    def retire_contract(self, *, handoff=None, error=None):
        """Fence readers and swap in an empty pair before touching disk.

        Call under publication_lock and lock on a running store. Keep the
        store down until a handshake can finish the durable retirement.
        """
        self.feed_to_map = self.feed_replay = self.saved_feed_replay = None
        self.link_transitions.clear()
        self.hist_transition_pins.clear()
        self.saved_link_transitions = None
        self.contract_generation += 1
        self.observation_handoff = {**handoff, "generation": self.contract_generation} if handoff else None
        self.contract_mode = None
        self.disk_mode = "resetting"
        self.cleanup_pending = self.hold_restored = True
        self.hello = {}
        self.inventory.clear()
        self.aliases.clear()
        self.inventory_at = 0
        self.ontology_reports = {}
        self.inventory_ontology_progress = {}
        self.cohort_ontology_progress = {}
        self.known.clear()
        self.negative.clear()
        self.projects.clear()
        self.hist.clear()
        self.hist_queue.clear()
        self.hist_retries.clear()
        self.lease_cache.clear()
        self.observed = []
        self.observed_source = None
        self.hist_dirty = self.observed_dirty = False
        self.discovery = {"sources": [], "lastSweepAt": None, "probed": 0,
                          "running": False, "intervalSeconds": DISCOVERY_SECONDS}
        self.persisted_snapshot = self.persisted_projection = None
        self.global_rev = self.last_ok_at = None
        self.incarnation = self.hist_incarnation = self.observed_incarnation = None
        self.loaded_once = False
        self.last_persist = 0
        self.error = str(error) if error else "scope contract changed; reconnecting"
        self.error_details = error.details if error else {}
        self.error_since = now_iso()
        self._withdraw_publication()
        self.rebuild()
        self.bump_status()

    def finish_retirement(self):
        """Retry interrupted cleanup under publication_lock, with readers free."""
        if not self.cleanup_pending:
            return
        try:
            with _persist_lock:
                # Save the journal and its source pin before removing the
                # snapshot that proves the pin. A restart can see the handoff
                # on either side of the resetting marker's atomic replacement.
                handoff = self.observation_handoff
                if handoff:
                    _write("observed.json", json_bytes({"handoff": handoff}), durable=True)
                    sync_state_directory()
                write_scope_contract("resetting", self.contract_generation)
                names = ("last-snapshot.json", "projects.json", "history.json")
                if not handoff:
                    names += ("observed.json",)
                for name in names:
                    try:
                        os.unlink(os.path.join(STATE, name))
                    except FileNotFoundError:
                        pass
                prune_projections()
                sync_state_directory()
        except OSError as error:
            log(f"could not retire Plug state: {error}")
            raise PlugError("scope_state_unavailable", "unable to retire the previous Plug publication", True) from None
        self.cleanup_pending = False

    # -- incarnation ------------------------------------------------------
    def set_incarnation(self, inc):
        # Order rollover against both publication and the successful disk save.
        # Pollers call this outside self.lock so readers stay independent.
        with self.publication_lock:
            with self.lock:
                if not inc or inc == self.incarnation:
                    return
                previous = self.incarnation
                cached_inc = (self.persisted_snapshot or {}).get("plug", {}).get("incarnation")
                retire = (previous is not None and previous != inc) or (cached_inc is not None and cached_inc != inc)
                if retire:
                    log("incarnation changed; dropping caches")
                    self.projects.clear()
                    self.global_rev = None
                    self.loaded_once = False
                    self.last_persist = 0.0
                    self.persisted_snapshot = self.persisted_projection = None
                self.incarnation = inc
                self.hist_queue.clear()
                self.hist_retries.clear()
                self.lease_cache.clear()
                if self.hist_incarnation != inc:
                    self.hist = {}
                    self.hist_incarnation = inc
                    self.hist_dirty = True
                if self.observed_incarnation != inc:
                    self.feed_replay = None
                    self.link_transitions.clear()
                    self.hist_transition_pins.clear()
                    self.observed = []
                    self.observed_source = None
                    self.observed_dirty = False
                    self.observed_incarnation = inc
                refresh = not self.loaded_once and self.version
            if retire:
                with _persist_lock:
                    try:
                        os.unlink(os.path.join(STATE, "last-snapshot.json"))
                    except FileNotFoundError:
                        pass
                    if os.path.isdir(STATE):
                        prune_projections()
            if refresh:
                self.rebuild()

    # -- normalisation ----------------------------------------------------
    def matches_scope_migration_pin(self, incarnation, revision):
        return self.scope_migration_pin == (incarnation, revision)

    def normalize(self, raw, project, ontology, blocked, *, history=None, incarnation=None):
        typed = typed_scope_mode()
        core = adapter.record_core(raw, project)
        f = raw.get("fields") or {}
        md = raw.get("metadata") or {}
        sf = source_fields(md)
        statuses = (ontology or {}).get("statuses") or {}
        status = raw.get("status") or f.get("status") or "open"
        record_type = raw.get("type") or f.get("type") or "issue"
        st = statuses.get(status) or {}
        cls = status_class(statuses, status)
        labels = raw.get("labels") or f.get("labels") or []
        links = [dict(to=target, kind=link.get("kind") or "related") for link in raw.get("links") or []
                 if isinstance(link, dict) and isinstance(link.get("kind", "related"), str)
                 and (not typed or link.get("targetKind") != "external")
                 and (target := ref_id(link.get("to")))]
        item_id = core.get("id")
        rev = raw.get("revision")
        if history is None:
            history, incarnation = self.hist, self.incarnation
        h = history.get(history_key(item_id, rev, project)) or {}
        if h.get("inc") != incarnation:
            h = {}
        created = raw.get("createdAt") or sf.get("created_at")
        comments = h.get("comments") or []
        if typed and h.get("scopeMigrationRewrite") is True and self.matches_scope_migration_pin(incarnation, rev):
            native_version = h.get("previousActivityTime")
        else:
            # An imported base's version time can be the import commit time.
            native_version = None if h.get("base") and sf else h.get("time")
        earliest = datetime.min.replace(tzinfo=timezone.utc)
        newest_comment = max(comments, key=lambda cm: parse_time(cm.get("time")) or earliest, default=None)
        last = latest(native_version, clean_str(sf.get("updated_at")), (newest_comment or {}).get("time"), created)
        source = "plug" if (not sf or (last and last == native_version)) else "imported"
        closed_at = (raw.get("closedAt") or h.get("closedAt") or clean_str(sf.get("closed_at"))) if cls in ("done", "canceled") else None
        b = blocked.get(item_id) if blocked else None
        last_comment = None
        if newest_comment is not None:
            last_comment = {"time": newest_comment.get("time"), "text": (newest_comment.get("body") or "")[:240],
                            "who": newest_comment.get("who")}
        item = {
            "id": item_id,
            "project": adapter.record_scope(raw, project),
            "type": record_type,
            "kind": clean_str(sf.get("issue_type")),
            "status": status,
            "category": st.get("category"),
            "cls": cls,
            "readyEligible": workflow_ready_eligible(ontology, record_type, status),
            "markedBlocked": status == "blocked" and st.get("category") in ("wip", "blocked"),
            "outcome": st.get("outcome"),
            "title": f.get("title") or core.get("name") or item_id,
            "name": core.get("name"), "slug": core.get("slug"),
            "description": f.get("description") or "",
            "priority": f.get("priority") if isinstance(f.get("priority"), int) else None,
            "labels": labels,
            "parent": ref_id(core.get("parent")),
            "links": links,
            "revision": rev,
            "createdAt": created,
            "lastActivity": last,
            "lastActivitySource": source,
            "closedAt": closed_at,
            "closeReason": h.get("closeReason") or clean_str(sf.get("close_reason")),
            "startedAt": h.get("startedAt") or clean_str(sf.get("started_at")),
            "dueAt": clean_str(sf.get("due_at")),
            "assignee": clean_str(raw.get("assignee")) or clean_str(f.get("assignee")) or clean_str(sf.get("assignee")),
            "owner": clean_str(sf.get("owner")),
            "template": bool(f.get("template")),
            "blockedBy": (b or {}).get("by", []),
            "blockedHidden": (b or {}).get("hidden", 0),
            "commentCount": len(comments) if h else None,
            "lastComment": last_comment,
            "historyLoaded": bool(h),
        }
        if typed:
            item["recordId"] = adapter.record_uri(raw, project)
            item["project"] = project  # Retained history images can still name a legacy project.
            if isinstance(parent := raw.get("parent"), dict) and parent.get("exists") is True:
                item["parentExists"] = True
        return item

    # -- feed --------------------------------------------------------------
    def legacy_feed_bridge(self):
        if (self.contract_mode or self.disk_mode) != "legacy" or not self.observed:
            return None
        source = (self.published_plug if self.contract_mode == "legacy"
                  else (self.persisted_snapshot or {}).get("plug")) or {}
        # A saved handoff can outlive the credential configuration.
        if (self._credential_identity not in (None, _UNOBSERVED_CREDENTIAL)
                or source.get("authMode") not in (None, "anonymous")
                or self.hello.get("authMode") not in (None, "anonymous")):
            return None
        incarnation = self.observed_incarnation
        if not incarnation:
            return None
        published_pin = source.get("revision")
        if (source.get("scopeMode", "legacy") != "legacy"
                or source.get("contractGeneration", 0) != self.contract_generation
                or source.get("incarnation") != incarnation
                or type(published_pin) is not int or published_pin < 0):
            published_pin = -1
        journal = self.observed_source
        source_pin = None if journal is None else published_pin
        if (isinstance(journal, dict) and journal.get("mode") == "legacy"
                and type(journal.get("generation")) is int
                and journal["generation"] == self.contract_generation
                and type(journal.get("revision")) is int and journal["revision"] >= 0):
            source_pin = max(published_pin, journal["revision"])
        if published_pin < 0 and (source_pin is None or source_pin < 0):
            return None
        return {"mode": "legacy", "incarnation": incarnation, "publishedPin": published_pin,
                "sourcePin": source_pin, "changes": self.observed}

    def qualify_observations(self, observations, staged, as_of, *, typed):
        """Qualify replay against one complete destination cohort without RPCs."""
        revision = as_of["revision"]
        if not typed:
            # Legacy native closures and removals historically have no revision.
            return [event for event in observations if event.get("revision") is None
                    or observation_within_pin(event, revision)]
        if not (observations or self.feed_to_map or self.feed_replay):
            return observations
        members = {scope: {item["id"]: item["revision"] for item in image["raw"]}
                   for scope, image in staged.items()}
        admission = TypedPlugAdapter._graph.CohortAdmission(members)
        bridge, self.feed_to_map = self.feed_to_map, None
        if (bridge and bridge["generation"] == self.contract_generation
                and bridge["incarnation"] == as_of["incarnation"]):
            trusted, self.feed_replay = self._plan_feed_replay(bridge, members, as_of, admission)
            observations = trusted + observations
            self.observed_dirty = True
        replay = self.feed_replay
        if replay:
            matches = replay.matches(self, as_of)
            if matches:
                for index, work in list(replay.pending.items()):
                    event, scope = work["event"], work["scope"]
                    if (work["limit"] > min(revision, members.get(scope, {}).get(event["id"], -1))
                            or (event.get("kind") == "link" and not feed_link_admitted(event, scope, admission))):
                        replay.remove(index)
                        self.observed_dirty = True
            if not matches or not replay.pending:
                self.feed_replay = None
                self.observed_dirty = True
        return [self.confirm_link_observation(event) for event in observations
                if observation_within_pin(event, revision)
                and observation_within_pin(event, members.get(event["project"], {}).get(event["id"], -1))
                and (event.get("kind") != "link" or feed_link_admitted(event, event["project"], admission))]

    def pending_link_version(self, event):
        if event.get("kind") != "link" or event.get("_linkProofIncarnation") == self.incarnation:
            return None
        version, revision, op = event.get("_linkRevision"), event.get("revision"), event.get("op")
        if type(version) is not int or type(revision) is not int or version < 0:
            return None
        if (op == "added" and version == revision) or (op == "removed" and version < revision):
            return version
        return None

    def confirm_link_observation(self, event, *, history=None):
        version = self.pending_link_version(event)
        if version is None:
            return event
        links = retained_local_links(self.hist if history is None else history,
                                     event["project"], event["id"], version, self.incarnation)
        if links is None:
            return event
        # Keep the proof in the observation after the version is pruned.
        return {**event, "_linkProofIncarnation": self.incarnation,
                "_localLink": [event.get("to"), event.get("linkKind")] in links}

    def transition_history_pins(self):
        # Consecutive comparisons can reuse a version. The later qualified pin
        # also permits reads when membership was established after that edit.
        return {(scope, ident, version): batch[side]
                for batch in self.link_transitions for scope, ident, before, after in batch["records"]
                for side, version in (("before", before), ("after", after))}

    def settle_link_transitions(self, members, pin):
        """Finish proved pairs against collection and current membership under the store lock."""
        if not self.link_transitions:
            return False
        inc = self.incarnation
        pins = self.transition_history_pins()
        cutoff = datetime.now(timezone.utc) - timedelta(days=FEED_DAYS)
        current = None
        scope_admission = TypedPlugAdapter._graph.CohortAdmission
        kept, resolved, rejected = [], {}, set()
        for batch in self.link_transitions:
            if batch["after"] > pin or parse_time(batch["time"]) < cutoff:
                continue
            previous_admission = admission = None
            waiting = []
            for scope, ident, before, after in batch["records"]:
                if members.get(scope, {}).get(ident, -1) < after:
                    continue
                unavailable = [version for version in (before, after)
                               if link_history_unavailable(self.hist, scope, ident, version, inc,
                                                           source_pin=pins[scope, ident, version])]
                if unavailable:
                    # Scope-local candidates can still use whichever exact version was retained.
                    rejected.update((scope, ident, after, version) for version in unavailable)
                    continue
                old = retained_local_links(self.hist, scope, ident, before, inc)
                new = retained_local_links(self.hist, scope, ident, after, inc)
                if old is None or new is None:
                    waiting.append([scope, ident, before, after])
                    continue
                if old == new:
                    resolved[scope, ident, after] = []
                    continue
                if previous_admission is None:
                    previous_admission = scope_admission(batch["oldMembers"])
                    admission = scope_admission(batch["newMembers"])
                if current is None:
                    current = scope_admission(members)
                base = {"time": batch["time"], "id": ident, "project": scope, "revision": after}
                events = self.diff_typed_links(base, {"revision": before}, {"revision": after},
                                               admission=admission, previous_admission=previous_admission,
                                               old_links=old, new_links=new)
                resolved[scope, ident, after] = [event for event in events
                                                 if feed_link_admitted(event, scope, current)]
            if waiting:
                kept.append({**batch, "records": waiting})
        if resolved or rejected:
            # Replace scope-local candidates for these occurrences with the complete delta.
            observations = []
            for event in self.observed:
                if event.get("kind") == "link":
                    occurrence = event["project"], event["id"], event.get("revision")
                    if occurrence in resolved or (*occurrence, self.pending_link_version(event)) in rejected:
                        continue
                observations.append(event)
            for events in resolved.values():
                observations.extend(events)
            observations = observations[-5000:]
            if observations != self.observed:
                self.observed = observations
                self.rebuild_pending = True
                self.observed_dirty = True
        if kept == self.link_transitions:
            return False
        self.link_transitions = kept
        self.observed_dirty = True
        return True

    def queue_link_history(self, staged):
        # A normal job follows the newest record. Keep the precise versions
        # needed by observed links as independent jobs when they are superseded.
        needed = {(event["project"], event["id"], version) for event in self.observed
                  if (version := self.pending_link_version(event)) is not None}
        pins = self.transition_history_pins()
        self.hist_transition_pins = pins
        needed.update(pins)
        for scope, image in staged.items():
            for row in image["raw"]:
                ident, revision = row["id"], row["revision"]
                entry = self.hist.get(history_key(ident, revision, scope))
                if not entry or entry.get("error") or entry.get("linkProofError"):
                    continue
                parent = row.get("parent")
                hidden_parent = isinstance(parent, dict) and parent.get("exists") is True
                hidden_blockers = ((image.get("blocked") or {}).get(ident) or {}).get("hidden")
                if ("ambiguousLinks" not in entry or (hidden_parent and "localParent" not in entry)
                        or (hidden_blockers and "opaqueBlockerLink" not in entry)):
                    self.hist_queue[history_job_key(ident, scope)] = (revision, scope, self.incarnation)

        # The same authorized point read can serve current history and proofs.
        needed = {(scope, ident, version): (version, scope, self.incarnation)
                  for scope, ident, version in sorted(needed)
                  if retained_local_links(self.hist, scope, ident, version, self.incarnation) is None
                  and not link_history_unavailable(self.hist, scope, ident, version, self.incarnation,
                                                   source_pin=pins.get((scope, ident, version)))}
        for key in list(self.hist_queue):
            if isinstance(key, tuple) and len(key) == 3 and (
                    key not in needed or self.hist_queue.get(key[:2]) == needed[key]):
                self.hist_queue.pop(key)
                self.hist_retries.pop(key, None)
        for key, job in needed.items():
            if self.hist_queue.get(key[:2]) != job and key not in self.hist_queue:
                self.hist_queue[key] = job
                if (retry := self.hist_retries.get(key[:2], {}).get(job)) is not None:
                    self.hist_retries[key] = {job: retry}

    def _plan_feed_replay(self, bridge, members, as_of, admission):
        published_pin, source_pin, events = bridge["publishedPin"], bridge.get("sourcePin"), bridge["changes"]
        destination_pin = as_of["revision"]
        ceiling = destination_pin if source_pin is None else min(source_pin, destination_pin)
        following_status, pending, trusted = {}, {}, []
        for index in range(len(events) - 1, -1, -1):
            event = events[index]
            ident, scope = event["id"], self.aliases.get(event["project"])
            limit = min(ceiling, members.get(scope, {}).get(ident, -1))
            kind, pin = event.get("kind"), event.get("revision")
            if kind == "link" and not feed_link_admitted(event, scope, admission):
                continue
            reopen = None
            if kind == "closed" and pin is None:
                pin = event.get("_sourceRevision")
                if pin is None:
                    reopen = following_status.get((event["project"], ident))
                    if not reopen or reopen["toClass"] in ("done", "canceled") or reopen["revision"] == 0:
                        continue
                    pin = reopen["revision"]
            if type(pin) is not int or not 0 <= pin <= limit:
                continue
            if kind == "status":
                following_status[event["project"], ident] = {
                    "index": index, "revision": pin, "from": event.get("from"), "toClass": event.get("toClass"),
                }
            # The legacy projection did not distinguish external and branched
            # links. A qualified legacy poll still needs exact source proof.
            if reopen or pin > published_pin or kind == "link":
                pending[index] = {"event": event, "scope": scope, "limit": pin, "reopen": reopen}
            else:
                trusted.append(mapped_feed_event(event, scope, pin, index))
        if not pending:
            for event in trusted:
                event.pop("_legacyReplayOrder")
            return list(reversed(trusted)), None
        replay = FeedReplay(self.contract_generation, self.hello, self.known, self.aliases,
                            destination_pin, source_pin is None, pending)
        return list(reversed(trusted)), replay

    @staticmethod
    def _matches_legacy_close(event, body, ontology):
        imported = source_fields(body.get("metadata"))
        stamp = iso(parse_time(body.get("closedAt") or imported.get("closed_at")))
        reason = body.get("closeReason") or clean_str(imported.get("close_reason"))
        cls = status_class((ontology or {}).get("statuses") or {}, body.get("status"))
        return (stamp == event.get("time") and reason == event.get("text")
                and cls in ("done", "canceled") and (cls == "canceled") == event.get("canceled"))

    def build_feed(self, items, *, history=None, observations=None):
        history = self.hist if history is None else history
        observations = self.observed if observations is None else observations
        typed = typed_scope_mode()
        if typed:
            # Point reads can authorize the ID even when the selected cohort
            # no longer contains it. Only a scoped row authorizes replay.
            members = defaultdict(set)
            for item in items:
                members[item["project"]].add(item["id"])
            admission = TypedPlugAdapter._graph.CohortAdmission(members)
            observations = [self.confirm_link_observation(event, history=history) for event in observations
                            if event.get("id") in members.get(event.get("project"), ())
                            and (event.get("kind") != "link" or feed_link_admitted(event, event["project"], admission))]
        cutoff = datetime.now(timezone.utc) - timedelta(days=FEED_DAYS)
        current_closes = {}
        feed = []
        for it in items:
            c = parse_time(it.get("createdAt"))
            if c and c >= cutoff:
                feed.append((c, {"kind": "created", "time": iso(c), "id": it["id"], "project": it["project"]}))
            if it.get("closedAt"):
                c = parse_time(it["closedAt"])
                if c:
                    close = {"kind": "closed", "time": iso(c), "id": it["id"], "project": it["project"],
                             "text": it.get("closeReason"), "canceled": it["cls"] == "canceled"}
                    current_closes[it["project"], it["id"]] = (it.get("revision"), close)
                    if c >= cutoff:
                        feed.append((c, close))
            h = history.get(history_key(it["id"], it.get("revision"), it["project"])) or {}
            if typed and h.get("inc") != self.incarnation:
                h = {}
            for cm in h.get("comments") or []:
                c = parse_time(cm.get("time"))
                if c and c >= cutoff:
                    feed.append((c, {"kind": "comment", "time": iso(c), "id": it["id"], "project": it["project"],
                                     "text": (cm.get("body") or "")[:400], "who": cm.get("who")}))
        # A repeated/imported timestamp is insufficient to equate closes
        # across a reopen. Search the observation sequence newest-first.
        historical = []
        for ch in reversed(observations):
            if typed and ch.get("kind") == "link" and (
                    ch.get("_localLink") is not True or ch.get("_linkProofIncarnation") != self.incarnation):
                continue
            c = parse_time(ch.get("time"))
            close_transition = ch.get("kind") == "status" and ch.get("toClass") in ("done", "canceled")
            record = (ch.get("project"), ch["id"])
            if close_transition or ch.get("kind") == "closed":
                revision = ch.get("revision")
                # The poll observation time is only an upper bound. Compare a
                # native timestamp when known, otherwise require the record pin.
                h = history.get(history_key(ch["id"], revision, ch.get("project"))) or {}
                if typed and h.get("inc") != self.incarnation:
                    h = {}
                stamp = (ch.get("closedAt") or h.get("closedAt")) if close_transition else ch.get("time")
                native = parse_time(stamp)
                current = current_closes.get(record)
                if current:
                    current_rev, close = current
                    matches_time = native is not None and iso(native) == close["time"]
                    matches_pin = revision is not None and revision == current_rev
                    if matches_time or matches_pin:
                        del current_closes[record]
                        if revision is not None:
                            close["revision"] = revision
                        continue
                if close_transition:
                    c = native or c
                    ch = {**ch, "kind": "closed", "observed": native is None,
                          "text": ch.get("closeReason") or h.get("closeReason"),
                          "canceled": ch.get("toClass") == "canceled"}
                    if c:
                        ch["time"] = iso(c)
            elif ch.get("kind") == "status":
                current_closes.pop(record, None)
            if c and c >= cutoff:
                historical.append((c, ch))
        feed.extend(reversed(historical))  # preserve poll order for tied timestamps
        out, seen = [], set()
        for _, ev in sorted(feed, key=lambda entry: entry[0], reverse=True):
            normalized = public_feed_event(ev)
            if normalized is None:
                continue
            key = change_key(ev)
            if key in seen:
                continue
            seen.add(key)
            # Keep one stable event shape in the JSON-LD projection.  Missing
            # change dimensions are explicit nulls so generic renderers never
            # need to infer whether a field was absent or unchanged.
            normalized.setdefault("from", None)
            normalized.setdefault("to", None)
            normalized.setdefault("field", None)
            if normalized.get("kind") == "field":
                normalized.setdefault("fieldLabel", field_label({}, None, normalized["field"]))
            normalized.setdefault("op", None)
            normalized.setdefault("linkKind", None)
            normalized.setdefault("text", normalized.get("summary"))
            normalized.setdefault("who", normalized.get("actor"))
            normalized.setdefault("canceled", False)
            normalized.setdefault("observed", False)
            normalized.setdefault("nodeId", normalized.get("id"))
            normalized.setdefault("scopeNode", normalized.get("project"))
            out.append(normalized)
        return (self._merge_typed_feed(out) if typed else out)[:800]

    def _merge_typed_feed(self, events):
        """Coalesce occurrences and retain each authorized scope key for projection."""
        # A scope with a backfilled transition pin can reconcile a native
        # closure from another scope. If a stamp was reused across distinct
        # close cycles, leave the unpinned observation separate.
        close_pins = defaultdict(set)
        for event in events:
            if event["kind"] == "closed" and event.get("revision") is not None:
                close_pins[event["nodeId"], event["time"]].add(event["revision"])
        merged = {}
        for event in events:
            if event["kind"] == "closed" and event.get("revision") is None:
                pins = close_pins[event["nodeId"], event["time"]]
                if len(pins) == 1:
                    event = {**event, "revision": next(iter(pins))}
            key = change_key({**event, "id": event["nodeId"], "project": None})
            if key not in merged:
                merged[key] = {**event, "scopeKeys": [event["project"]]}
                continue
            shared = merged[key]
            shared["scopeKeys"].append(event["project"])
            for field in tuple(shared):
                if field in {"project", "scopeKeys", "scopeNode", "scopeNodes", "time"}:
                    continue
                if shared[field] != event.get(field):
                    # The same occurrence may have scope-relative redactions.
                    # Emit only the payload common to its authorized sources.
                    shared[field] = None
        for event in merged.values():
            scopes = event["scopeKeys"] = sorted(set(event["scopeKeys"]))
            event["project"] = scopes[0]
            event.update(typed_feed_refs(event))
        return list(merged.values())

    def diff_typed_links(self, base, old, new, *, admission, previous_admission,
                         old_links=None, new_links=None, same_scope_targets=()):
        """Compare the exact source versions of a typed link occurrence."""
        before, after = old.get("revision"), new.get("revision")
        if type(before) is not int or type(after) is not int or before >= after:
            return
        scope, ident = base["project"], base["id"]
        retained = old_links is not None and new_links is not None
        if retained:
            previous, current = {tuple(link) for link in old_links}, {tuple(link) for link in new_links}
        else:
            # Query omission can only serve as a candidate for a pair that
            # stayed in the source scope. The historic version still confirms locality.
            def candidates(row):
                return {(key[1], key[2]) for link in row.get("links") or []
                        if (key := typed_link_identity(link, ident)) and key[0] == ident
                        and key[1] in same_scope_targets and typed_link_may_be_local(link)}

            previous, current = candidates(old), candidates(new)
        for op, links, version in (("added", current - previous, after), ("removed", previous - current, before)):
            for target, kind in sorted(links):
                if (not admission.allows(scope, ident, target)
                        or (op == "removed" and not previous_admission.allows(scope, ident, target))):
                    continue
                event = {**base, "revision": after, "kind": "link", "op": op, "to": target, "linkKind": kind,
                         "_linkRevision": version}
                if retained:
                    event.update(_localLink=True, _linkProofIncarnation=self.incarnation)
                yield event

    def diff(self, project, old_items, new_items, ontology, *, observations=None, legacy_adapter=None,
             admission=None, previous_admission=None, old_local_links=None, new_local_links=None):
        """Record transitions observed between two snapshots of one project."""
        selected = legacy_adapter or adapter
        typed = selected.mode == "typed"
        detached = observations is not None
        if observations is None:
            observations = list(self.observed)
        if old_items is None:
            return
        statuses = (ontology or {}).get("statuses") or {}
        olds = {x["id"]: x for x in old_items}
        if typed:
            old_members, new_members = set(olds), {x["id"] for x in new_items}
            if admission is None:
                admission = selected._graph.CohortAdmission({project: new_members})
            if previous_admission is None:
                previous_admission = selected._graph.CohortAdmission({project: old_members})
            same_scope_targets = old_members & new_members
            old_local_links, new_local_links = old_local_links or {}, new_local_links or {}
        t = now_iso()
        # Preserve the old terminal version before a reopen or a later edit
        # retires it from the per-revision history cache. Refine an existing
        # observation in place in the sequence, keeping its original poll time.
        terminal_pins = {}
        saved_closes = defaultdict(set)
        for pos, event in enumerate(observations):
            if event.get("project") != project:
                continue
            if event.get("kind") == "status" and event.get("toClass") in ("done", "canceled"):
                if event.get("revision") is not None:
                    terminal_pins[event.get("id"), event["revision"]] = pos
                stamp = event.get("closedAt")
            elif event.get("kind") == "closed":
                stamp = event.get("time")
            else:
                if event.get("kind") == "status":
                    saved_closes.pop(event.get("id"), None)
                continue
            if stamp:
                saved_closes[event.get("id")].add(iso(parse_time(stamp)))
        for raw in new_items:
            i = raw.get("id")
            f = raw.get("fields") or {}
            o = olds.pop(i, None)
            if o is None:
                continue  # creations are derived from createdAt
            of = o.get("fields") or {}
            status, ostatus = raw.get("status") or f.get("status"), o.get("status") or of.get("status")
            base = {"time": t, "id": i, "project": project, "revision": raw.get("revision")}
            if not typed:
                base["_previousRevision"] = o.get("revision")
            node_type = raw.get("type") or "issue"
            before_class = status_class(statuses, ostatus)
            if (ostatus != status or o.get("revision") != raw.get("revision")) and before_class in ("done", "canceled"):
                h = self.hist.get(history_key(i, o.get("revision"), project)) or {}
                if typed and h.get("inc") != self.incarnation:
                    h = {}
                imported = source_fields(o.get("metadata"))
                stamp = iso(parse_time(o.get("closedAt") or h.get("closedAt") or imported.get("closed_at")))
                if stamp:
                    reason = o.get("closeReason") or h.get("closeReason") or clean_str(imported.get("close_reason"))
                    pos = terminal_pins.get((i, o.get("revision")))
                    if pos is not None:
                        observations[pos] = {**observations[pos], "closedAt": stamp, "closeReason": reason}
                    elif stamp not in saved_closes[i]:
                        event = {"kind": "closed", "time": stamp, "id": i, "project": project,
                                 "text": reason, "canceled": before_class == "canceled"}
                        event["revision" if typed else "_sourceRevision"] = o.get("revision")
                        observations.append(event)
                    saved_closes[i].add(stamp)
            if status != ostatus:
                observations.append({**base, "kind": "status", "from": ostatus, "to": status,
                                      "toClass": status_class(statuses, status)})
            previous = selected.export_fields(o, ontology)
            current = selected.export_fields(raw, ontology)
            # Compatibility fields follow the title and priority seen in the snapshot.
            previous["priority"], current["priority"] = of.get("priority"), f.get("priority")
            previous["title"] = of.get("title") or selected.record_core(o, project).get("name") or i
            current["title"] = f.get("title") or selected.record_core(raw, project).get("name") or i
            for field in sorted(previous.keys() | current.keys()):
                before, after = previous.get(field), current.get(field)
                if before != after and field not in ("parent", "status", "labels"):
                    event = {**base, "kind": "field", "nodeType": node_type, "field": field,
                             "fieldLabel": field_label(ontology, node_type, field), "from": before, "to": after}
                    if field not in ("priority", "title"):
                        event["fieldType"] = selected.export_datatype(ontology, node_type, field)
                    observations.append(event)
            ol = set(o.get("labels") or of.get("labels") or [])
            nl = set(raw.get("labels") or f.get("labels") or [])
            if ol != nl:
                observations.append({**base, "kind": "labels", "added": sorted(nl - ol), "removed": sorted(ol - nl)})
            if ref_id(raw.get("parent")) != ref_id(o.get("parent")):
                observations.append({**base, "kind": "field", "field": "parent", "from": ref_id(o.get("parent")),
                                      "to": ref_id(raw.get("parent"))})
            if typed:
                observations.extend(self.diff_typed_links(
                    base, o, raw, admission=admission, previous_admission=previous_admission,
                    old_links=old_local_links.get(i), new_links=new_local_links.get(i),
                    same_scope_targets=same_scope_targets,
                ))
                continue
            olinks = {(ref_id(link.get("to")), link.get("kind")) for link in o.get("links") or []}
            nlinks = {(ref_id(link.get("to")), link.get("kind")) for link in raw.get("links") or []}
            for op, links in (("added", nlinks - olinks), ("removed", olinks - nlinks)):
                for to, kind in sorted(links, key=str):
                    observations.append({**base, "kind": "link", "op": op, "to": to, "linkKind": kind})
        if typed:
            # A disappeared row can mean revoked access. Retire its observed
            # payload even if the record is still visible in another scope.
            observations[:] = [event for event in observations
                               if event.get("project") != project or event.get("id") not in olds]
        else:
            for i, o in olds.items():
                observations.append({"time": t, "id": i, "project": project, "kind": "removed",
                                      "title": (o.get("fields") or {}).get("title")})
        cutoff = iso(datetime.now(timezone.utc) - timedelta(days=FEED_DAYS * 2))
        observations[:] = [c for c in observations if (c.get("time") or "") >= cutoff][-5000:]
        if not detached:
            self.observed = observations
            self.observed_source = None
            self.observed_dirty = True
            self.persist_observed()

    def persist_observed(self, *, commit_handoff=False):
        with self.lock:
            if self.observation_handoff and not commit_handoff:
                return
            if not (self.observed_dirty or commit_handoff):
                return
            journal = {"incarnation": self.incarnation, "changes": self.observed}
            if self.observed_source is not None:
                journal["source"] = self.observed_source
            if self.feed_replay:
                journal["replay"] = self.feed_replay.journal()
            if self.link_transitions:
                journal["linkTransitions"] = {
                    "generation": self.contract_generation,
                    "authority": {key: self.hello.get(key) for key in TYPED_AUTHORITY_KEYS},
                    "batches": self.link_transitions,
                }
            if commit_handoff:
                with _persist_lock:
                    _write("observed.json", json_bytes(journal), durable=True)
                    sync_state_directory()
                self.observation_handoff = None
            else:
                save_json("observed.json", journal)
            self.observed_dirty = False

    # -- status & snapshot ---------------------------------------------------
    def _withdraw_publication(self):
        """Clear the pair under the store lock before replacing retired rows."""
        self.snapshot = b"{}"
        self.snapshot_gz = gzip.compress(self.snapshot)
        self.etag = '"0"'
        self.domain_graph = b'{"@context":{},"@graph":[]}'
        self.domain_graph_gz = gzip.compress(self.domain_graph)
        self.domain_graph_etag = '"graph-0"'
        self.presence_deadlines = {}
        self.next_presence_deadline = math.inf
        self.published_plug = None
        self.clear_cohort_wait()

    def withdraw_presence(self, scope, generation):
        # Serialize with rebuilds so an in-flight publication cannot restore
        # the sample rejected by this read.
        with self.publication_lock, self.lock:
            if generation != self.contract_generation:
                return
            if (project := self.projects.get(scope)) and project.get("presenceOk"):
                project.update(presence=[], presenceOk=False)
                self.rebuild_pending = True
            if scope in self.presence_deadlines:
                self.presence_deadlines[scope] = -math.inf
                self.next_presence_deadline = -math.inf
                self.cond.notify_all()

    def expire_public_presence(self):
        """Filter the served pair under the reader lock at the sample deadline."""
        now = time.time()
        if now <= self.next_presence_deadline:
            return
        expired = {scope for scope, deadline in self.presence_deadlines.items() if deadline < now}
        snap, graph = json.loads(self.snapshot), json.loads(self.domain_graph)
        for row in snap["projects"]:
            if row["name"] in expired:
                row.update(presence=[], presenceOk=False)
        for node in graph["@graph"]:
            if node.get("pl:scopeKey") in expired:
                node.update({"pl:presence": [], "pl:presenceOk": False})
                node["pl:fields"].update(presence=[], presenceOk=False)
        snapshot_image = self._encode_publication(snap, self.version)
        graph_image = self._encode_publication(graph, self.version, "-graph")
        self.snapshot, self.snapshot_gz, self.etag = snapshot_image
        self.domain_graph, self.domain_graph_gz, self.domain_graph_etag = graph_image
        for scope in expired:
            del self.presence_deadlines[scope]
        self.next_presence_deadline = min(self.presence_deadlines.values(), default=math.inf)

    def scope_migration_pin_notice(self):
        if self.contract_mode != "typed":
            return None
        if self.scope_migration_pin is None:
            return "missing"
        if self.scope_migration_pin[0] != self.hello.get("incarnation"):
            return "incarnation_mismatch"
        return None

    def plug_status(self, *, building=False):
        pending = sum(1 for q in self.hist_queue.values() if q[2] == self.incarnation)
        if not building and self.published_plug is not None:
            # The heartbeat describes the image GET can return. A failure can
            # mark that image stale immediately; recovery becomes visible
            # only after the corresponding fresh graph and snapshot swap in.
            plug = {**self.published_plug, "historyPending": pending}
            if self.last_check_at:
                plug["lastCheckAt"] = self.last_check_at
            if self.error:
                has_image = plug.get("status") in ("live", "stale")
                plug.pop("refreshing", None)
                plug.update({"status": "stale" if has_image else "down", "error": self.error,
                             "errorSince": self.error_since or plug.get("errorSince")})
                if self.error_details:
                    plug["errorDetails"] = self.error_details
            elif self.cohort_wait:
                plug.update(status="stale", error=self.cohort_wait,
                            errorSince=self.cohort_wait_since, refreshing=True)
            elif plug.get("status") == "live":
                if (plug.get("incarnation"), plug.get("revision")) == (self.incarnation, self.global_rev):
                    plug["lastOkAt"] = self.last_ok_at or plug.get("lastOkAt")
                else:
                    plug.update({"status": "stale", "error": "refreshing: waiting for the new graph revision"})
            return plug
        if self.disk_mode == "resetting":
            status = "down"
        elif self.error:
            status = "stale" if (self.loaded_once or self.restorable_snapshot()) else "down"
        elif self.cohort_wait and self.loaded_once:
            status = "stale"
        else:
            status = "live" if self.loaded_once and building else "starting"
        if self.contract_mode == "typed":
            default = ({"defaultScope": self.hello["defaultScope"]}
                       if adapter.default_scope(self.hello) in self.inventory else {})
        else:
            default = {"defaultProject": adapter.default_scope(self.hello)}
        pin_notice = self.scope_migration_pin_notice()
        return {
            "url": PLUG_URL.rsplit("/rpc", 1)[0],
            **({"scopeMigrationPinNotice": pin_notice} if pin_notice else {}),
            # Expose the configured parameter to the generic UI compiler. The
            # value is configuration, never ledger identity, and remains
            # read-only just like the rest of this status document.
            "me": ME or None,
            "incarnation": self.incarnation,
            "revision": self.global_rev,
            **default,
            "scopeMode": self.contract_mode or "unknown",
            "contractGeneration": self.contract_generation,
            "assetBuild": ASSET_BUILD,
            **({"lastSelectorRejection": self.selector_rejection} if self.selector_rejection else {}),
            **({"errorDetails": self.error_details} if self.error_details else {}),
            "serverVersion": self.hello.get("serverVersion"),
            "authMode": self.hello.get("authMode"),
            "lastCheckAt": self.last_check_at,
            "lastOkAt": self.last_ok_at,
            "error": self.error or (self.cohort_wait if status == "stale" else None),
            "errorSince": self.error_since or (self.cohort_wait_since if status == "stale" else None),
            **({"refreshing": True} if status == "stale" and self.cohort_wait and not self.error else {}),
            "status": status,
            "historyPending": pending,
            "bootId": BOOT_ID,
        }

    def healthy(self, plug):
        if plug["status"] == "live":
            return bool(plug.get("lastOkAt"))
        return (self.contract_mode == "typed" and plug.get("refreshing") is True
                and self.cohort_wait_at is not None
                and time.monotonic() - self.cohort_wait_at <= TYPED_COHORT_HEALTH_SECONDS)

    def wait_for_cohort(self, reason):
        self.cohort_wait = f"refreshing: {reason}"
        if self.cohort_wait_at is None:
            self.cohort_wait_at = time.monotonic()
            self.cohort_wait_since = now_iso()

    def clear_cohort_wait(self):
        self.cohort_wait = self.cohort_wait_since = self.cohort_wait_at = None

    def finish_typed_poll(self, generation, *, behind, changed):
        with self.publication_lock:
            with self.lock:
                if generation != self.contract_generation:
                    raise PlugError("scope_changed", "refresh belongs to an earlier scope contract", True)
                last_ok_at = now_iso()
                if not (changed or self.error or self.cohort_wait or not self.loaded_once or self.rebuild_pending):
                    self.last_ok_at = last_ok_at
                    return
                # Keep the advertised status and its deadline until the new
                # image is readable. Only published progress renews the wait.
                wait = wait_since = wait_at = None
                if behind:
                    advanced = (self.published_plug or {}).get("revision") != self.global_rev
                    wait = f"refreshing: {TYPED_COHORT_WAIT_REASON}"
                    wait_at = None if advanced else self.cohort_wait_at
                    wait_since = last_ok_at if wait_at is None else self.cohort_wait_since
                self._typed_poll_publication = (last_ok_at, wait, wait_since, wait_at)
            try:
                self.rebuild()
            finally:
                self._typed_poll_publication = None

    def bump_status(self):
        with self.lock:
            self.status_version += 1
            self.cond.notify_all()

    def rebuild(self):
        """Capture immutable inputs, build off the reader lock and swap both images together."""
        with self.publication_lock:
            with self.lock:
                # New changes during the build set the flag again. Clearing it
                # at swap time would lose history jobs that finished meanwhile.
                self.rebuild_pending = False
                current_status = self.plug_status(building=True)
                version = self.version + 1
                if self.disk_mode == "resetting":
                    snap = {"plug": current_status, "discovery": dict(self.discovery), "me": ME or None,
                            "version": version, "generatedAt": now_iso(), "items": [], "projects": [], "feed": []}
                    self._publish(adapter.redact_snapshot(snap), [], [])
                    return
                finishing_poll = self._typed_poll_publication
                if finishing_poll is not None:
                    last_ok_at, wait, wait_since, _ = finishing_poll
                    current_status.pop("errorDetails", None)
                    current_status.update(status="stale" if wait else "live", refreshing=bool(wait),
                                          lastOkAt=last_ok_at, error=wait, errorSince=wait_since)
                restored = None if finishing_poll is not None else self.restorable_snapshot()
                projection = self.persisted_projection if restored else None
                commit_handoff = False
                if restored is not None:
                    plug = {**restored.get("plug", {}), "status": "stale", "restored": True,
                            "error": self.error or "the console restarted and is reconnecting to Plug",
                            "errorSince": self.error_since or now_iso(),
                            "lastCheckAt": self.last_check_at, "bootId": BOOT_ID, "assetBuild": ASSET_BUILD}
                    plug.update(scopeMode=self.contract_mode or self.disk_mode,
                                contractGeneration=self.contract_generation)
                    plug.pop("scopeMigrationPinNotice", None)
                    if "scopeMigrationPinNotice" in current_status:
                        plug["scopeMigrationPinNotice"] = current_status["scopeMigrationPinNotice"]
                    snap = {**restored, "plug": plug, "me": ME or None}
                    persist = False
                else:
                    # Raw/ontology/blocker payloads are replaced by the poller.
                    # Scope rows, history and observation containers are mutable.
                    scopes = {name: dict(state) for name, state in self.projects.items()}
                    history, observations = dict(self.hist), tuple(self.observed)
                    if self.hold_restored:
                        scopes, history, observations = {}, {}, ()
                    snap = {"plug": current_status, "discovery": dict(self.discovery), "me": ME or None}
                    commit_handoff = bool(self.observation_handoff and self.contract_mode == "typed"
                                          and (finishing_poll is not None or current_status["status"] == "live"))
                    persist = commit_handoff or (current_status["status"] == "live"
                                                  and time.time() - self.last_persist > 60)
                snap.update({"version": version, "generatedAt": now_iso()})
            try:
                if restored is None:
                    graph_projects, graph_items = self._build_rows(snap, scopes, history, observations)
                snap = adapter.redact_snapshot(snap)
                if restored is not None:
                    # Fallback for a pre-graph state directory or a changed
                    # export policy uses only the redacted compatibility image.
                    if projection is not None and projection["policy"] != adapter.export_policy_id():
                        projection = None
                    graph_projects = projection["projects"] if projection is not None else snap.get("projects", [])
                    graph_items = projection["items"] if projection is not None else snap.get("items", [])
                raw = self._publish(snap, graph_projects, graph_items)
            except Exception:
                with self.lock:
                    self.rebuild_pending = True
                raise
            if persist:
                try:
                    if commit_handoff:
                        # The qualified snapshot and its projection must both
                        # be durable before replacing the source journal.
                        save_publication(raw, snap, graph_projects, graph_items, durable=True)
                        self.persist_observed(commit_handoff=True)
                    else:
                        save_publication(raw, snap, graph_projects, graph_items)
                except OSError as error:
                    log(f"could not persist the last good publication: {error}")
                    with self.lock:
                        self.rebuild_pending = True
                else:
                    self.last_persist = time.time()

    def _build_rows(self, snap, scopes, history, observations):
        items, projects, graph_items, graph_projects = [], [], [], []
        cohort = (CohortRelationships(scopes, anonymous=snap["plug"].get("authMode") == "anonymous")
                  if typed_scope_mode() else None)
        incarnation = snap["plug"]["incarnation"]
        for name in sorted(scopes):
            state = scopes[name]
            if state.get("raw") is None and not state.get("error"):
                continue
            ontology = state.get("ontology") or {}
            count = 0
            records = state.get("raw") or []
            graph_options = {}
            if cohort is not None:
                local_by_origin = {}
                for record in records:
                    ident, revision = record["id"], record["revision"]
                    proof = history.get(history_key(ident, revision, name)) or {}
                    if proof.get("inc") == incarnation and not proof.get("error") and proof.get("localLinks"):
                        local_by_origin[ident] = set(map(tuple, proof["localLinks"])).difference(
                            map(tuple, proof.get("ambiguousLinks", ())))
                graph_options["local_by_origin"] = local_by_origin
            for native in records:
                item = self.normalize(native, name, ontology, state.get("blocked"),
                                      history=history, incarnation=incarnation)
                graph_item = adapter.graph_item(item, native, ontology, **graph_options)
                if cohort is not None:
                    proof = history.get(history_key(item["id"], item["revision"], name)) or {}
                    if proof.get("inc") != incarnation or proof.get("error"):
                        proof = {}
                    cohort.project(name, item, graph_item, proof)
                # Build both forms with the same native record. This removes
                # the old per-item search through all records in the project.
                items.append(item)
                graph_items.append(graph_item)
                count += 1
            project = {"name": name, "count": count, "head": state.get("head"),
                       "fetchedAt": state.get("fetchedAt"), "error": state.get("error"),
                       "statuses": ontology.get("statuses") or {}, "presence": state.get("presence") or [],
                       "presenceOk": bool(state.get("presenceOk")), "presenceAt": state.get("presenceAt")}
            projects.append(project)
            if self.contract_mode == "typed":
                project["displayName"] = self.inventory.get(name) or name
                project["aliases"] = [alias for alias, key in self.aliases.items() if key == name]
            graph_projects.append(adapter.graph_project(project, ontology))
        snap.update({"items": items, "projects": projects,
                     "feed": self.build_feed(items, history=history, observations=observations)})
        return graph_projects, graph_items

    def _publish(self, snap, graph_projects, graph_items):
        graph = project_domain_graph({**snap, "projects": graph_projects, "items": graph_items})
        return self._swap_publication(snap, graph)

    @staticmethod
    def _encode_publication(document, version, suffix=""):
        raw = json_bytes(document)
        etag = '"%s%s-%d-%s"' % (BOOT_ID, suffix, version, hashlib.sha1(raw).hexdigest()[:10])
        return raw, gzip.compress(raw, 6), etag

    def _swap_publication(self, snap, graph):
        version = snap["version"]
        snapshot_image = self._encode_publication(snap, version)
        graph_image = self._encode_publication(graph, version, "-graph")
        deadlines = {}
        if snap["plug"].get("scopeMode") == "typed":
            deadlines = {row["name"]: sampled.timestamp() + presence_sample_ttl()
                         for row in snap["projects"] if row.get("presenceOk") is True
                         and (sampled := parse_time(row.get("presenceAt"))) is not None}
        with self.lock:
            self.version = version
            self.snapshot, self.snapshot_gz, self.etag = snapshot_image
            self.domain_graph, self.domain_graph_gz, self.domain_graph_etag = graph_image
            self.presence_deadlines = deadlines
            self.next_presence_deadline = min(deadlines.values(), default=math.inf)
            self.published_plug = snap["plug"]
            if (finishing_poll := self._typed_poll_publication) is not None:
                self.last_ok_at, self.cohort_wait, self.cohort_wait_since, self.cohort_wait_at = finishing_poll
                if self.cohort_wait and self.cohort_wait_at is None:
                    self.cohort_wait_at = time.monotonic()
                self.error = self.error_since = None
                self.error_details = {}
                self.loaded_once = True
            self.cond.notify_all()
        return snapshot_image[0]

    def cache_history_entry(self, ident, revision, scope, entry):
        self.hist[history_key(ident, revision, scope)] = entry
        self.hist_dirty = self.rebuild_pending = True
        if (scope, ident, revision) in self.hist_transition_pins:
            self.link_proofs_changed = True

    def persist_hist(self):
        with self.publication_lock, self.lock:
            if not self.hist_dirty:
                return
            if typed_scope_mode():
                observations = [self.confirm_link_observation(event) for event in self.observed]
                if observations != self.observed:
                    self.observed = observations
                    self.observed_dirty = True
                self.persist_observed()
            self.hist_dirty = False
            current = {history_key(r["id"], r["revision"], scope) for scope, p in self.projects.items()
                       for r in p.get("raw") or []}
            if current:  # keep current versions and unfinished comparisons
                current.update(history_key(ident, revision, scope)
                               for scope, ident, revision in self.transition_history_pins())
                self.hist = {k: v for k, v in self.hist.items() if k in current}
            image = {"incarnation": self.hist_incarnation, "entries": dict(self.hist)}
            save_json("history.json", image)

    def persist_projects(self):
        with self.lock:
            if self.disk_mode == "resetting":
                return
            image = {"known": sorted(self.known), "negative": dict(self.negative),
                     "lastSweepAt": self.discovery.get("lastSweepAt"), "sources": self.discovery.get("sources", [])}
            save_json("projects.json", image)


store = Store()

def handshake(rejected=None):
    """Confirm the serving contract, even when the ledger incarnation did not change."""
    global adapter
    with _contract_lock:
        _sync_credential()
        with store.publication_lock:
            if rejected is not None:
                with store.lock:
                    if rejected is not adapter:
                        return
                    handoff = store.legacy_feed_bridge() if rejected.mode == "legacy" else None
                    store.retire_contract(handoff=handoff)
            store.finish_retirement()
            generation = store.contract_generation
        try:
            hello, mode = negotiate_scope(SCOPE_MODE)
            if rejected is not None and SCOPE_MODE != "auto" and mode == rejected.mode:
                raise PlugError("scope_mode_unknown", "Plug rejected the selected scope contract")
        except PlugError as exc:
            with store.publication_lock:
                with store.lock:
                    if exc.code == "scope_mode_unknown":
                        if store.disk_mode != "resetting":
                            handoff = store.observation_handoff
                            if not handoff and SCOPE_MODE == "legacy":
                                handoff = store.legacy_feed_bridge()
                            store.retire_contract(handoff=handoff, error=exc)
                    elif (store.contract_mode is None and generation == store.contract_generation
                          and exc.code != "cooldown"):
                        store.hold_restored = not (isinstance(exc, PlugNoResponse)
                                                   and store.can_restore_unconfirmed_legacy())
                    store.error = str(exc)
                    store.error_details = getattr(exc, "details", {})
                    store.error_since = store.error_since or now_iso()
                if exc.code == "scope_mode_unknown" or _global_admission_denied(exc):
                    # Seal the retirement before a process restart can
                    # provisionally display this snapshot again.
                    store.finish_retirement()
            raise
        with store.publication_lock:
            with store.lock:
                if generation != store.contract_generation:
                    raise PlugError("scope_changed", "discarded a handshake from the prior authority", True)
                cold = store.contract_mode is None
                changed_authority = store.contract_mode == mode == "typed" and not same_typed_authority(store.hello, hello)
                cold_auth = cold and hello.get("authMode") not in (None, "anonymous")
                handoff = store.observation_handoff
                if store.disk_mode != "resetting" and (
                        store.disk_mode != mode or (cold and mode == "typed") or cold_auth or changed_authority):
                    if mode == "typed" and not (cold_auth or changed_authority):
                        if (cold and store.disk_mode == "typed"
                                and store.observed_incarnation == hello.get("incarnation")
                                and (store.observed or store.saved_feed_replay or store.saved_link_transitions)):
                            handoff = {"mode": "typed", "incarnation": store.observed_incarnation,
                                       "sourceGeneration": generation, "changes": store.observed,
                                       "authority": {key: hello.get(key) for key in TYPED_AUTHORITY_KEYS},
                                       "replay": store.saved_feed_replay,
                                       "linkTransitions": store.saved_link_transitions}
                        else:
                            handoff = store.legacy_feed_bridge()
                    else:
                        handoff = None
                    store.retire_contract(handoff=handoff)
                elif cold and handoff and (
                        mode != "typed" or cold_auth or handoff["incarnation"] != hello.get("incarnation")
                        or (handoff["mode"] == "typed" and not same_typed_authority(handoff["authority"], hello))):
                    store.retire_contract()
            store.finish_retirement()
            if store.disk_mode != mode:
                try:
                    with _persist_lock:
                        write_scope_contract(mode, store.contract_generation)
                except OSError as error:
                    log(f"could not commit Plug scope mode: {error}")
                    raise PlugError("scope_state_unavailable", "unable to commit the new Plug scope contract", True) from None
            with store.lock:
                cold = store.contract_mode is None
                if store.disk_mode != mode:
                    adapter = TypedPlugAdapter() if mode == "typed" else LegacyPlugAdapter()
                store.contract_mode = store.disk_mode = mode
                store._authority_needs_handshake = False
                store.hold_restored = False
                store.hello = hello
                if mode == "legacy":
                    store.feed_to_map = None
                    default = adapter.default_scope(hello)
                    if default:
                        store.known.add(default)
                if hello.get("incarnation"):
                    store.set_incarnation(hello["incarnation"])
                if cold and mode == "typed" and (handoff := store.observation_handoff):
                    if handoff["incarnation"] == store.incarnation:
                        if handoff["mode"] == "legacy":
                            store.feed_to_map = handoff
                        else:
                            store.observed = list(handoff["changes"])
                            store.link_transitions = restore_link_transitions(
                                handoff.get("linkTransitions"), handoff["sourceGeneration"], hello)
                            replay = FeedReplay.restore(handoff.get("replay"), handoff["sourceGeneration"], hello)
                            if replay:
                                replay.generation = store.contract_generation
                                store.feed_replay = replay


def scope_contract_rejected(selected, error):
    """A selector was rejected. Negotiate immediately, without replaying the read."""
    with store.lock:
        if selected is adapter:
            store.selector_rejection = {"mode": selected.mode, "code": error.code,
                                        "details": error.details, "at": now_iso()}
    try:
        handshake(rejected=selected)
    except PlugError as failure:
        with store.lock:
            failure.details = store.error_details = failure.details or error.details
        raise


def refresh_inventory():
    with store.lock:
        generation = store.contract_generation
        hello = store.hello
        previous = set(store.inventory)
        reusable = reuse_scope_ontology(hello)
        cached = store.ontology_reports if reusable else None
        progress = store.inventory_ontology_progress if reusable else None
    # A bare required read distinguishes a genuinely default-free endpoint
    # from one which has a configured default invisible to this principal.
    _read_context.inventory_probe = True
    reports = {}
    try:
        scopes, aliases = typed_inventory.discover_with_aliases(
            rpc, PlugError, hello, previous=previous, ontology_reports=reports,
            cached_reports=cached, progress=progress, read_report=read_current_ontology)
    finally:
        _read_context.__dict__.pop("inventory_probe", None)
    if previous and scopes and reusable:
        # Recheck the source before adopting a roster qualified with cached
        # reports. A failed check never revokes the previous inventory.
        primary = min(scopes)
        source = fetch_typed_ontology(primary)
        if any(r["revision"] != source["revision"] for r in reports.values()):
            raise CohortMoved("the effective ontology source changed during inventory")
        reports[primary] = source
    with store.publication_lock, store.lock:
        if generation != store.contract_generation:
            raise PlugError("scope_changed", "scope inventory belongs to an earlier contract", True)
        if len({adapter.scope_uri(key) for key in scopes}) != len(scopes):
            raise PlugError("scope_inventory_invalid", "multiple selectors resolved to the same scope node")
        changed = scopes != store.inventory or aliases != store.aliases
        roster = set(scopes)
        if not roster and not store.known:
            raise PlugError("scope_inventory_empty", "no authorized scope is available for a pinned read")
        roster_changed = roster != store.known
        removed = store.known - roster
        if roster_changed and store.loaded_once and not store.error:
            waiting = "waiting for all projects to confirm the new graph revision"
            if removed:
                store.error_since = now_iso()
                store.error = f"refreshing: {waiting}"
            else:
                store.wait_for_cohort(waiting)
        if removed:
            store.contract_generation += 1
            store.link_transitions.clear()
            store.hist_transition_pins.clear()
            store._withdraw_publication()
            store.persisted_snapshot = store.persisted_projection = None
            store.last_persist = 0
            for key in removed:
                store.projects.pop(key, None)
            store.hist.clear()
            store.hist_queue.clear()
            store.hist_retries.clear()
            store.lease_cache.clear()
            store.observed = [e for e in store.observed if e.get("project") in scopes]
            store.observed_dirty = True
        if (store.feed_replay and (roster_changed or aliases != store.aliases)
                and store.loaded_once):
            store.feed_replay = None
            store.observed_dirty = True
        store.inventory, store.aliases = scopes, aliases
        store.ontology_reports = reports
        store.inventory_ontology_progress = {}
        store.cohort_ontology_progress = {}
        store.known = roster
        store.inventory_at = time.monotonic()
        store.discovery.update({"lastSweepAt": now_iso(), "sources": ["typed scope inventory"],
                                "probed": len(scopes), "running": False})
        if changed:
            store.rebuild_pending = True
        if removed:
            store.persist_scope_generation()
        if removed or (roster_changed and store.loaded_once):
            store.rebuild()


# --------------------------------------------------------------------------
# Pollers
# --------------------------------------------------------------------------

# The unpinnable graph reads must run close together. History can be paged
# at their confirmed revision over later polls, even on a busy ledger.
BLOCKER_SCOPES_PER_POLL = 8
RECORD_SCOPES_PER_POLL = 4
TYPED_REFRESH_STEP_SECONDS = 1
TYPED_RECORD_STEP_SECONDS = 0.5
TYPED_PRESENCE_CATCHUP_REVISIONS = 3
TYPED_COHORT_HEALTH_SECONDS = 60
TYPED_COHORT_WAIT_REASON = "the published graph is behind the last observed Plug revision"


class CohortMoved(PlugError):
    """A current-only read lost the candidate revision to a ledger write."""

    def __init__(self, message):
        super().__init__("snapshot_mismatch", message, True)


def pinned_pages(method, name, as_of, page_limit):
    cursor = None
    current_only = method == "bead.blocked" and store.contract_mode == "typed"
    for _ in range(page_limit):
        params = {"limit": 1000}
        if method == "history.query":
            params["asOf"] = as_of
        if cursor:
            params["cursor"] = cursor
        try:
            page = rpc(method, params, project=name)
        except PlugError as error:
            if current_only and error.code == "cursor_invalid":
                # Plug checks the current head before returning even page one.
                raise CohortMoved(f"{method} for {name} lost its current snapshot") from error
            raise
        observed = page.get("asOf")
        if (current_only and isinstance(observed, dict) and type(observed.get("revision")) is int
                and observed.get("incarnation") == as_of["incarnation"] and observed["revision"] > as_of["revision"]):
            raise CohortMoved(f"{method} for {name} observed a newer revision")
        if (not isinstance(observed, dict) or type(observed.get("revision")) is not int
                or observed.get("incarnation") != as_of["incarnation"]
                or observed["revision"] != as_of["revision"]):
            raise PlugError("snapshot_mismatch", f"{method} for {name} did not confirm the record pin", True)
        items = page.get("items")
        if not isinstance(items, list):
            raise PlugError("bad_response", f"{method} for {name} omitted its item list", True)
        yield items
        cursor = page.get("nextCursor")
        if not cursor:
            return
    raise PlugError("page_budget", f"{method} for {name} exceeds the console page budget", True)


def fetch_records(name, as_of):
    records = []
    for page in pinned_pages("history.query", name, as_of, 50):
        for record in page:
            if (not isinstance(record, dict) or not isinstance(record.get("id"), str) or not record["id"]
                    or type(record.get("revision")) is not int or not 0 <= record["revision"] <= as_of["revision"]):
                raise PlugError("bad_response", f"history.query for {name} returned an invalid record", True)
            records.append(record)
    return records


def fetch_blocked(name, as_of):
    # This list is evaluated at Plug's current revision and cannot be pinned
    # by request. Check every page (including an empty result) before joining
    # it to history. Inherited and hidden blockers need this same read.
    blocked = {}
    for page in pinned_pages("bead.blocked", name, as_of, 20):
        for row in page:
            ident = ref_id(row.get("bead")) if isinstance(row, dict) else None
            if not ident or not isinstance(row.get("blockedBy"), list):
                raise PlugError("bad_response", f"bead.blocked for {name} returned an invalid blocker row", True)
            by = [ref_id(ref) for ref in row["blockedBy"]]
            count, hidden = row.get("blockedByCount"), row.get("hiddenBlockers")
            if (None in by or type(count) is not int or type(hidden) is not int or hidden < 0
                    or count != len(by) + hidden or ident in blocked):
                raise PlugError("bad_response", f"bead.blocked for {name} returned inconsistent blockers", True)
            blocked[ident] = {"by": by, "count": count, "hidden": hidden}
    return blocked


def read_ontology_report(scope, *, target=None):
    """Keep management targets separate from the transport's admission scope."""
    with store.lock:
        generation = store.contract_generation
        is_g = store.hello.get("serverVersion") == ontology_catalog.VERSION
        typed = typed_scope_mode()
    if not is_g:
        if target is not None:
            raise PlugError("unsupported", "This Plug endpoint does not serve an Edition-2 catalog.")
        return rpc("ontology.get", {}, project=scope)
    if target is None:
        target = {"kind": "scope", "scope": typed_inventory.scope_selector(scope)} if typed else {"kind": "base"}
    reply = point_rpc(generation, "ontology.get", {"target": target}, scope if typed else None)
    if reply.get("target") != target:
        raise PlugError("scope_mismatch", "Plug returned a different ontology target.")
    if reply.get("drifted") is not False:
        raise PlugError("ontology_drift", "Plug reports drift in this ontology. The effective catalog is unavailable.")
    doc = reply.get("envelopeJson")
    if (not isinstance(doc, dict) or doc.get("format") != "plug.ontology/2"
            or not all(isinstance(doc.get(k), dict) for k in ("types", "workflows", "statuses"))
            or type(reply.get("revision")) is not int):
        raise PlugError("bad_response", "Plug returned an incomplete Edition-2 catalog.")
    return {**reply, "document": doc}


def browser_ontology(query):
    target = {"kind": "base"}
    scope = None
    if query:
        if (set(query) != {"type", "id"} or any(len(values) != 1 for values in query.values())
                or not re.fullmatch(r"[a-z][a-z0-9_-]{0,127}", query["type"][0])):
            raise PlugError("invalid_params", "Supply a scope type and immutable node ID.")
        scope = query["type"][0] + "/" + query["id"][0]
        selector = typed_inventory.scope_selector(scope)
        if selector is None:
            raise PlugError("invalid_params", "The scope ID is invalid.")
        target = {"kind": "scope", "scope": selector}
    with store.lock:
        generation = store.contract_generation
        inc = store.hello.get("incarnation")
        # Marked Plug requires a transport scope even for an explicit base
        # target. The target still selects the universal base in the handler.
        if typed_scope_mode() and scope is None:
            scope = adapter.default_scope(store.hello) or next(iter(store.inventory), None)
            if not scope:
                raise PlugError("scope_selector_required", "Plug requires an admitted scope to read the base catalog.", True)
    reply = read_ontology_report(scope, target=target)
    with store.lock:
        if generation != store.contract_generation or inc != store.hello.get("incarnation"):
            raise PlugError("scope_changed", "The ledger changed during the ontology read.", True)
    return {"target": target, "revision": reply["revision"], "bootId": BOOT_ID, "incarnation": inc,
            "contractGeneration": generation, "catalog": ontology_catalog.project_catalog(reply["document"])}


def read_current_ontology(name, as_of=None):
    before = as_of if as_of is not None else head_probe(name)[0]
    try:
        return read_ontology_report(name)
    except PlugError as error:
        # Stock Plug sanitizes its internal ontology snapshot-race code.
        # A generic internal error is only soft when the ledger moved.
        if error.code == "internal_error" and error.rpc_code == -32603:
            after, _, _ = head_probe(name)
            if after["incarnation"] == before["incarnation"] and after["revision"] > before["revision"]:
                raise CohortMoved(f"ontology.get for {name} lost its current snapshot") from error
        raise


def fetch_typed_ontology(name, as_of=None):
    reply = read_current_ontology(name, as_of)
    document = reply.get("document")
    scopes = document.get("scope_types") if isinstance(document, dict) else None
    declaration = scopes.get(name.split("/", 1)[0]) if isinstance(scopes, dict) else None
    if (reply.get("drifted") is not False or not isinstance(declaration, dict)
            or declaration.get("archived", False) is not False
            or not isinstance(declaration.get("node_type"), str) or not declaration["node_type"].strip()):
        raise PlugError("scope_ontology_unavailable", "Plug did not return a qualified effective ontology", True)
    revision = reply.get("revision")
    if type(revision) is not int or revision < 0:
        raise PlugError("snapshot_mismatch", f"ontology.get for {name} did not confirm a valid source revision", True)
    return reply


def reuse_scope_ontology(hello):
    return hello.get("authMode") == "anonymous" and type(hello.get("ontologyRevision")) is int


def prepare_typed_refresh(as_of, names, primary, generation):
    """Read effective documents before the blocker sweep and qualify its source at the pin."""
    with store.lock:
        reports = store.ontology_reports
        progress = store.cohort_ontology_progress
        reusable = reuse_scope_ontology(store.hello)
    source = fetch_typed_ontology(primary, as_of)
    revision = source["revision"]
    if revision > as_of["revision"]:
        raise CohortMoved("the effective ontology source advanced past the candidate pin")
    if not reusable or reports.keys() != set(names) or any(r["revision"] != revision for r in reports.values()):
        if reusable:
            for name, report in list(progress.items()):
                if report["revision"] != revision:
                    del progress[name]
        else:
            progress = {}
        progress[primary] = source
        for name in names:
            if name not in progress:
                report = fetch_typed_ontology(name)
                if report["revision"] != revision:
                    raise CohortMoved("the effective ontology source changed during scoped acquisition")
                progress[name] = report
        reports = {name: progress[name] for name in names}
        as_of, _, _ = head_probe(primary)
        if as_of["incarnation"] != store.incarnation:
            raise PlugError("snapshot_mismatch", "the ontology source belongs to another ledger", True)
        source = fetch_typed_ontology(primary, as_of)
        if source["revision"] != revision or revision > as_of["revision"]:
            raise CohortMoved("the effective ontology source changed before the blocker sweep")
    sweep_pin, _, _ = head_probe(primary)
    if sweep_pin["incarnation"] != as_of["incarnation"]:
        raise PlugError("snapshot_mismatch", "the ontology source belongs to another ledger", True)
    if sweep_pin != as_of:
        raise CohortMoved("the ledger advanced while confirming the effective ontology source")
    # The marked catalog checks all scopes against one protected source and
    # resolves each overlay from the sealed scope mapping. The scoped probe
    # bracketed by matching head probes binds the cached reports to the pin
    # before the blocker sweep starts.
    with store.lock:
        if generation != store.contract_generation:
            raise PlugError("scope_changed", "ontology belongs to an earlier scope contract", True)
        reports = {**reports, primary: source}
        store.ontology_reports = reports
        store.cohort_ontology_progress = {}
        return ProjectRefresh(sweep_pin, names, ontologies=reports)


def refresh_project(name, as_of, blocked, *, typed_ontology=None):
    """Stage a complete scope read without exposing it to the HTTP threads."""
    reply = typed_ontology
    if typed_ontology is None:
        with store.lock:
            previous = store.projects.get(name) or {}
            onto, onto_at = previous.get("ontology"), previous.get("ontologyAt") or 0
        if onto is None or time.time() - onto_at > 600:
            reply = read_ontology_report(name)
    items = fetch_records(name, as_of)
    if reply is not None:
        onto = effective_ontology(reply, items)
        onto_at = time.time()
    return {"raw": items, "blocked": blocked, "ontology": onto, "ontologyAt": onto_at,
            "head": max((item.get("revision") or 0 for item in items), default=None),
            "fetchedAt": now_iso(), "fullAt": time.time(), "error": None}


class ProjectRefresh:
    """A bounded set of same-pin reads, committed together after the last scope."""
    def __init__(self, as_of, names, *, ontologies=None):
        self.generation = store.contract_generation
        self.as_of = as_of
        self.names = names
        self.pin_observed_at = time.monotonic()
        self.typed = store.contract_mode == "typed"
        self.blockers = {}
        self.ontologies = ontologies or {}
        self.staged = {}

    @property
    def blockers_pinned(self):
        return len(self.blockers) == len(self.names)

    def accepts(self, as_of, names):
        return (self.generation == store.contract_generation and self.names == names and self.as_of["incarnation"] == as_of["incarnation"]
                and (self.as_of == as_of or self.blockers_pinned))

    def advance(self):
        if self.generation != store.contract_generation:
            raise PlugError("scope_changed", "refresh belongs to an earlier scope contract", True)
        if self.typed and self.ontologies.keys() != set(self.names):
            raise PlugError("scope_ontology_unavailable", "incomplete effective ontology for the cohort", True)
        start = len(self.blockers)
        stop = len(self.names) if self.typed else start + BLOCKER_SCOPES_PER_POLL
        for name in self.names[start:stop]:
            self.blockers[name] = fetch_blocked(name, self.as_of)
        if len(self.blockers) < len(self.names):
            return False
        start = len(self.staged)
        for name in self.names[start:start + RECORD_SCOPES_PER_POLL]:
            self.staged[name] = refresh_project(name, self.as_of, self.blockers[name],
                                                typed_ontology=self.ontologies.get(name))
        return len(self.staged) == len(self.names)

    def commit(self):
        if self.staged.keys() != set(self.names):
            raise PlugError("incomplete_refresh", "waiting for all project reads at the record pin", True)
        with store.publication_lock:
            self._commit()

    def _commit(self):
        with store.lock:
            projects = dict(store.projects)
            observations = list(store.observed)
            previous_pin = store.global_rev
            history = dict(store.hist) if self.typed else None
        pin, incarnation = self.as_of["revision"], self.as_of["incarnation"]
        rewound = previous_pin is not None and pin < previous_pin
        transitions = []
        if self.typed:
            previous_members = cohort_record_versions(projects)
            members = cohort_record_versions(self.staged)
            admission = adapter._graph.CohortAdmission(members)
            previous_admission = adapter._graph.CohortAdmission(previous_members)

            def local_links(scope, records):
                return {ident: links for ident, revision in records.items()
                        if (links := retained_local_links(history, scope, ident, revision, incarnation)) is not None}

        retired = set()
        for name, image in self.staged.items():
            previous = projects.get(name) or {}
            items = image["raw"]
            empty = not items and not adapter.keep_empty_scope(name, store.hello)
            empty_count = previous.get("emptyCount", 0) + 1 if empty else 0
            if not rewound and previous.get("raw") != items:
                diff_options = {}
                if self.typed:
                    old_versions = previous_members.get(name, {})
                    old_links = local_links(name, old_versions)
                    new_links = local_links(name, members[name])
                    diff_options = {"admission": admission, "previous_admission": previous_admission,
                                    "old_local_links": old_links, "new_local_links": new_links}
                    if previous_pin is not None and previous_pin < pin:
                        for ident, after in members[name].items():
                            before = old_versions.get(ident)
                            if (before is not None and before <= previous_pin < after <= pin
                                    and (ident not in old_links or ident not in new_links)):
                                transitions.append([name, ident, before, after])
                store.diff(name, previous.get("raw"), items, image["ontology"],
                           observations=observations, **diff_options)
            if empty_count >= 3:
                retired.add(name)
                projects.pop(name, None)
                continue
            projects[name] = {**previous, **image, "emptyCount": empty_count}
        with store.lock:
            if (self.generation != store.contract_generation or store.incarnation != self.as_of["incarnation"]
                    or set(self.names) != store.known):
                raise PlugError("scope_changed", "the discovered scopes changed during refresh", True)
            observations = store.qualify_observations(observations, self.staged, self.as_of, typed=self.typed)
            store.projects = projects
            store.known.difference_update(retired)
            store.negative.update(dict.fromkeys(retired, time.time()))
            if observations != store.observed:
                store.observed = observations
                store.observed_source = ({"mode": "legacy", "generation": self.generation,
                                          "revision": self.as_of["revision"]} if not self.typed else None)
                store.observed_dirty = True
            for name, image in self.staged.items():
                for item in image["raw"]:
                    if history_key(item["id"], item["revision"], name) not in store.hist:
                        key = history_job_key(item["id"], name)
                        store.hist_queue[key] = (item["revision"], name, self.as_of["incarnation"])
            if self.typed:
                if transitions:
                    batch = {"time": now_iso(), "before": previous_pin, "after": pin,
                             "oldMembers": {scope: sorted(rows) for scope, rows in previous_members.items()},
                             "newMembers": {scope: sorted(rows) for scope, rows in members.items()},
                             "records": transitions[-LINK_TRANSITION_LIMIT:]}
                    store.link_transitions.append(batch)
                    store.link_transitions = store.link_transitions[-LINK_TRANSITION_BATCH_LIMIT:]
                    remaining = LINK_TRANSITION_LIMIT
                    for index in range(len(store.link_transitions) - 1, -1, -1):
                        remaining -= len(store.link_transitions[index]["records"])
                        if remaining < 0:
                            store.link_transitions = store.link_transitions[index + 1:]
                            break
                    store.observed_dirty = True
                store.settle_link_transitions(members, pin)
                store.queue_link_history(self.staged)
            store.global_rev = pin
        for name in sorted(retired):
            log(f"retiring project {name}: no records in three consecutive reads")


def refresh_presence(names):
    generation = getattr(_read_context, "generation", store.contract_generation)
    for name in names:
        if generation != store.contract_generation:
            return
        transient = False
        try:
            if in_cooldown():
                if store.contract_mode != "typed":
                    return
                raise PlugError("cooldown", "presence unavailable", True)
            reply = point_rpc(generation, "presence.list", {}, name)
            pres = reply.get("presence") or []
            ok = True
        except PlugError as error:
            if generation != store.contract_generation:
                raise
            transient = store.contract_mode == "typed" and error.code != "scope_mismatch"
            pres, ok = None, False
        with store.lock:
            if generation != store.contract_generation:
                return
            p = store.projects.get(name)
            if p is None:
                continue
            # A failed sample can leave presence unchanged until its previous observation expires.
            if (transient and p.get("presenceOk")
                    and presence_sample_recent(p.get("presenceAt"), parse_time(now_iso()))):
                continue
            if ok != bool(p.get("presenceOk")) or (ok and (store.contract_mode == "typed" or pres != p.get("presence"))):
                store.rebuild_pending = True
            p["presence"] = pres if ok else []
            if ok:
                p["presenceAt"] = now_iso()
            p["presenceOk"] = ok


def typed_presence_intervals():
    with store.lock:
        return {
            name: PRESENCE_SECONDS if project["raw"] else TYPED_EMPTY_PRESENCE_SECONDS
            for name, project in store.projects.items() if project.get("raw") is not None
        }


def sample_poll_presence(last_presence, *, fresh_after=-math.inf):
    now = time.monotonic()
    if store.contract_mode != "typed":
        if now < last_presence.get(None, -math.inf) + PRESENCE_SECONDS:
            return last_presence
        with store.lock:
            names = sorted(n for n, p in store.projects.items() if p.get("raw") is not None)
        refresh_presence(names)
        return {None: now}

    intervals = typed_presence_intervals()
    names = []
    for name, interval in sorted(intervals.items()):
        sampled = last_presence.get(name, -math.inf)
        if sampled < fresh_after or now >= sampled + interval:
            names.append(name)
    if not names:
        return last_presence
    refresh_presence(names)
    updated = {name: last_presence[name] for name in intervals if name in last_presence}
    updated.update(dict.fromkeys(names, now))
    return updated


def sample_visible_presence(last_presence):
    with store.lock:
        if store.contract_mode != "typed" or not store.loaded_once:
            return last_presence
    sampled = sample_poll_presence(last_presence)
    if sampled != last_presence and store.rebuild_pending:
        safe_rebuild()
    return sampled


def sleep_after_poll_failure(backoff, last_presence):
    # A long read backoff must not push a scheduled presence sample out by
    # another polling interval. Wait out the remaining backoff after sampling.
    retry_at = time.monotonic() + backoff
    while PRESENCE_SECONDS > 0 and store.contract_mode == "typed" and store.loaded_once:
        due_at = min((last_presence.get(name, -math.inf) + interval
                      for name, interval in typed_presence_intervals().items()), default=math.inf)
        until_presence = due_at - time.monotonic()
        if until_presence >= retry_at - time.monotonic():
            break
        if until_presence > 0:
            time.sleep(until_presence)
        try:
            sampled = sample_visible_presence(last_presence)
        except PlugError:
            # The RPC path already fenced any authority change.
            return {}
        if sampled == last_presence:
            break
        last_presence = sampled
    remaining = retry_at - time.monotonic()
    if remaining > 0:
        time.sleep(remaining)
    return last_presence


def safe_rebuild():
    try:
        store.rebuild()
    except Exception:
        traceback.print_exc()


def poll_loop():
    backoff = 0
    last_hello = 0
    last_presence = {}
    pending_refresh = None
    typed_step = min(TYPED_POLL_SECONDS, TYPED_REFRESH_STEP_SECONDS)
    while True:
        attempt_at = time.monotonic()
        generation = None
        try:
            if not store.hello or time.time() - last_hello > 300:
                handshake()
                last_hello = time.time()
            if store.contract_mode == "typed" and store.loaded_once:
                generation = _read_context.generation = store.contract_generation
                last_presence = sample_visible_presence(last_presence)
            # Finish already pinned record reads before risking a current-only
            # inventory read. The next cohort still uses the refreshed roster.
            records_pinned = (pending_refresh is not None
                              and pending_refresh.blockers_pinned
                              and pending_refresh.generation == store.contract_generation)
            if store.contract_mode == "typed" and not records_pinned and (
                    not store.inventory or time.monotonic() - store.inventory_at >= DISCOVERY_SECONDS):
                generation = _read_context.generation = store.contract_generation
                refresh_inventory()
            with store.lock:
                generation = _read_context.generation = store.contract_generation
                typed = store.contract_mode == "typed"
                if typed:
                    if not store.known:
                        raise PlugError("scope_changed", "waiting for an authorized typed inventory", True)
                    primary = min(store.known)
                elif store.contract_mode == "legacy":
                    primary = adapter.default_scope(store.hello)
                    if not primary:
                        raise PlugError("scope_mode_unknown", "legacy head probe requires a default project")
                else:
                    raise PlugError("scope_changed", "waiting for a confirmed scope contract", True)
            # Intermediate record batches only query history at the confirmed
            # pin. Probe again before publishing to detect a new head or ledger.
            if (typed and records_pinned and pending_refresh.generation == generation
                    and len(pending_refresh.staged) + RECORD_SCOPES_PER_POLL < len(pending_refresh.names)):
                as_of = pending_refresh.as_of
            else:
                as_of, _, _ = head_probe(primary)
            with store.publication_lock:
                if generation != store.contract_generation:
                    raise PlugError("scope_changed", "discarded a head from the prior scope contract", True)
                if store.contract_mode == "typed" and store.incarnation and as_of["incarnation"] != store.incarnation:
                    with store.lock:
                        store.retire_contract()
                    raise PlugError("scope_changed", "scope inventory belongs to the prior ledger", True)
                store.set_incarnation(as_of["incarnation"])
            with store.lock:
                store.last_check_at = now_iso()
                names = sorted(store.known)
                if typed and store.loaded_once and store.global_rev != as_of["revision"]:
                    store.wait_for_cohort(TYPED_COHORT_WAIT_REASON)
                need = (pending_refresh is not None or as_of["revision"] != store.global_rev or
                        any(n not in store.projects or store.projects[n].get("error") for n in names) or
                        any(time.time() - (p.get("fullAt") or 0) > FULL_REFRESH_SECONDS for p in store.projects.values()))
            changed = False
            fresh_presence_after = -math.inf
            if need:
                if pending_refresh is None or not pending_refresh.accepts(as_of, names):
                    if typed:
                        pending_refresh = prepare_typed_refresh(as_of, names, primary, generation)
                        as_of = pending_refresh.as_of
                    else:
                        pending_refresh = ProjectRefresh(as_of, names)
                # A catch-up spanning several revisions can follow a write
                # swarm. Refresh every scope sampled before the captured pin.
                if (typed and store.loaded_once and store.global_rev is not None
                        and pending_refresh.as_of["revision"] - store.global_rev >= TYPED_PRESENCE_CATCHUP_REVISIONS):
                    fresh_presence_after = pending_refresh.pin_observed_at
                if not pending_refresh.advance():
                    with store.lock:
                        if generation != store.contract_generation:
                            raise PlugError("scope_changed", "partial refresh belongs to the prior contract", True)
                        stale = bool(store.loaded_once or store.persisted_snapshot)
                        first_pending = stale and not store.error
                        sample = typed and store.loaded_once and not store.error
                        waiting = "waiting for all projects to confirm the new graph revision"
                        if sample:
                            first_pending = not (store.published_plug or {}).get("refreshing")
                            store.wait_for_cohort(waiting)
                        elif first_pending and not typed:
                            store.error_since = now_iso()
                            store.error = f"refreshing: {waiting}"
                    if sample:
                        last_presence = sample_poll_presence(last_presence, fresh_after=fresh_presence_after)
                    if first_pending or (sample and store.rebuild_pending):
                        store.rebuild()
                    store.bump_status()
                    # Blockers already confirmed this pin. Give backfill a
                    # turn between pinned record batches without waiting for
                    # the next current-read retry slot.
                    time.sleep(min(typed_step, TYPED_RECORD_STEP_SECONDS) if typed else POLL_SECONDS)
                    continue
                pending_refresh.commit()
                pending_refresh = None
                changed = True
            store.persist_observed()
            with store.lock:
                if generation != store.contract_generation:
                    raise PlugError("scope_changed", "completed refresh belongs to the prior contract", True)
                behind = store.global_rev != as_of["revision"]
                if behind and not typed:
                    store.loaded_once = True
                    store.last_ok_at = now_iso()
                    store.error_since = store.error_since or now_iso()
                    store.error = "refreshing: the published graph is behind the last observed Plug revision"
            if behind and not typed:
                store.rebuild()
                store.bump_status()
                time.sleep(POLL_SECONDS)
                continue
            last_presence = sample_poll_presence(last_presence, fresh_after=fresh_presence_after)
            if typed:
                store.finish_typed_poll(generation, behind=behind, changed=changed)
            else:
                with store.lock:
                    if generation != store.contract_generation:
                        raise PlugError("scope_changed", "refresh belongs to an earlier scope contract", True)
                    was_error = store.error is not None
                    first = not store.loaded_once
                    store.error = None
                    store.error_details = {}
                    store.error_since = None
                    store.last_ok_at = now_iso()
                    store.loaded_once = True
                    pending = store.rebuild_pending
                if changed or was_error or first or pending:
                    store.rebuild()
            store.bump_status()
            backoff = 0
            # The captured cohort advanced the board but already has a newer
            # observed head waiting. Yield before looking for the next pin.
            time.sleep((0 if behind else TYPED_POLL_SECONDS) if typed else POLL_SECONDS)
        except PlugError as e:
            if e.code == "scope_changed" or (e.code in ("scope_selector_removed", "-32059") and
                    getattr(_read_context, "generation", None) not in (None, store.contract_generation)
                    and store.contract_mode is not None):
                pending_refresh = None
                last_presence = {}
                continue
            if isinstance(e, CohortMoved) and generation == store.contract_generation:
                pending_refresh = None
                with store.lock:
                    first_pending = (store.loaded_once and not store.error
                                     and not (store.published_plug or {}).get("refreshing"))
                    if store.loaded_once:
                        store.wait_for_cohort("waiting for a stable ledger revision")
                if first_pending:
                    safe_rebuild()
                    store.bump_status()
                # Time spent reading this failed cohort counts toward the retry
                # interval. Start on the new head promptly after a long sweep.
                time.sleep(max(0, attempt_at + typed_step - time.monotonic()))
                continue
            with store.lock:
                if generation not in (None, store.contract_generation):
                    pending_refresh = None
                    last_presence = {}
            if e.code not in ("busy", "cooldown", "console_busy", "unreachable"):
                pending_refresh = None
            backoff = min(60, max(5, backoff * 2 or 5))
            with store.lock:
                if store.error is None:
                    store.error_since = now_iso()
                store.error = f"{e.code}: {e.message}"
                store.error_details = getattr(e, "details", {})
                store.last_check_at = now_iso()
            log(f"plug read failed ({e}); retrying in {backoff}s")
            safe_rebuild()
            store.bump_status()
            last_presence = sleep_after_poll_failure(backoff, last_presence)
        except Exception as e:  # never leave the board claiming to be live after an unexpected failure
            pending_refresh = None
            traceback.print_exc()
            with store.lock:
                if store.error is None:
                    store.error_since = now_iso()
                store.error = f"internal: {e.__class__.__name__}"
                store.error_details = {}
            safe_rebuild()
            store.bump_status()
            time.sleep(10)
        finally:
            _read_context.__dict__.pop("generation", None)


# --------------------------------------------------------------------------
# Project discovery
# --------------------------------------------------------------------------

def slug(name):
    return re.sub(r"[^a-z0-9]+", "-", (name or "").lower()).strip("-")


def ontology_seeds(store):
    src = None
    try:
        with open(PLUG_CONFIG) as f:
            m = re.search(r"(?m)^ontology:[ \t]*\n(?:[ \t]+.*\n)*?[ \t]+source:[ \t]*([^\s#]+)", f.read())
        src = m.group(1).strip("'\"") if m else None
    except OSError:
        pass
    seeds = set()
    if src and store.incarnation and store.global_rev:
        try:
            res = rpc("history.get", {"ref": {"id": src}, "asOf": {"incarnation": store.incarnation, "revision": store.global_rev}},
                      project=adapter.default_scope(store.hello))
            seeds |= {k for k in ((res.get("body") or {}).get("overlays") or {}) if isinstance(k, str)}
        except PlugError as e:
            log("ontology overlay discovery failed:", e)
    return seeds, src


def paseo_names():
    try:
        out = subprocess.run(["paseo", "workspace", "ls", "--json"], capture_output=True, timeout=60, text=True)
        return {n for n in (slug(w.get("name")) for w in json.loads(out.stdout or "[]") if isinstance(w, dict)) if n}
    except (OSError, ValueError, subprocess.SubprocessError) as e:
        log("paseo discovery unavailable:", e)
        return None


def discovery_loop():
    """Schedule one adapter sweep at a time while Plug is available."""
    scheduled_generation = None
    last = 0.0
    while True:
        try:
            with store.lock:
                generation = store.contract_generation
                if scheduled_generation != generation:
                    persisted = parse_time(store.discovery.get("lastSweepAt"))
                    last = persisted.timestamp() if persisted else 0.0
                    scheduled_generation = generation
                due = (store.contract_mode == "legacy" and store.global_rev is not None
                       and not store.error and not in_cooldown() and time.time() - last >= DISCOVERY_SECONDS)
                if due:
                    selected = adapter
                    last = time.time()
                    _read_context.generation = generation
                    store.discovery["running"] = True
            if not due:
                time.sleep(5)
                continue
            selected.discover_scopes(store)
            with store.lock:
                if generation != store.contract_generation:
                    continue
                store.discovery["running"] = False
                store.persist_projects()
        except Exception:
            traceback.print_exc()
            with store.lock:
                if generation != store.contract_generation:
                    continue
                store.discovery["running"] = False
            time.sleep(30)
        finally:
            _read_context.__dict__.pop("generation", None)


# --------------------------------------------------------------------------
# Per-record history backfill
# --------------------------------------------------------------------------

def retry_history(previous, error):
    attempts = previous[0]
    now = time.monotonic()
    if error.code in ("console_busy", "cooldown"):
        return attempts, now + 1
    if error.retryable and attempts < len(HISTORY_RETRY_DELAYS):
        return attempts + 1, now + HISTORY_RETRY_DELAYS[attempts]
    return None


def legacy_replay_link_state(event, body):
    if body.get("project", event["project"]) != event["project"]:
        return None
    links = body.get("links", [])
    if not isinstance(links, list):
        return None
    pair = event["id"], event.get("to"), event.get("linkKind")
    matching = [link for link in links if typed_link_identity(link, event["id"]) == pair]
    return any(typed_link_may_be_local(link) for link in matching)


def verify_replay_event(replay, work, ontology, reopen_verified):
    event, scope, reopen = work["event"], work["scope"], work["reopen"]
    ident, pin = event["id"], work["limit"]
    if event.get("kind") == "closed":
        if reopen:
            if not reopen_verified:
                return None
            pin, body = replay.read(scope, ident, pin - 1)
        else:
            exact, body = replay.read(scope, ident, pin)
            if exact != pin:
                return None
        if (body is None or (reopen and body.get("status") != reopen["from"])
                or not store._matches_legacy_close(event, body, ontology)):
            return None
        return pin
    prior = event.get("_previousRevision")
    if prior is None and replay.unversioned and pin > 0:
        _, before = replay.read(scope, ident, pin - 1)
    elif type(prior) is int and 0 <= prior < pin:
        before_pin, before = replay.read(scope, ident, prior, floor_ceiling=pin - 1)
        if before_pin != prior:
            return None
    else:
        return None
    if before is None:
        return None
    after_pin, after = replay.read(scope, ident, pin)
    if after_pin != pin:
        return None
    if event.get("kind") == "link":
        expected = {"added": (False, True), "removed": (True, False)}.get(event.get("op"))
        if (legacy_replay_link_state(event, before), legacy_replay_link_state(event, after)) == expected:
            return pin
        return None
    confirmed = []
    store.diff(event["project"], [before], [after], ontology, observations=confirmed,
               legacy_adapter=LegacyPlugAdapter())
    dimensions = ("kind", "field", "from", "to", "fieldType", "added", "removed", "op", "linkKind")
    if any(all(event.get(field) == candidate.get(field) for field in dimensions) for candidate in confirmed):
        return pin
    return None


def typed_history_ready():
    published = store.published_plug or {}
    return (store.contract_mode == "typed" and store.loaded_once and not store.error
            and (published.get("incarnation"), published.get("revision"), published.get("contractGeneration"))
            == (store.incarnation, store.global_rev, store.contract_generation))


def replay_one_feed_event():
    with store.lock:
        replay = store.feed_replay
        if not replay or not typed_history_ready() or not replay.matches(
                store, {"incarnation": store.incarnation, "revision": store.global_rev}):
            return False
        task = replay.next()
        if not task:
            return False
        index, work = task
        scope, event, reopen = work["scope"], work["event"], work["reopen"]
        ontology = store.projects[scope]["ontology"]
        reopen_verified = reopen and any(
            observed.get("_legacyReplayOrder") == reopen["index"]
            and observed["project"] == scope and observed["id"] == event["id"] for observed in store.observed
        )
    retry, error = None, None
    try:
        pin = verify_replay_event(replay, work, ontology, reopen_verified)
    except PlugError as failure:
        error = failure
        pin = None
        retry = retry_history(replay.retries.get(index, (0, 0)), error)
    with store.publication_lock, store.lock:
        # A cohort commit removes lost members and invalid pins from this
        # queue. A roster or authority change discards the whole queue.
        if (store.feed_replay is not replay or replay.pending.get(index) is not work
                or not typed_history_ready() or not replay.matches(
                    store, {"incarnation": store.incarnation, "revision": store.global_rev})
                or (store.projects.get(scope) or {}).get("ontology") != ontology):
            return True
        if retry:
            replay.retries[index] = retry
            return True
        replay.remove(index)
        if not replay.pending:
            store.feed_replay = None
        store.observed_dirty = True
        if pin is not None:
            mapped = mapped_feed_event(event, scope, pin, index)
            if mapped["kind"] == "link":
                mapped.update(_localLink=True, _linkProofIncarnation=replay.authority["incarnation"])
            pos = next((i for i, other in enumerate(store.observed)
                        if other.get("_legacyReplayOrder", math.inf) > index), len(store.observed))
            store.observed.insert(pos, mapped)
            store.observed = store.observed[-5000:]
            store.rebuild_pending = True
        else:
            log(f"skipping a legacy feed occurrence: {error.code if error else 'history proof did not match'}")
    return True


def _backfill_history_job(job, generation, *, defer_retry=False):
    key, value = job
    rev, project, inc = value
    item_id = key[1] if isinstance(key, tuple) else key
    link_proof = isinstance(key, tuple) and len(key) == 3
    with store.lock:
        if generation != store.contract_generation or store.hist_queue.get(key) != value:
            return False
        typed = typed_scope_mode()
        records = (store.projects.get(project) or {}).get("raw")
        expected_key = (project, item_id, rev) if typed and link_proof else history_job_key(item_id, project)
        if (inc != store.incarnation or key != expected_key
                or (typed and not any(r.get("id") == item_id
                                      and (r["revision"] >= rev if link_proof else r["revision"] == rev)
                                      for r in records or []))):
            store.hist_queue.pop(key, None)
            store.hist_retries.pop(key, None)
            return False
        cache_key = history_key(item_id, rev, project)
        # Renewing an old cache entry for a still-current record may use
        # the normal floor repair. Superseded proofs require the older pin.
        cohort_pin = store.global_rev
        if link_proof and not any(r["id"] == item_id and r["revision"] == rev for r in records or []):
            cohort_pin = None
        source_pin = store.hist_transition_pins.get((project, item_id, rev)) if typed else None
        previous = store.hist_retries.get(key, {}).get(value, (0, 0))
    retry = None
    try:
        entry = read_history_entry(item_id, rev, project, inc, generation, typed=typed, cohort_pin=cohort_pin,
                                   source_pin=source_pin)
    except PlugError as error:
        if error.retryable:
            if not defer_retry:
                raise
            retry = retry_history(previous, error)
            if retry is None:
                # Leave this version pending beyond the initial retry window.
                retry = (len(HISTORY_RETRY_DELAYS) + 1, time.monotonic() + HISTORY_SLOW_RETRY_SECONDS)
        else:
            entry = {"inc": inc, "time": None, "base": True, "error": error.code, "comments": []}
            if typed:
                entry["linkErrorPin"] = rev if source_pin is None else source_pin
    with store.lock:
        if (generation != store.contract_generation or inc != store.incarnation
                or store.hist_queue.get(key) != value
                or (typed and records is not (store.projects.get(project) or {}).get("raw"))):
            return False
        if retry:
            store.hist_retries[key] = {value: retry}
            return True
        if typed and entry.get("error"):
            cached = store.hist.get(cache_key)
            if cached and cached.get("inc") == inc and not cached.get("error"):
                entry = {**cached, "linkProofError": entry["error"], "linkErrorPin": entry["linkErrorPin"]}
        store.cache_history_entry(item_id, rev, project, entry)
        store.hist_queue.pop(key, None)
        store.hist_retries.pop(key, None)
    return True


def history_loop():
    """Time-slice Changes proofs with current per-record backfill."""
    last_persist = time.time()
    last_rebuild = time.time()
    next_slow_retry = 0.0
    while True:
        try:
            with store.lock:
                typed = store.contract_mode == "typed"
                blocked = store.error or (typed and not typed_history_ready())
            if blocked or in_cooldown():
                time.sleep(2)
                continue
            _read_context.background_history = typed
            replayed = typed and replay_one_feed_event()
            with store.lock:
                generation = store.contract_generation
                if typed and typed_history_ready():
                    now = time.monotonic()
                    job, slow_job = None, None
                    slow_due = math.inf
                    for key, value in store.hist_queue.items():
                        attempts, due = store.hist_retries.get(key, {}).get(value, (0, 0))
                        if due > now:
                            continue
                        if attempts <= len(HISTORY_RETRY_DELAYS):
                            job = key, value
                            break
                        if now >= next_slow_retry and due < slow_due:
                            slow_job, slow_due = (key, value), due
                    # Prioritize initial work and share one slow retry budget
                    # across records so a pileup cannot flood the read lane.
                    if job is None and slow_job is not None:
                        job = slow_job
                        next_slow_retry = now + HISTORY_SLOW_RETRY_SPACING
                elif not typed and store.contract_mode != "typed":
                    job = max(store.hist_queue.items(), key=lambda kv: kv[1][0], default=None)
                else:
                    job = None
            if job:
                _backfill_history_job(job, generation, defer_retry=typed)
            idle = not (job or replayed)
            if idle or time.time() - last_rebuild > (1 if replayed else 3):
                with store.publication_lock:
                    if typed:
                        with store.lock:
                            if store.link_proofs_changed and typed_history_ready():
                                if store.link_transitions and store.settle_link_transitions(
                                        cohort_record_versions(store.projects), store.global_rev):
                                    store.queue_link_history(store.projects)
                                store.link_proofs_changed = False
                    if store.rebuild_pending and store.loaded_once and (not typed or typed_history_ready()):
                        store.rebuild()
                if typed:
                    store.persist_observed()
                last_rebuild = time.time()
            if idle or time.time() - last_persist > 30:
                store.persist_hist()
                last_persist = time.time()
            time.sleep(1 if idle else 0.02)
        except PlugError:
            time.sleep(5)
        except Exception:
            traceback.print_exc()
            time.sleep(5)
        finally:
            _read_context.__dict__.pop("background_history", None)


# --------------------------------------------------------------------------
# Issue detail (coalesced per issue revision)
# --------------------------------------------------------------------------

_detail_locks = {}
_detail_guard = threading.Lock()
LEASE_TTL = 60


def read_optional_lease(generation, project, item_id, revision, typed):
    try:
        result = point_rpc(generation, "bead.get", {"id": {"id": item_id}}, project, queue_deadline=20)
    except PlugError as error:
        if _global_admission_denied(error) or error.code in ("forbidden", "scope_changed", "plug_auth_config"):
            raise
        return None
    if not isinstance(result, dict):
        return None
    if typed:
        # bead.get follows the live head. Its lease applies only to the same
        # record revision as the pinned history already loaded for this page.
        bead = result.get("bead")
        if (not isinstance(bead, dict) or bead.get("id") != item_id
                or type(bead.get("revision")) is not int or bead["revision"] != revision):
            return None
    lease = result.get("lease")
    if lease is None:
        return {}
    return lease if isinstance(lease, dict) else None


def issue_detail(item_id, project, want_lease, *, canonical=False):
    _sync_credential()
    with store.lock:
        records = (store.projects.get(project) or {}).get("raw") or []
        if canonical:
            raw = next((r for r in records if adapter.record_uri(r, project) == item_id), None)
        else:
            raw = next((r for r in records if r.get("id") == item_id), None)
        if raw is None:
            return None
        inc = store.incarnation
        rev = raw.get("revision")
        item_id = raw["id"]
        generation = store.contract_generation
        typed = typed_scope_mode()
        pin = store.global_rev
        snapshot = store.snapshot
        key = history_key(item_id, rev, project)
        job_key = history_job_key(item_id, project)
        record_uri = adapter.record_uri(raw, project) if typed else None
        scope_uri = adapter.scope_uri(project) if typed else None

    def require_current():
        # Called under the store lock before a cache hit or after a point read.
        if generation != store.contract_generation or inc != store.incarnation:
            raise PlugError("scope_changed", "the Plug scope contract changed during the detail read", True)
        if typed:
            published = store.published_plug or {}
            if ((published.get("incarnation"), published.get("revision"), published.get("contractGeneration"))
                    != (inc, pin, generation) or store.global_rev != pin
                    or records is not (store.projects.get(project) or {}).get("raw")):
                raise PlugError("snapshot_mismatch", "the selected scope snapshot changed during the detail read", True)

    if typed:
        with store.lock:
            require_current()
        # A same-head authorization refresh may have staged new members before
        # publication. Require a matching row in the published image too.
        members = json.loads(snapshot).get("items") or []
        if not any((r.get("project"), r.get("id"), r.get("revision")) == (project, item_id, rev)
                   for r in members):
            return None
        if not record_uri or not scope_uri:
            return None

    lock_key = (generation, inc, key)
    with _detail_guard:
        if len(_detail_locks) > 500:
            _detail_locks.clear()
        lk = _detail_locks.setdefault(lock_key, threading.Lock())
    with lk:
        with store.lock:
            require_current()
            h = store.hist.get(key)
        if not h or h.get("inc") != inc or (typed and h.get("error")):
            h = read_history_entry(item_id, rev, project, inc, generation, typed=typed, detail=True, cohort_pin=pin)
            with store.lock:
                require_current()
                store.cache_history_entry(item_id, rev, project, h)
                if store.hist_queue.get(job_key) == (rev, project, inc):
                    store.hist_queue.pop(job_key, None)
                    store.hist_retries.pop(job_key, None)
        lease, lease_at = None, None
        if want_lease:
            ck = (inc, project, item_id, rev) if typed else (inc, item_id, rev)
            with store.lock:
                require_current()
                cached = store.lease_cache.get(ck)
            if cached and time.time() - cached[0] < LEASE_TTL:
                lease_at, lease = cached
            elif not in_cooldown():
                lease = read_optional_lease(generation, project, item_id, rev, typed)
                if lease is not None:
                    lease_at = time.time()
                    with store.lock:
                        require_current()
                        if len(store.lease_cache) > 200:
                            store.lease_cache.clear()
                        store.lease_cache[ck] = (lease_at, lease)
    sf = source_fields(raw.get("metadata"))
    extra = {}
    for k in ("notes", "design", "acceptance_criteria", "external_ref", "spec_id", "created_by"):
        v = clean_str(sf.get(k))
        if v:
            extra[k] = v[:8000] if isinstance(v, str) else v
    detail = {"id": item_id, "project": project, "revision": rev, "incarnation": inc,
              "comments": h.get("comments") or [], "versionTime": h.get("time"), "imported": extra,
              "lease": lease, "leaseCheckedAt": iso(datetime.fromtimestamp(lease_at, timezone.utc)) if lease_at else None}
    if COMMENTS_ENABLED:
        detail["canComment"] = True
    if typed:
        detail.update({"recordId": record_uri, "scopeNode": scope_uri, "contractGeneration": generation})
    _sync_credential()
    with store.lock:
        require_current()
        return detail


def append_comment(request):
    if not COMMENTS_ENABLED:
        raise PlugError("forbidden", "Comments are disabled on this console.")
    fields = {"id", "project", "body", "requestId", "bootId", "incarnation", "contractGeneration"}
    if (not isinstance(request, dict) or request.keys() != fields
            or not all(isinstance(request[key], str) and request[key].strip() for key in fields - {"contractGeneration"})
            or type(request["contractGeneration"]) is not int
            or not re.fullmatch(r"[a-f0-9]{32}", request["requestId"])):
        raise PlugError("invalid_params", "A comment needs text and a valid issue, project and request ID.")
    project, ident = request["project"], request["id"]

    def check_target():
        # Recheck after the RPC queue wait. Only a published record in this
        # scope is eligible, and the scoped write also enforces Plug's current permissions.
        with store.lock:
            published = store.published_plug or {}
            if (not store.loaded_once or published.get("restored") or not store.incarnation or request["bootId"] != BOOT_ID
                    or request["incarnation"] != store.incarnation or published.get("incarnation") != store.incarnation
                    or request["contractGeneration"] != store.contract_generation
                    or published.get("contractGeneration") != store.contract_generation
                    or store.contract_mode not in ("typed", "legacy")):
                raise PlugError("scope_changed", "Reload the issue to post to the current ledger.")
            records = (store.projects.get(project) or {}).get("raw") or ()
            if (not any(row["id"] == ident for row in records)
                    or not any(row["id"] == ident and row["project"] == project
                               for row in json.loads(store.snapshot).get("items", ()))):
                raise PlugError("not_found", "This issue is no longer available in the selected project.")

    params = {"id": {"id": ident}, "body": request["body"],
              "_meta": {"idempotencyKey": request["requestId"], "return": "minimal"}}
    result = _scoped_rpc("bead.comment", params, project, RPC_TIMEOUT, 10, check_target=check_target)
    outcomes = result.get("results")
    if (type(result.get("revision")) is not int or result["revision"] < 1
            or not isinstance(outcomes, list) or len(outcomes) != 1 or not isinstance(outcomes[0], dict)
            or outcomes[0].get("ref") != {"id": ident}):
        raise PlugError("bad_response", "Plug did not confirm the comment. Retry to check the same submission.", True)
    return {"revision": result["revision"]}


# --------------------------------------------------------------------------
# Access control
# --------------------------------------------------------------------------

_whois_cache = {}


def tailscale_login(ip):
    hit = _whois_cache.get(ip)
    if hit and time.time() - hit[0] < 600:
        return hit[1]
    login = None
    try:
        out = subprocess.run(["tailscale", "whois", "--json", ip], capture_output=True, timeout=5, text=True)
        login = ((json.loads(out.stdout or "{}").get("UserProfile") or {}).get("LoginName") or "").lower() or None
    except (OSError, ValueError, subprocess.SubprocessError):
        login = None
    if len(_whois_cache) > 256:
        _whois_cache.clear()
    _whois_cache[ip] = (time.time(), login)
    return login


def client_allowed(ip):
    try:
        addr = ipaddress.ip_address(ip.split("%")[0])
    except ValueError:
        return False, None
    if addr.is_loopback:
        return True, "loopback"
    if not ALLOW_LOGINS:
        return False, None
    login = tailscale_login(str(addr))
    return (login in ALLOW_LOGINS), login


# --------------------------------------------------------------------------
# HTTP
# --------------------------------------------------------------------------

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml", ".woff2": "font/woff2", ".json": "application/json", ".png": "image/png",
}
SECURITY_HEADERS = {
    # Inline style attributes carry computed colours and widths; scripts stay 'self' only.
    "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; "
                               "connect-src 'self'; font-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
}


def allowed_hosts():
    hosts = {"127.0.0.1", "localhost", "[::1]"} | set(EXTRA_HOSTS)
    hosts |= {b.lower() for b in BIND if b not in ("0.0.0.0", "::")}
    try:
        hn = os.uname().nodename.lower()
        hosts |= {hn, hn.split(".")[0]}
    except OSError:
        pass
    return hosts


ALLOWED_HOSTS = allowed_hosts()
_streams = {"n": 0}
_streams_lock = threading.Lock()


class Handler(BaseHTTPRequestHandler):
    server_version = "plug-console"
    sys_version = ""
    protocol_version = "HTTP/1.1"
    timeout = 30  # deadline for each socket read/write, including request headers

    def log_message(self, fmt, *args):
        if os.environ.get("PLUG_CONSOLE_ACCESS_LOG") == "1":
            log("http", self.address_string(), fmt % args)

    def end_headers(self):
        self.send_header("Cache-Control", "private, no-store")
        for name, value in SECURITY_HEADERS.items():
            self.send_header(name, value)
        super().end_headers()

    def admit(self):
        host = (self.headers.get("Host") or "").lower()
        name = host.split("]")[0] + "]" if host.startswith("[") else host.rsplit(":", 1)[0]
        if name not in ALLOWED_HOSTS:
            self.send_error(421, "Unknown host")
            return False
        ok, who = client_allowed(self.client_address[0])
        if not ok:
            body = f"This console is private. Tailscale identity {who or 'unknown'} is not allowed.\n".encode()
            self.send_bytes(403, body, "text/plain; charset=utf-8")
            return False
        return True

    def send_bytes(self, code, body, ctype, extra=None, gz=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        if gz is not None and "gzip" in (self.headers.get("Accept-Encoding") or ""):
            body = gz
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_json(self, code, value, extra=None):
        body = json.dumps(value, separators=(",", ":")).encode()
        gz = gzip.compress(body, 5) if len(body) > 2048 else None
        self.send_bytes(code, body, "application/json", extra, gz)

    def not_modified(self, etag, extra=None):
        if self.headers.get("If-None-Match") != etag:
            return False
        self.send_response(304)
        self.send_header("ETag", etag)
        for name, value in (extra or {}).items():
            self.send_header(name, value)
        self.end_headers()
        return True

    def do_HEAD(self):
        if urlparse(self.path).path == "/api/stream":
            return self.send_error(405, "Use GET for the stream")
        self.do_GET()

    def do_POST(self):
        self.close_connection = True
        if self.path != "/api/comments" or not COMMENTS_ENABLED:
            return self.send_error(405, "Method not allowed")
        if not self.admit():
            return
        # Browsers set Origin on a POST. Include the port in the comparison,
        # since another service can share the same loopback or tailnet host.
        host = self.headers.get("Host", "")
        if self.headers.get("Origin") not in ("http://" + host, "https://" + host):
            return self.send_json(403, {"error": "Post comments from this console."})
        if self.headers.get_content_type() != "application/json":
            return self.send_json(415, {"error": "Expected a JSON comment."})
        size = self.headers.get("Content-Length", "")
        if (self.headers.get("Transfer-Encoding") or not re.fullmatch(r"[0-9]{1,8}", size)
                or int(size) > 131072):
            return self.send_json(413, {"error": "The comment request exceeds 128 KiB or has no valid length."})
        try:
            data = json.loads(self.rfile.read(int(size)).decode("utf-8"))
            result = append_comment(data)
        except (ValueError, RecursionError):
            return self.send_json(400, {"error": "Invalid comment JSON."})
        except PlugError as error:
            status = {"invalid_params": 400, "forbidden": 403, "unauthorized": 403, "not_found": 404,
                      "scope_changed": 409, "idempotency_key_reused": 409}.get(error.code, 503 if error.retryable else 422)
            return self.send_json(status, {"error": error.message})
        self.send_json(200, result)

    def do_PUT(self):
        self.send_error(405, "Method not allowed")

    do_DELETE = do_PATCH = do_PUT

    def do_GET(self):
        if not self.admit():
            return
        url = urlparse(self.path)
        path = url.path
        try:
            if path in ("/api/snapshot", "/api/graph", "/api/status", "/api/issue", "/api/health", "/api/stream"):
                try:
                    _sync_credential()
                except PlugError:
                    # The configuration failure already withdrew the old image.
                    pass
            if path in ("/api/snapshot", "/api/graph"):
                with store.lock:
                    store.expire_public_presence()
                    pair = {"Plug-Snapshot-ETag": store.etag}
                    if path == "/api/snapshot":
                        etag, body, gz = store.etag, store.snapshot, store.snapshot_gz
                        content_type = "application/json"
                    else:
                        etag, body, gz = store.domain_graph_etag, store.domain_graph, store.domain_graph_gz
                        content_type = "application/ld+json"
                if self.not_modified(etag, pair):
                    return
                self.send_bytes(200, body, content_type, {"ETag": etag, **pair}, gz)
            elif path == "/api/ontology":
                try:
                    report = browser_ontology(parse_qs(url.query, keep_blank_values=True))
                except PlugError as error:
                    status = {"invalid_params": 400, "forbidden": 403, "not_found": 404,
                              "unsupported": 409}.get(error.code, 503)
                    return self.send_json(status, {"error": error.message})
                self.send_json(200, report)
            elif path in ("/api/ui", "/api/ui-graph"):
                # The UI graph is a local, read-only JSON-LD file. Reloading is
                # mtime based and retains the last valid document on a typo so
                # an edit cannot turn the console into a blank page.
                document, revision, error = ui_graph.response()
                if document is None:
                    return self.send_json(503, {"error": error or "UI graph unavailable", "retryable": True})
                payload = {**document, "ui:revision": revision}
                if error:
                    # Keep the last valid graph available so the workspace
                    # stays navigable, while making the invalid edit visible
                    # to the compiler and browser instead of silently
                    # presenting stale configuration as current.
                    payload["ui:error"] = error
                body = json.dumps(payload, separators=(",", ":")).encode()
                etag = '"ui-%d-%s"' % (revision, hashlib.sha1(body).hexdigest()[:10])
                if self.not_modified(etag):
                    return
                self.send_bytes(200, body, "application/ld+json", {"ETag": etag}, gzip.compress(body, 6))
            elif path == "/api/status":
                with store.lock:
                    status = {"plug": store.plug_status(), "version": store.version}
                self.send_json(200, status)
            elif path == "/api/stream":
                self.stream()
            elif path == "/api/issue":
                q = parse_qs(url.query)
                item_id = (q.get("id") or [""])[0]
                project = (q.get("project") or [""])[0]
                scope_uri = (q.get("scope") or [""])[0]
                if scope_uri and project:
                    return self.send_json(400, {"error": "choose one scope selector"})
                with store.lock:
                    if scope_uri:
                        project = next((key for key in store.projects if adapter.scope_uri(key) == scope_uri), None)
                    known = project in store.projects
                    ready = store.loaded_once
                if not item_id or not known:
                    if not ready:
                        return self.send_json(503, {"error": "still connecting to Plug", "retryable": True})
                    return self.send_json(400, {"error": "unknown scope or missing record ID"})
                try:
                    detail = issue_detail(item_id, project, (q.get("lease") or ["0"])[0] == "1",
                                          canonical=bool(scope_uri))
                except PlugError as e:
                    return self.send_json(503, {"error": str(e), "retryable": e.retryable,
                                                **({"details": e.details} if e.details else {})})
                if detail is None:
                    return self.send_json(404, {"error": "not in the current snapshot"})
                self.send_json(200, detail)
            elif path == "/api/health":
                with store.lock:
                    plug = store.plug_status()
                    ok = store.healthy(plug)
                    health = {"ok": ok, "error": None if ok else plug.get("error"),
                              "lastOkAt": plug.get("lastOkAt"), "version": store.version,
                              "projects": sorted(store.projects), "rpc": dict(rpc_stats),
                              "historyQueue": len(store.hist_queue), "streams": _streams["n"],
                              "cooldownSeconds": max(0, round(cooldown["until"] - time.time(), 1)),
                              "discovery": dict(store.discovery)}
                self.send_json(200, health)
            else:
                self.static(path)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def stream(self):
        with _streams_lock:
            if _streams["n"] >= MAX_STREAMS:
                return self.send_json(503, {"error": "too many open streams"})
            _streams["n"] += 1
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()
            self.close_connection = True
            self.wfile.write(b"retry: 3000\n\n")
            sent_etag, sent_s, sent_ui, sent_ui_error = None, -1, -1, None
            while True:
                with store.lock:
                    if store.etag == sent_etag and store.status_version == sent_s:
                        store.cond.wait(timeout=min(15, max(0.001, store.next_presence_deadline - time.time())))
                    store.expire_public_presence()
                    etag, version, status_v = store.etag, store.version, store.status_version
                    status = json.dumps({"plug": store.plug_status(), "version": version}, separators=(",", ":"))
                if etag != sent_etag:
                    self.wfile.write(f"event: snapshot\ndata: {version}\n\n".encode())
                    sent_etag = etag
                # Status doubles as a heartbeat so the browser can tell a quiet
                # ledger from a lost console.
                self.wfile.write(f"event: status\ndata: {status}\n\n".encode())
                sent_s = status_v
                _, ui_revision, ui_error = ui_graph.response()
                if ui_revision != sent_ui or ui_error != sent_ui_error:
                    if ui_error:
                        payload = json.dumps({"revision": ui_revision, "error": ui_error}, separators=(",", ":"))
                        self.wfile.write(f"event: ui-error\ndata: {payload}\n\n".encode())
                    else:
                        self.wfile.write(f"event: ui-graph\ndata: {ui_revision}\n\n".encode())
                    sent_ui = ui_revision
                    sent_ui_error = ui_error
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            return
        finally:
            with _streams_lock:
                _streams["n"] -= 1

    def static(self, path):
        if path in ("/", "") or not os.path.splitext(path)[1]:
            path = "/index.html"
        full = os.path.realpath(os.path.join(STATIC, path.lstrip("/")))
        if not full.startswith(STATIC + os.sep) or "/." in full[len(STATIC):] or not os.path.isfile(full):
            return self.send_error(404)
        st = os.stat(full)
        etag = '"%x-%x-%s"' % (int(st.st_mtime), st.st_size, ASSET_BUILD)
        if self.not_modified(etag):
            return
        with open(full, "rb") as f:
            body = f.read()
        if os.path.basename(full) == "index.html":
            # The page records which asset build it came from; status carries
            # the build now being served, so a tab can offer a reload.
            body = body.replace(b"__ASSET_BUILD__", ASSET_BUILD.encode())
        ext = os.path.splitext(full)[1]
        gz = gzip.compress(body, 6) if ext in (".html", ".css", ".js", ".svg", ".json") else None
        self.send_bytes(200, body, CONTENT_TYPES.get(ext, "application/octet-stream"),
                        {"ETag": etag}, gz)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 64


def serve(addr):
    while True:
        try:
            httpd = Server((addr, PORT), Handler)
            log(f"listening on http://{addr}:{PORT}/")
            httpd.serve_forever()
        except OSError as e:
            log(f"cannot bind {addr}:{PORT} ({e}); retrying in 30s")
            time.sleep(30)


def main():
    os.makedirs(STATE, exist_ok=True)
    log(f"plug console starting; plug={PLUG_URL} bind={BIND} port={PORT} me={ME or '-'} "
        f"tailscale logins={sorted(ALLOW_LOGINS) or 'none (loopback only)'}")
    try:
        _sync_credential()
    except PlugError:
        pass  # An invalid credential has already fenced the publication.
    store.hold_restored = not store.can_restore_unconfirmed_legacy()
    store.rebuild()
    for target, name in ((poll_loop, "poll"), (history_loop, "history"), (discovery_loop, "discovery")):
        threading.Thread(target=target, name=name, daemon=True).start()
    for addr in BIND[1:]:
        threading.Thread(target=serve, args=(addr,), name=f"http-{addr}", daemon=True).start()
    serve(BIND[0])


if __name__ == "__main__":
    main()
