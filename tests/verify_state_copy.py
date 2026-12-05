#!/usr/bin/env python3
"""Offline warm-up, restart and rollback rehearsal using a disposable legacy state copy.

Run with python3 -IB tests/verify_state_copy.py /tmp/COPY [--legacy-root DIR].
The JSON receipt on stdout contains counts and hashes. Both servers run only
against private temporary clones. Replay time is the snapshot's generation time.
"""
import argparse
from collections import Counter, defaultdict
from datetime import datetime
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import threading

ROOT = Path(__file__).resolve().parents[1]
LEGACY_ROOT = Path(os.environ.get("PLUG_CONSOLE_LEGACY_ROOT", str(Path.home() / "plug-console-live")))
STATE_FILES = ("last-snapshot.json", "observed.json", "projects.json", "history.json")


def hashed(data):
    return hashlib.sha256(data).hexdigest()


def image(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def read_state(directory, filename):
    return json.loads((directory / filename).read_bytes())


def fingerprint(directory):
    return {p.name: hashed(p.read_bytes()) for p in directory.iterdir() if p.is_file()}


def event_identity(event):
    # A derived close in a legacy feed can lack revision; its canonical close
    # time is already its transition identity. Added labels and read-model
    # annotations should not alter identity, message text or event provenance.
    fields = ("kind", "project", "id", "time", "field", "from", "to", "op",
              "linkKind", "text", "who", "added", "removed", "canceled")
    return image({k: event[k] for k in fields if event.get(k) is not None
                  and (k != "canceled" or event[k])})


def event_counts(events):
    return Counter(map(event_identity, events))


def assert_graph_feed(store, expected):
    changes = [node for node in json.loads(store.domain_graph)["@graph"] if node["@type"] == "pl:Change"]
    assert_same(len({node["@id"] for node in changes}), len(changes), "duplicate graph change ID")
    assert_same(event_counts(node["pl:sourceEvent"] for node in changes), event_counts(expected),
                "JSON-LD changes differ from the snapshot feed")


def assert_same(a, b, explanation):
    if a != b:
        raise AssertionError(explanation)


def offline(event, args):
    if event.startswith("socket.") and event not in ("socket.__new__",):
        raise AssertionError(f"state replay attempted network operation {event}")
    if event in ("subprocess.Popen", "os.system", "sqlite3.connect"):
        raise AssertionError(f"state replay attempted external operation {event}")


def server(root, state, frozen):
    os.environ["PLUG_CONSOLE_STATE"] = str(state)
    os.environ["PLUG_CONSOLE_ME"] = str(frozen.get("me") or "")
    spec = importlib.util.spec_from_file_location("state_rehearsal", root / "server.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    clock = datetime.fromisoformat(frozen["generatedAt"].replace("Z", "+00:00"))

    class ReplayClock(datetime):
        @classmethod
        def now(cls, tz=None):
            return clock.astimezone(tz) if tz else clock.replace(tzinfo=None)

    module.datetime = ReplayClock

    def forbidden_rpc(*args, **kwargs):
        raise AssertionError("state replay attempted a Plug RPC")

    module.rpc = forbidden_rpc
    return module


def restore(root, state, expected, saved_observations):
    before = fingerprint(state)
    module = server(root, state, expected)
    store = module.store
    assert_same(store.persisted_snapshot, expected, "disk snapshot changed during load")
    assert_same(store.observed_incarnation, expected["plug"]["incarnation"], "observed incarnation")
    assert_same(store.hist_incarnation, store.observed_incarnation, "history incarnation")
    assert_same(store.observed, saved_observations, "saved observations changed")
    store.rebuild()
    restored = json.loads(store.snapshot)
    assert_same(restored["plug"]["status"], "stale", "offline snapshot must be stale")
    assert_same(restored["plug"]["incarnation"], expected["plug"]["incarnation"], "restored incarnation")
    assert_same(restored["plug"]["revision"], expected["plug"]["revision"], "restored revision")
    assert_same({r["id"] for r in restored["items"]}, {r["id"] for r in expected["items"]}, "restored record identities")
    assert_same(event_counts(restored["feed"]), event_counts(expected["feed"]), "restored feed identities")
    if root == ROOT:
        assert_graph_feed(store, expected["feed"])
    assert_same(fingerprint(state), before, "cold restore wrote state")
    return store


def native_row(item):
    # The saved legacy snapshot is a normalized read model. Reconstruct the
    # core inputs required for the next publication, leaving unsaved native
    # ontology fields out of this compatibility rehearsal.
    fields = {k: item.get(k) for k in ("title", "description", "priority", "labels", "template")}
    source = {k: item.get(v) for k, v in (("closed_at", "closedAt"), ("close_reason", "closeReason"),
              ("started_at", "startedAt"), ("due_at", "dueAt"), ("owner", "owner"),
              ("issue_type", "kind"))}
    return {**{key: item.get(key) for key in ("id", "project", "type", "revision", "status", "parent",
                                                "links", "createdAt", "assignee")},
            "fields": fields, "metadata": {"beads.source_fields": source}}


def refresh(store, snapshot):
    pin = snapshot["plug"]
    store.set_incarnation(pin["incarnation"])
    store.global_rev, store.last_ok_at = pin["revision"], pin["lastOkAt"]
    grouped = defaultdict(list)
    for item in snapshot["items"]:
        grouped[item["project"]].append(item)
    for scope in snapshot["projects"]:
        name = scope["name"]
        items = grouped[name]
        records = [native_row(item) for item in items]
        ontology = {"statuses": scope["statuses"]}
        # An unchanged successful project refresh exercises the real observed
        # persistence path while retaining every existing observation.
        store.diff(name, records, records, ontology)
        store.projects[name] = {**scope, "ontology": ontology, "raw": records,
                                "blocked": {r["id"]: {"by": r["blockedBy"], "hidden": r["blockedHidden"]}
                                            for r in items if r["blockedBy"] or r["blockedHidden"]}}
    store.loaded_once = True
    store.hist_dirty = True
    store.persist_hist()
    store.persist_projects()
    store.rebuild()
    for writer in threading.enumerate():
        if writer is not threading.current_thread():
            writer.join(timeout=10)
            if writer.is_alive():
                raise AssertionError("background state writer did not finish")
    board = json.loads(store.snapshot)
    assert_same({r["id"] for r in board["items"]}, {r["id"] for r in snapshot["items"]}, "warm record identities")
    assert_same(len(board["projects"]), len(snapshot["projects"]), "warm project count")
    return board


def earlier_closures(observations, snapshot):
    # An observed close followed by a reopen cannot be the latest canonical
    # close of the same record. When that earlier observation is still in the
    # feed window, its full identity should survive a newer backfill.
    rows = defaultdict(list)
    for event in observations:
        if event["kind"] == "status":
            rows[event["project"], event["id"]].append(event)
    cutoff = datetime.fromisoformat(snapshot["generatedAt"].replace("Z", "+00:00")).timestamp() - 14 * 86400
    result = Counter()
    for transitions in rows.values():
        reopened = False
        for e in sorted(transitions, key=lambda x: (x["revision"], x["time"]), reverse=True):
            if e.get("toClass") not in ("done", "canceled"):
                reopened = True
            elif reopened and datetime.fromisoformat(e["time"].replace("Z", "+00:00")).timestamp() >= cutoff:
                result[event_identity({**e, "kind": "closed", "canceled": e["toClass"] == "canceled"})] += 1
    return result


def rehearse(source, old_root, temp):
    snapshot = read_state(source, "last-snapshot.json")
    observations = read_state(source, "observed.json")["changes"]
    before = fingerprint(source)
    old_dir, new_dir = temp / "legacy", temp / "candidate"
    for dest in (old_dir, new_dir):
        shutil.copytree(source, dest)

    old = restore(old_root, old_dir, snapshot, observations)
    expected = refresh(old, snapshot)
    assert_same(event_counts(expected["feed"]), event_counts(snapshot["feed"]), "legacy refresh changed saved feed identities")
    new = restore(ROOT, new_dir, snapshot, observations)
    warm = refresh(new, snapshot)
    assert_graph_feed(new, warm["feed"])
    saved = read_state(new_dir, "last-snapshot.json")
    assert_same(saved, warm, "candidate snapshot not committed")
    old_events = event_counts(expected["feed"])
    new_events = event_counts(warm["feed"])
    recovered = earlier_closures(observations, snapshot) - old_events
    assert_same(new_events, old_events + recovered, "lost, duplicated or unaccounted feed event after candidate refresh")
    for name in ("history.json", "projects.json", "observed.json"):
        assert_same(read_state(new_dir, name), read_state(old_dir, name), f"incompatible rewrite of {name}")
    digest = hashed((new_dir / "last-snapshot.json").read_bytes())
    sidecar_name = f"projection-{digest}.json"
    sidecar = read_state(new_dir, sidecar_name)
    assert_same((sidecar["snapshotSha256"], sidecar["incarnation"], sidecar["version"]),
                (digest, warm["plug"]["incarnation"], warm["version"]), "sidecar does not match committed snapshot")

    restarted = restore(ROOT, new_dir, saved, observations)
    assert_same(restarted.persisted_projection, sidecar, "candidate ignored matching sidecar")
    rollback_dir = temp / "rollback"
    shutil.copytree(new_dir, rollback_dir)
    rollback = restore(old_root, rollback_dir, saved, observations)
    rollback_cold_events = len(json.loads(rollback.snapshot)["feed"])
    rollback_board = refresh(rollback, snapshot)
    assert_same(event_counts(rollback_board["feed"]), old_events, "old release cannot refresh candidate-written state")
    assert_same(read_state(rollback_dir, "observed.json")["changes"], observations, "old release lost observations")
    assert_same(fingerprint(source), before, "source copy changed during rehearsal")
    return {"ledgerRevision": snapshot["plug"]["revision"], "incarnation": snapshot["plug"]["incarnation"],
            "snapshotSha256": before["last-snapshot.json"], "observedFileSha256": before["observed.json"],
            "records": len(snapshot["items"]), "projects": len(snapshot["projects"]),
            "historyEntries": len(old.hist), "savedObservations": len(observations),
            "legacyEvents": len(expected["feed"]), "candidateEvents": len(warm["feed"]),
            "candidateRestartEvents": len(json.loads(restarted.snapshot)["feed"]),
            "rollbackColdEvents": rollback_cold_events,
            "recoveredEarlierClosures": sum(recovered.values()), "rollbackRefreshEvents": len(rollback_board["feed"]),
            "sidecarMatched": True, "sourceCopyUnchanged": True, "offline": True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source_copy", type=Path)
    parser.add_argument("--legacy-root", type=Path, default=LEGACY_ROOT)
    args = parser.parse_args()
    source = args.source_copy.resolve()
    legacy = args.legacy_root.resolve()
    if source in {(ROOT / "state").resolve(), (legacy / "state").resolve()}:
        raise SystemExit("Use a disposable copy of the legacy state directory.")
    if not all((source / f).is_file() for f in STATE_FILES):
        raise SystemExit("The disposable state copy must include all four legacy JSON files.")
    sys.addaudithook(offline)
    code = {"candidateServer": ROOT / "server.py", "candidateGraph": ROOT / "graph.py",
            "candidateUiGraph": ROOT / "ui_graph.py", "legacyServer": legacy / "server.py",
            "rehearsal": Path(__file__).resolve()}
    digests = {name: hashed(path.read_bytes()) for name, path in code.items()}
    with tempfile.TemporaryDirectory(prefix="plug-state-verify-") as temp:
        receipt = rehearse(source, legacy, Path(temp))
    assert_same({name: hashed(path.read_bytes()) for name, path in code.items()}, digests,
                "implementation changed during the rehearsal")
    receipt["codeSha256"] = digests
    print(json.dumps(receipt, indent=2))


if __name__ == "__main__":
    main()
