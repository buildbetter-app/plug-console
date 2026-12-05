"""Discover the currently authorized typed scopes without mutating store state."""

import json
import os
from pathlib import Path
from unicodedata import category

from graph import scope_selector


_MAX_SCOPES = 5_000
_MAX_STAGE_BYTES = 1 << 20


def _key(selector_type, ident):
    if not isinstance(selector_type, str) or "/" in selector_type or not isinstance(ident, str):
        return None
    key = f"{selector_type}/{ident}"
    return key if scope_selector(key) else None


def _text(value):
    return (isinstance(value, str) and bool(value) and value.strip() == value
            and all(category(c) not in ("Cc", "Cs") for c in value))


def _unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate JSON object key")
    return obj


def _staged(PlugError):
    path = os.environ.get("PLUG_CONSOLE_SCOPES")
    if not path:
        return None
    try:
        with Path(path).open("rb") as file:
            data = file.read(_MAX_STAGE_BYTES + 1)
        if len(data) > _MAX_STAGE_BYTES:
            raise ValueError("inventory file exceeds byte limit")
        rows = json.loads(data.decode("utf-8"), object_pairs_hook=_unique_object)
    except (OSError, ValueError, RecursionError):
        raise PlugError("scope_inventory_invalid", "cannot read the staged scope inventory as bounded UTF-8 JSON") from None
    if not isinstance(rows, list) or len(rows) > _MAX_SCOPES:
        raise PlugError("scope_inventory_invalid", "staged scope inventory must be a bounded JSON list")

    scopes, names = {}, set()
    for row in rows:
        if not isinstance(row, dict) or row.keys() - {"type", "id", "name"}:
            raise PlugError("scope_inventory_invalid", "staged scope entry must contain type, id and optional name")
        key = _key(row.get("type"), row.get("id"))
        name = row.get("name")
        if key is None or key in scopes:
            raise PlugError("scope_inventory_invalid", "staged scope selector is invalid or duplicated")
        if "name" in row and (not _text(name) or name in names):
            raise PlugError("scope_inventory_invalid", "staged legacy name is invalid or duplicated")
        scopes[key] = name
        if name is not None:
            names.add(name)
    return scopes


def staged_aliases(PlugError):
    """Return validated staged legacy names and their scope keys."""
    return {name: key for key, name in (_staged(PlugError) or {}).items() if name is not None}


def _default_free(rpc, PlugError):
    try:
        rpc("ontology.get", {})
    except PlugError as error:
        # Qualify from the wire error. A local missing-project guard can
        # produce the same domain code without checking the server's default.
        wire_code = getattr(error, "rpc_code", None)
        if ((type(wire_code) is int and wire_code == -32060)
                or (wire_code is None and error.code in (-32060, "-32060"))):
            return True
        if error.code not in ("not_found", "forbidden"):
            raise
    # A successful bare required read or a hidden target prevents enumeration.
    return False


def _admitted(rpc, PlugError, key):
    try:
        reply = rpc("presence.list", {}, project=key)
    except PlugError as error:
        if error.code == "not_found":
            return False
        raise
    if reply.get("scope") != scope_selector(key) or not isinstance(reply.get("presence"), list):
        raise PlugError("scope_mismatch", "presence.list did not confirm the inventory selector", True)
    return True


def _ontology(rpc, PlugError, key, read_report, reply):
    if reply is not None:
        try:
            if not _admitted(rpc, PlugError, key):
                return None
        except PlugError as error:
            if error.code not in ("scope_mismatch", "busy"):
                raise
            # Cached declarations require a successful presence check.
            # A fresh scoped ontology read can still qualify the scope.
            reply = None
    if reply is None:
        try:
            reply = read_report(key)
        except PlugError as error:
            if error.code != "not_found":
                raise
            # A hidden member can make an admitted scope's integrity report fail.
            if not _admitted(rpc, PlugError, key):
                return None
            raise PlugError("scope_inventory_unqualified", "an admitted scope has no readable ontology report", True) from error
    document = reply.get("document")
    revision = reply.get("revision")
    declarations = document.get("scope_types") if isinstance(document, dict) else None
    if reply.get("drifted") is not False or not isinstance(declarations, dict) or type(revision) is not int or revision < 0:
        raise PlugError("scope_inventory_unqualified", "scoped ontology did not provide current scope declarations", True)
    bindings = {}
    for selector_type, spec in declarations.items():
        if not isinstance(spec, dict) or type(spec.get("archived", False)) is not bool:
            raise PlugError("bad_response", "scoped ontology returned an invalid scope declaration", True)
        if spec.get("archived"):
            continue
        if not _key(selector_type, "_") or not _key(spec.get("node_type"), "_"):
            raise PlugError("bad_response", "scoped ontology returned an invalid scope binding", True)
        bindings[selector_type] = spec["node_type"]
    if scope_selector(key)["type"] not in bindings:
        raise PlugError("scope_inventory_unqualified", "scoped ontology omitted the selected scope declaration", True)
    return reply, bindings


class _InventoryOntologies:
    def __init__(self, rpc, PlugError, hello, read_report, cached, progress):
        self.rpc = rpc
        self.PlugError = PlugError
        self.anonymous = hello.get("authMode") == "anonymous"
        self.read_report = read_report or (lambda key: rpc("ontology.get", {}, project=key))
        self.cached = cached or {}
        self.progress = progress if progress is not None else {}
        self.revision = None

    def get(self, key, *, fresh=False):
        reply = None
        if self.anonymous and not fresh and self.revision is not None:
            candidate = self.progress.get(key) or self.cached.get(key)
            if candidate is not None and candidate["revision"] == self.revision:
                reply = candidate
        ontology = _ontology(self.rpc, self.PlugError, key, self.read_report, reply)
        if ontology is None:
            self.progress.pop(key, None)
            return None
        report, _ = ontology
        revision = report["revision"]
        if self.revision is None:
            # A fresh scoped report anchors everything reused in this pass.
            # Ordinary ledger movement does not change its source revision.
            self.revision = revision
            for scope, prior in list(self.progress.items()):
                if prior["revision"] != revision:
                    del self.progress[scope]
        if revision != self.revision:
            raise self.PlugError("snapshot_mismatch", "scope inventory ontology source changed", True)
        if self.anonymous:
            if key not in self.progress and len(self.progress) >= _MAX_SCOPES:
                self.progress.pop(next(iter(self.progress)))
            self.progress[key] = report
        return ontology

    def staged(self, staged):
        for key in staged:
            ontology = self.get(key)
            if ontology is not None:
                yield key, *ontology


def _pin(reply, incarnation, PlugError):
    pin = reply.get("asOf")
    if (not isinstance(pin, dict) or not isinstance(pin.get("incarnation"), str) or not pin["incarnation"]
            or type(pin.get("revision")) is not int or pin["revision"] < 0
            or (incarnation is not None and pin["incarnation"] != incarnation)):
        raise PlugError("snapshot_mismatch", "scope inventory did not confirm the ledger pin", True)
    return {"incarnation": pin["incarnation"], "revision": pin["revision"]}


def _complete(reply, PlugError):
    if any(reply.get(key) for key in ("truncated", "incomplete", "elided", "groups")):
        raise PlugError("scope_inventory_incomplete", "view.run reported incomplete scope inventory coverage", True)


def _empty_without_seed(rpc, PlugError, incarnation):
    # An exact zero across ordinary nodes proves that no scope targets exist
    # in the view. A nonzero result cannot establish any selector declaration.
    reply = rpc("view.run", {"definition": {"filter": {}, "fields": []}, "countOnly": True})
    _pin(reply, incarnation, PlugError)
    _complete(reply, PlugError)
    count = reply.get("count")
    if (type(count) is not int or count < 0 or reply.get("items") != []
            or "nextCursor" in reply):
        raise PlugError("bad_response", "view.run did not return a complete inventory count", True)
    if count:
        raise PlugError("scope_inventory_unqualified", "stage an authorized typed scope to establish its ontology")
    return {}


def _view_candidates(rpc, PlugError, node_types, incarnation):
    definition = {"filter": {"types": sorted(node_types)}, "fields": ["id", "type"],
                  "sort": ["id"], "budgetTokens": _MAX_SCOPES}
    reply = rpc("view.run", {"definition": definition})
    pin = _pin(reply, incarnation, PlugError)
    _complete(reply, PlugError)
    # Plug authorizes each view request independently. A ledger pin does not
    # bind its offset cursor to the same grants, even with the same principal.
    if "nextCursor" in reply:
        raise PlugError("scope_inventory_incomplete", "scope inventory exceeds one complete view.run response")
    rows = reply.get("items")
    if not isinstance(rows, list):
        raise PlugError("bad_response", "scope inventory omitted its item list", True)
    if len(rows) > _MAX_SCOPES:
        raise PlugError("page_budget", "typed scope inventory exceeds the console candidate budget")
    candidates = {}
    last_id = None
    for row in rows:
        if not isinstance(row, dict):
            raise PlugError("bad_response", "scope inventory returned an invalid candidate", True)
        ident, node_type, revision = row.get("id"), row.get("type"), row.get("revision")
        if (not _text(ident) or not isinstance(node_type, str) or node_type not in node_types
                or type(revision) is not int or not 0 <= revision <= pin["revision"]
                or (last_id is not None and ident <= last_id)):
            raise PlugError("bad_response", "scope inventory returned an invalid or out-of-order candidate", True)
        candidates[ident] = (node_type, revision)
        last_id = ident
    return pin, candidates


def _scope_label(rpc, PlugError, key, staged_name, node_type, pin=None, revision=None):
    ident = scope_selector(key)["id"]
    params = {"id": {"id": ident}}
    if pin is not None:
        params["asOf"] = pin
    try:
        bead = rpc("bead.get", params, project=key).get("bead")
    except PlugError as error:
        if error.code != "not_found":
            raise
        if not _admitted(rpc, PlugError, key):
            return None
        raise PlugError("scope_inventory_unqualified", "an admitted scope did not confirm its inventory target", True) from error
    if not isinstance(bead, dict) or bead.get("id") != ident or bead.get("type") != node_type:
        raise PlugError("scope_mismatch", "bead.get did not confirm the typed inventory target", True)
    if revision is not None and (type(bead.get("revision")) is not int or bead["revision"] != revision):
        raise PlugError("snapshot_mismatch", "bead.get did not confirm the inventory candidate revision", True)
    return next(label for label in (bead.get("name"), bead.get("slug"), staged_name, ident) if _text(label))


def _fallback(rpc, PlugError, staged, default, previous, reports, ontologies):
    if staged is None:
        raise PlugError("scope_inventory_unqualified", "an effective scope requires a staged PLUG_CONSOLE_SCOPES inventory")
    if default is not None and default not in staged:
        raise PlugError("scope_inventory_incomplete", "staged scope inventory omits the advertised default scope")
    for key in sorted(previous - staged.keys()):
        if _admitted(rpc, PlugError, key):
            raise PlugError("scope_inventory_incomplete", "staged scope inventory omits a previously admitted scope", True)
    scopes = {}
    for key, report, bindings in ontologies.staged(staged):
        label = _scope_label(rpc, PlugError, key, staged[key], bindings[scope_selector(key)["type"]])
        if label is not None:
            scopes[key] = label
            reports[key] = report
    if default is not None and default not in scopes:
        raise PlugError("scope_inventory_incomplete", "staged scope inventory could not qualify the advertised default scope", True)
    return scopes


def _discover(rpc, PlugError, hello, staged, previous, reports, ontologies):
    if "defaultScope" in hello:
        default = hello["defaultScope"]
        key = _key(default.get("type"), default.get("id")) if isinstance(default, dict) else None
        if key is None or default.keys() != {"type", "id"}:
            raise PlugError("bad_response", "server.hello advertised an invalid default scope", True)
        return _fallback(rpc, PlugError, staged, key, previous, reports, ontologies)
    if not _default_free(rpc, PlugError):
        return _fallback(rpc, PlugError, staged, None, previous, reports, ontologies)

    incarnation = hello.get("incarnation")
    by_node_type, seeds = {}, {}
    staged = staged or {}
    for key, report, bindings in ontologies.staged(staged):
        seeds[key] = (report, bindings)
        for selector_type, node_type in bindings.items():
            by_node_type.setdefault(node_type, set()).add(selector_type)
    if not seeds:
        return _empty_without_seed(rpc, PlugError, incarnation)

    pin, candidates = _view_candidates(rpc, PlugError, by_node_type, incarnation)
    if sum(len(by_node_type[node_type]) for node_type, _ in candidates.values()) > _MAX_SCOPES:
        raise PlugError("page_budget", "typed scope inventory exceeds the console selector budget")
    scopes, checked = {}, set()
    for ident, (node_type, revision) in candidates.items():
        for selector_type in sorted(by_node_type[node_type]):
            key = f"{selector_type}/{ident}"
            checked.add(key)
            # An anonymous seed already established its selector and bindings
            # in this pass. The pinned target read still confirms the candidate.
            ontology = seeds.get(key) if ontologies.anonymous else None
            if ontology is None:
                ontology = ontologies.get(key)
            if ontology is None:
                continue
            report, bindings = ontology
            if bindings[selector_type] != node_type:
                raise PlugError("snapshot_mismatch", "scope inventory candidate changed its ontology binding", True)
            if any(alias not in by_node_type.get(native_type, ()) for alias, native_type in bindings.items()):
                raise PlugError("scope_inventory_incomplete", "stage a seed for scope declarations outside the inventory filter")
            label = _scope_label(rpc, PlugError, key, staged.get(key), node_type, pin, revision)
            if label is not None:
                scopes[key] = label
                reports[key] = report
    # An authorized seed that the unscoped view cannot see exposes a coverage
    # gap. Recheck its scope access in case it was revoked during enumeration.
    for key in sorted(seeds.keys() - checked):
        if ontologies.get(key, fresh=True) is not None:
            raise PlugError("scope_inventory_incomplete", "scope inventory omitted an authorized seed", True)
    return scopes


def discover(rpc, PlugError, hello):
    """Return a complete typed store-key to display-name inventory or raise."""
    return discover_with_aliases(rpc, PlugError, hello)[0]


def discover_with_aliases(rpc, PlugError, hello, *, previous=frozenset(), ontology_reports=None,
                          cached_reports=None, progress=None, read_report=None):
    """Return the inventory and its authorized aliases from one staging read."""
    staged = _staged(PlugError)
    reports = {}
    ontologies = _InventoryOntologies(rpc, PlugError, hello, read_report, cached_reports, progress)
    scopes = _discover(rpc, PlugError, hello, staged, previous, reports, ontologies)
    if ontology_reports is not None:
        ontology_reports.update(reports)
    return scopes, {name: key for key, name in (staged or {}).items() if name is not None and key in scopes}
