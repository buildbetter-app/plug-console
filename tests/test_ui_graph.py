import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from ui_graph import UIGraphStore


class UIGraphStoreTests(unittest.TestCase):
    def write(self, path, document):
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(document, fh)
        os.utime(path, None)

    def test_loads_and_revision_changes_only_for_valid_graph(self):
        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "ui.jsonld")
            base = {"@context": {"ui": "https://plug.dev/ui#"}, "@graph": [{"@id": "ui:workspace", "@type": "ui:Workspace"}]}
            self.write(path, base)
            store = UIGraphStore(path, trusted_root=td)
            self.assertEqual(store.revision, 1)
            self.assertIsNone(store.error)
            self.assertFalse(store.reload())
            self.write(path, {**base, "@graph": [base["@graph"][0], {"@id": "ui:view/x", "@type": "ui:View"}]})
            self.assertTrue(store.reload())
            self.assertEqual(store.revision, 2)
            self.assertEqual(len(store.document()["@graph"]), 2)

    def test_invalid_edit_keeps_last_good_document_and_exposes_error(self):
        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "ui.jsonld")
            base = {"@context": {"ui": "https://plug.dev/ui#"}, "@graph": [{"@id": "ui:workspace", "@type": "ui:Workspace"}]}
            self.write(path, base)
            store = UIGraphStore(path, trusted_root=td)
            with open(path, "w", encoding="utf-8") as fh:
                fh.write("{")
            os.utime(path, None)
            self.assertFalse(store.reload())
            self.assertEqual(store.revision, 1)
            self.assertIsNotNone(store.error)
            self.assertEqual(store.document(), base)

    def test_duplicate_ids_are_rejected(self):
        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "ui.jsonld")
            self.write(path, {"@context": {}, "@graph": [{"@id": "ui:workspace", "@type": "ui:Workspace"}, {"@id": "ui:workspace", "@type": "ui:View"}]})
            store = UIGraphStore(path, trusted_root=td)
            self.assertIsNone(store.document())
            self.assertIn("duplicate", store.error)

    def test_missing_file_reappears_and_read_failure_recovers_at_same_revision(self):
        base = {"@context": {}, "@graph": [{"@id": "ui:desk", "@type": "ui:Workspace"}]}
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "desk.jsonld"
            self.write(path, base)
            store = UIGraphStore(path, trusted_root=td)
            moved = path.with_suffix(".moved")
            path.rename(moved)
            doc, rev, error = store.response()
            self.assertEqual((doc, rev), (base, 1))
            self.assertTrue(error)
            moved.rename(path)
            self.assertEqual(store.response(), (base, 1, None))

            # Simulate a read error after opening the real, regular file.
            fdopen = os.fdopen
            def failing_reader(fd, *args, **kwargs):
                reader = fdopen(fd, *args, **kwargs)
                def fail_read(*args):
                    raise PermissionError("unreadable fixture")
                reader.read = fail_read
                return reader

            with patch("ui_graph.os.fdopen", side_effect=failing_reader):
                self.assertFalse(store.reload(force=True))
                self.assertEqual(store.document(), base)
                self.assertIn("unreadable", store.error)
            self.assertEqual(store.response(), (base, 1, None))

    def test_confined_regular_file_and_last_good_on_replacement(self):
        base = {"@context": {}, "@graph": [{"@id": "ui:desk", "@type": "ui:Workspace"}]}
        different = {"@context": {}, "@graph": [{"@id": "ui:other", "@type": "ui:Workspace"}]}
        with tempfile.TemporaryDirectory() as td:
            root = Path(td) / "ui"
            directory = root / "nested"
            directory.mkdir(parents=True)
            path = directory / "desk.jsonld"
            self.write(path, base)
            outside = Path(td) / "desk.jsonld"
            self.write(outside, different)
            for configured in (outside, root / ".." / outside.name):
                self.assertIsNone(UIGraphStore(configured, trusted_root=root).document())
            store = UIGraphStore(path, trusted_root=root)
            self.assertEqual(store.response(), (base, 1, None))
            path.unlink()
            path.symlink_to(outside)
            self.assertTrue(store.response()[2])
            self.assertEqual(store.document(), base)
            path.unlink()
            directory.rmdir()
            directory.symlink_to(outside.parent, target_is_directory=True)
            self.assertTrue(store.response()[2])
            self.assertEqual(store.document(), base)
            directory.unlink()
            directory.mkdir()
            os.mkfifo(path)
            self.assertTrue(store.response()[2])
            self.assertEqual(store.document(), base)
            path.unlink()
            with patch("ui_graph.MAX_UI_BYTES", 16):
                self.write(path, different)
                self.assertTrue(store.response()[2])
                self.assertEqual(store.document(), base)
            self.assertEqual(store.response(), (different, 2, None))


if __name__ == "__main__":
    unittest.main()
