"""The snapshot and domain graph describe one publication, even after a restart."""
import gzip
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from http.client import HTTPConnection
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]


class PublicationTests(unittest.TestCase):
    def setUp(self):
        self.state = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.server = self.boot({"incident": ["severity"]})

    def boot(self, policy):
        spec = importlib.util.spec_from_file_location("publication_server", ROOT / "server.py")
        module = importlib.util.module_from_spec(spec)
        with patch.dict(os.environ, {"PLUG_CONSOLE_STATE": str(self.state),
                                     "PLUG_CONSOLE_EXPORT_FIELDS": json.dumps(policy)}):
            spec.loader.exec_module(module)
        # Going through Store and the adapter must never need Plug.
        rpc = self.enterContext(patch.object(module, "rpc", side_effect=AssertionError("unexpected Plug RPC")))
        self.addCleanup(rpc.assert_not_called)
        return module

    def live(self, persist=True):
        store = self.server.store
        store.incarnation = "fixture"
        store.global_rev = 7
        store.loaded_once = True
        store.last_ok_at = self.server.now_iso()
        store.projects = {"west": {
            "ontology": {
                "types": {
                    "incident": {"fields": {"severity": {"type": "enum", "values": ["red", "green"]}}},
                    "unoccupied": {"fields": {"sponsor": {"type": "string"}}},
                },
                "workflows": {"triage": {"statuses": ["open"], "transitions": [
                    {"from": "open", "to": "done", "guards": ["private-guard"]},
                ]}},
            },
            "raw": [self.native(7, "Original")],
            "presence": [{"sessionId": "S1", "privateField": "private-session-value"}],
            "presenceOk": True,
        }}
        if not persist:
            store.last_persist = self.server.time.time()
        store.rebuild()
        return store

    @staticmethod
    def native(revision, title):
        return {"id": "inc-1", "type": "incident", "revision": revision,
                "fields": {"title": title, "severity": "red", "credential": "private-field-value"},
                "links": [{"kind": "related", "to": {"id": "inc-2"},
                           "metadata": {"secret": "private-link-value"}}]}

    @staticmethod
    def by_id(store):
        return {n["@id"]: n for n in json.loads(store.domain_graph)["@graph"]}

    def sidecar(self):
        data = (self.state / "last-snapshot.json").read_bytes()
        return self.state / ("projection-" + hashlib.sha256(data).hexdigest() + ".json")

    def files(self):
        return {f.name: f.read_bytes() for f in self.state.iterdir()}

    def test_offline_restart_restores_typed_fields_unoccupied_schema_and_stale_freshness(self):
        warm = self.live()
        node_id = "plug://legacy/inc-1"
        self.assertEqual(self.by_id(warm)[node_id]["pl:fields"]["severity"], "red")
        disk = self.files()
        self.assertEqual(warm.snapshot, disk["last-snapshot.json"])
        self.assertEqual(set(disk), {self.sidecar().name, "last-snapshot.json"})
        self.assertEqual(self.sidecar().stat().st_mode & 0o777, 0o600)
        for key, value in disk.items():
            for sentinel in (b"private-guard", b"private-field-value", b"private-link-value", b"private-session-value"):
                self.assertNotIn(sentinel, value, key)
        restarted = self.boot({"incident": ["severity"]})
        cold = restarted.store
        cold.error = "offline"
        cold.rebuild()
        graph = json.loads(cold.domain_graph)
        snap = json.loads(cold.snapshot)
        self.assertEqual(snap["version"], graph["pl:version"])
        self.assertEqual(snap["plug"]["bootId"], restarted.BOOT_ID)
        self.assertEqual(graph["pl:freshness"]["bootId"], restarted.BOOT_ID)
        self.assertEqual(graph["pl:freshness"]["status"], "stale")
        self.assertTrue(graph["pl:freshness"]["restored"])
        self.assertEqual(graph["pl:revision"], 7)
        self.assertEqual(cold.plug_status()["revision"], 7)
        self.assertEqual(self.by_id(warm)[node_id], self.by_id(cold)[node_id])
        empty_type = next(n for n in graph["@graph"] if n.get("pl:name") == "unoccupied")
        self.assertTrue(any(n.get("pl:nodeType") == {"@id": empty_type["@id"]} and n.get("pl:name") == "sponsor"
                            for n in graph["@graph"]))
        self.assertEqual(json.loads(gzip.decompress(cold.snapshot_gz)), snap)
        self.assertEqual(json.loads(gzip.decompress(cold.domain_graph_gz)), graph)
        self.assertEqual(self.files(), disk)

    def test_offline_restore_has_one_freshness_state_across_http_and_heartbeat(self):
        self.live()
        offline = self.boot({"incident": ["severity"]})
        cold = offline.store
        cold.rebuild()
        httpd = offline.Server(("127.0.0.1", 0), offline.Handler)
        self.addCleanup(httpd.server_close)
        thread = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(httpd.shutdown)

        def get(path):
            with closing(HTTPConnection(*httpd.server_address, timeout=2)) as conn:
                conn.request("GET", "/api/" + path)
                with closing(conn.getresponse()) as response:
                    self.assertEqual(response.status, 200)
                    if path == "stream":
                        for _ in range(12):
                            if response.readline().strip() == b"event: status":
                                return json.loads(response.readline().removeprefix(b"data: "))
                        self.fail("no heartbeat before other SSE messages")
                    return json.loads(response.read())

        snap, graph = get("snapshot"), get("graph")
        status, heartbeat = get("status"), get("stream")
        cold.bump_status()
        self.assertEqual(snap["plug"], status["plug"])
        self.assertEqual(status, heartbeat)
        self.assertEqual(heartbeat["plug"]["bootId"], graph["pl:freshness"]["bootId"])
        self.assertEqual(heartbeat["plug"]["incarnation"], graph["pl:incarnation"])
        self.assertEqual(heartbeat["plug"]["revision"], graph["pl:revision"])
        self.assertEqual(heartbeat["version"], graph["pl:version"])
        self.assertEqual(heartbeat["plug"]["status"], "stale")
        self.assertTrue(heartbeat["plug"]["restored"])
        self.assertEqual(get("health")["lastOkAt"], snap["plug"]["lastOkAt"])
        self.assertFalse(get("health")["ok"])
        # The first successful probe alone cannot confirm the displayed data.
        cold.loaded_once, cold.incarnation, cold.global_rev = True, "fixture", 8
        cold.last_ok_at = offline.now_iso()
        self.assertFalse(get("health")["ok"])
        self.assertEqual(get("status")["plug"]["revision"], 7)
        cold.rebuild()
        self.assertTrue(get("health")["ok"])
        self.assertEqual(get("status")["plug"]["revision"], 8)
        cold.error = "offline"
        self.assertFalse(get("health")["ok"])
        self.assertEqual(get("status")["plug"]["status"], "stale")

    def test_stale_mismatched_corrupt_or_missing_projection_falls_back_to_legacy_snapshot(self):
        self.live()
        path = self.sidecar()
        good = json.loads(path.read_bytes())
        for change in ({"snapshotSha256": "wrong"}, {"policy": "wrong"}, {"incarnation": "other"},
                       {"version": 900}, {"items": {}}, {"projects": {}}, {"items": [None]}, "broken-json", None):
            with self.subTest(change=change):
                if change is None:
                    path.unlink()
                elif isinstance(change, str):
                    path.write_text(change)
                else:
                    path.write_text(json.dumps({**good, **change}))
                disk = self.files()
                cold = self.server.Store()
                cold.rebuild()
                item = self.by_id(cold)["plug://legacy/inc-1"]
                self.assertNotIn("severity", item["pl:fields"])
                self.assertEqual(item["pl:title"], "Original")
                self.assertTrue(json.loads(cold.snapshot)["plug"]["restored"])
                self.assertEqual(self.files(), disk)

    def test_pre_graph_snapshot_is_read_without_resaving_private_fields_or_links(self):
        path = self.state / "last-snapshot.json"
        raw = {"version": 123, "plug": {"incarnation": "fixture", "revision": 7},
               "projects": [{"name": "west", "ontology": {"private": "old-private-value"}}],
               "items": [{"id": "old", "title": "Old snapshot", "project": "west",
                          "rawFields": {"secret": "old-private-value"},
                          "links": [{"kind": "related", "to": "other", "metadata": {"secret": "old-private-value"}}]}],
               "feed": [{"project": "west", "id": "old", "kind": "comment", "text": "Public comment",
                         "time": self.server.now_iso(), "metadata": {"secret": "old-private-value"}}]}
        path.write_text(json.dumps(raw))
        before = self.files()
        cold = self.server.Store()
        cold.rebuild()
        for image in (cold.snapshot, cold.domain_graph):
            self.assertNotIn(b"old-private-value", image)
            self.assertIn(b"Public comment", image)
        self.assertEqual(self.files(), before)

    def test_stricter_export_policy_at_restart_drops_old_fields_and_field_events(self):
        warm = self.live()
        warm.last_persist = 0
        warm.observed = [{"kind": "field", "field": "severity", "fieldType": "enum", "from": "amber", "to": "red",
                          "id": "inc-1", "nodeType": "incident", "project": "west", "time": self.server.now_iso()}]
        warm.rebuild()
        self.assertEqual(json.loads(warm.snapshot)["feed"][0]["field"], "severity")
        disk = self.files()
        cold = self.boot({}).store
        cold.rebuild()
        self.assertNotIn("severity", self.by_id(cold)["plug://legacy/inc-1"]["pl:fields"])
        self.assertNotIn(b"amber", cold.snapshot)
        self.assertNotIn(b"amber", cold.domain_graph)
        self.assertEqual(self.files(), disk)

    def test_failed_second_rename_leaves_previous_pair_and_retries(self):
        store = self.live()
        previous = self.files()
        store.last_persist = 0
        store.global_rev = 8
        store.projects["west"]["raw"] = [self.native(8, "Replacement")]
        replace = os.replace

        def fail_snapshot(src, dst):
            if Path(dst).name == "last-snapshot.json":
                raise OSError("simulated incomplete save")
            replace(src, dst)

        with patch.object(self.server.os, "replace", side_effect=fail_snapshot):
            store.rebuild()
        for name, value in previous.items():
            self.assertEqual((self.state / name).read_bytes(), value)
        self.assertTrue(store.rebuild_pending)
        cold = self.server.Store()
        cold.rebuild()
        self.assertEqual(json.loads(cold.domain_graph)["pl:revision"], 7)
        self.assertEqual(self.by_id(cold)["plug://legacy/inc-1"]["pl:fields"]["severity"], "red")
        store.rebuild()
        self.assertFalse(store.rebuild_pending)
        self.assertEqual(set(self.files()), {self.sidecar().name, "last-snapshot.json"})
        self.assertEqual((self.state / "last-snapshot.json").read_bytes(), store.snapshot)

    def test_record_normalization_error_leaves_previous_publication_unchanged(self):
        store = self.live()
        previous = (store.snapshot, store.domain_graph, store.etag, store.domain_graph_etag, store.version)
        disk = self.files()
        with patch.object(store, "normalize", side_effect=TypeError("bad adapter signature")):
            with self.assertRaisesRegex(TypeError, "bad adapter signature"):
                store.rebuild()
        self.assertEqual(previous, (store.snapshot, store.domain_graph, store.etag, store.domain_graph_etag, store.version))
        self.assertTrue(store.rebuild_pending)
        self.assertEqual(self.files(), disk)

    def test_readers_get_last_pair_while_next_build_is_blocked_and_new_changes_are_retained(self):
        for phase in ("project", "compress"):
            with self.subTest(phase=phase):
                store = self.live(persist=False)
                pair = (store.snapshot, store.domain_graph, store.etag, store.domain_graph_etag, store.version)
                store.global_rev = 8
                store.projects["west"]["raw"] = [self.native(8, "Second")]
                started, release = threading.Event(), threading.Event()
                target, method = ((self.server, "project_domain_graph") if phase == "project"
                                  else (self.server.gzip, "compress"))
                work = getattr(target, method)

                def pause(*args, **kwargs):
                    started.set()
                    if not release.wait(4):
                        raise TimeoutError("reader held up by build")
                    return work(*args, **kwargs)

                with patch.object(target, method, side_effect=pause), ThreadPoolExecutor(1) as executor:
                    pending = executor.submit(store.rebuild)
                    try:
                        self.assertTrue(started.wait(2))
                        self.assertTrue(store.lock.acquire(timeout=0.5), phase)
                        try:
                            self.assertEqual(pair, (store.snapshot, store.domain_graph, store.etag,
                                                    store.domain_graph_etag, store.version))
                            self.assertEqual(store.plug_status()["revision"], 7)
                            store.global_rev = 9
                            store.projects["west"]["raw"] = [self.native(9, "Third")]
                            store.rebuild_pending = True
                        finally:
                            store.lock.release()
                    finally:
                        release.set()
                    pending.result(timeout=2)
                self.assertTrue(store.rebuild_pending)
                self.assertEqual(self.by_id(store)["plug://legacy/inc-1"]["pl:title"], "Second")
                self.assertEqual(store.plug_status()["revision"], 8)
                store.rebuild()
                self.assertFalse(store.rebuild_pending)
                self.assertEqual(store.plug_status()["revision"], 9)
                self.assertEqual(self.by_id(store)["plug://legacy/inc-1"]["pl:title"], "Third")
                self.assertEqual(store.version, pair[-1] + 2)

    def test_rollover_retires_saved_projection_and_snapshot(self):
        warm = self.live()
        warm.set_incarnation("next-ledger")
        self.assertEqual(warm.plug_status()["incarnation"], "next-ledger")
        self.assertNotIn("plug://legacy/inc-1", self.by_id(warm))
        self.assertEqual(self.files(), {})
        restarted = self.server.Store()
        restarted.rebuild()
        self.assertNotIn("plug://legacy/inc-1", self.by_id(restarted))
        self.assertNotIn("private-field-value", restarted.domain_graph.decode())

    def test_rollover_waits_for_inflight_save_then_retires_both_files(self):
        store = self.live()
        store.last_persist = 0
        started, release = threading.Event(), threading.Event()
        save = self.server.save_publication

        def paused_save(*args):
            started.set()
            if not release.wait(4):
                raise TimeoutError("rollover blocked save")
            return save(*args)

        with patch.object(self.server, "save_publication", side_effect=paused_save), ThreadPoolExecutor(2) as executor:
            saving = executor.submit(store.rebuild)
            self.assertTrue(started.wait(2))
            rolling = executor.submit(store.set_incarnation, "next-ledger")
            try:
                with store.lock:
                    self.assertEqual(store.incarnation, "fixture")
                self.assertFalse(rolling.done())
            finally:
                release.set()
            saving.result(timeout=2)
            rolling.result(timeout=2)
        self.assertEqual(self.files(), {})
        self.assertEqual(store.plug_status()["incarnation"], "next-ledger")

    def test_scope_records_are_traversed_once_regardless_of_project_size(self):
        store = self.live(persist=False)

        class SinglePass(list):
            iterations = 0

            def __iter__(self):
                self.iterations += 1
                return super().__iter__()

        rows = SinglePass(dict(self.native(7, str(i)), id=f"inc-{i}") for i in range(100))
        store.projects["west"]["raw"] = rows
        store.rebuild()
        self.assertEqual(len(json.loads(store.snapshot)["items"]), len(rows))
        self.assertEqual(rows.iterations, 1)


if __name__ == "__main__":
    unittest.main()
