"""Read-only loader for the console's UI JSON-LD graph.

The loader intentionally implements only file loading and revision tracking.
Validation and compilation belong to the generic renderer. Keeping this seam
small lets the typed scope adapter and a future UI editor replace their inputs
without changing HTTP handlers.
"""
from __future__ import annotations

import hashlib
import json
import os
import stat
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Any

ROOT = os.path.dirname(os.path.abspath(__file__))
DEFAULT_UI_ROOT = os.path.join(ROOT, "ui")
DEFAULT_UI_PATH = os.path.join(DEFAULT_UI_ROOT, "default.jsonld")
MAX_UI_BYTES = 4 * 1024 * 1024


class UIGraphError(ValueError):
    """The configured UI graph is unavailable or malformed."""


class UIGraphStore:
    """Load one JSON-LD file and cheaply detect edits between requests."""

    def __init__(self, path: str | os.PathLike[str] | None = None, *,
                 trusted_root: str | os.PathLike[str] | None = None):
        root = trusted_root or os.environ.get("PLUG_CONSOLE_UI_ROOT") or DEFAULT_UI_ROOT
        self.trusted_root = Path(os.path.abspath(root))
        configured = path or os.environ.get("PLUG_CONSOLE_UI") or self.trusted_root / os.path.basename(DEFAULT_UI_PATH)
        self.path = Path(os.path.abspath(configured))
        self.lock = threading.RLock()
        self._file_version: tuple[int, ...] | None = None
        self._digest: str | None = None
        self._document: dict[str, Any] | None = None
        self._error: str | None = None
        self._revision = 0
        self.reload(force=True)

    @contextmanager
    def _open_file(self):
        if self.path == self.trusted_root or not self.path.is_relative_to(self.trusted_root):
            raise UIGraphError("UI graph path is outside the trusted UI directory")
        # Each lookup is relative to its open parent. An editor can rename a
        # directory during a reload without redirecting the remaining lookups.
        flags = os.O_RDONLY | os.O_NOFOLLOW
        parent = os.open(os.sep, flags | os.O_DIRECTORY)
        try:
            for part in self.path.parts[1:-1]:
                child = os.open(part, flags | os.O_DIRECTORY, dir_fd=parent)
                os.close(parent)
                parent = child
            # O_NONBLOCK lets fstat reject a substituted FIFO without waiting.
            fd = os.open(self.path.name, flags | os.O_NONBLOCK, dir_fd=parent)
        finally:
            os.close(parent)
        try:
            with os.fdopen(fd, "rb", closefd=False) as file:
                yield file
        finally:
            os.close(fd)

    @property
    def revision(self) -> int:
        with self.lock:
            return self._revision

    @property
    def error(self) -> str | None:
        with self.lock:
            return self._error

    @staticmethod
    def _validate(doc: Any) -> dict[str, Any]:
        if not isinstance(doc, dict):
            raise UIGraphError("UI graph must be a JSON object")
        context = doc.get("@context")
        graph = doc.get("@graph")
        if not isinstance(context, dict):
            raise UIGraphError("UI graph is missing an object @context")
        if not isinstance(graph, list):
            raise UIGraphError("UI graph is missing an array @graph")
        ids: set[str] = set()
        for index, node in enumerate(graph):
            if not isinstance(node, dict):
                raise UIGraphError(f"UI graph node {index} is not an object")
            ident = node.get("@id")
            if not isinstance(ident, str) or not ident:
                raise UIGraphError(f"UI graph node {index} has no @id")
            if ident in ids:
                raise UIGraphError(f"UI graph contains duplicate @id {ident!r}")
            ids.add(ident)
        if not any(node.get("@type") == "ui:Workspace" for node in graph if isinstance(node, dict)):
            raise UIGraphError("UI graph must declare one ui:Workspace node")
        return doc

    def reload(self, force: bool = False) -> bool:
        """Reload a changed file, retaining the last valid document on errors.

        Returns true when the valid document changed. The error is available via
        ``error`` for the HTTP layer to expose as a visible ui-error event.
        """
        with self.lock:
            try:
                with self._open_file() as fh:
                    info = os.fstat(fh.fileno())
                    if not stat.S_ISREG(info.st_mode):
                        raise UIGraphError("UI graph must be a regular file")
                    version = (info.st_dev, info.st_ino, info.st_ctime_ns, info.st_mtime_ns, info.st_size)
                    if info.st_size > MAX_UI_BYTES:
                        raise UIGraphError("UI graph exceeds the size limit")
                    if not force and version == self._file_version:
                        return False
                    raw = fh.read(MAX_UI_BYTES + 1)
                    if len(raw) > MAX_UI_BYTES:
                        raise UIGraphError("UI graph exceeds the size limit")
            except (OSError, UIGraphError) as exc:
                self._file_version = None
                self._error = f"Cannot read UI graph: {exc}"
                return False

            self._file_version = version
            digest = hashlib.sha256(raw).hexdigest()
            if digest == self._digest:
                self._error = None
                return False
            try:
                document = self._validate(json.loads(raw.decode("utf-8")))
            except (UnicodeDecodeError, json.JSONDecodeError, RecursionError, UIGraphError) as exc:
                self._error = str(exc)
                return False
            self._digest = digest
            self._document, self._error = document, None
            self._revision += 1
            return True

    def document(self) -> dict[str, Any] | None:
        with self.lock:
            return self._document

    def response(self) -> tuple[dict[str, Any] | None, int, str | None]:
        """Return document, revision and current parse error atomically."""
        self.reload()
        with self.lock:
            return self._document, self._revision, self._error


ui_graph = UIGraphStore()
