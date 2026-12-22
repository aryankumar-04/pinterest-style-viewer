"""Read-only media and metadata scanner for Pinterest_Search."""

from __future__ import annotations

import hashlib
import json
import os
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from app.config import normalize_folder_str

IMAGE_EXTS = frozenset({".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif", ".tiff", ".tif", ".avif", ".heic"})
VIDEO_EXTS = frozenset({".mp4", ".webm", ".mov", ".mkv", ".avi", ".m4v"})

_HASH_CHUNK_BYTES = 1024 * 1024


def normalize_abs_key(raw: str | Path) -> str:
    """Stable lookup key for an absolute file/folder path (lowercase on Windows)."""
    norm = str(raw).replace("\\", "/")
    if len(norm) > 3:
        norm = norm.rstrip("/")
    return norm.lower() if os.name == "nt" else norm


def normalize_rel_path(raw: str) -> str:
    return raw.replace("\\", "/").lstrip("./").strip()


def compute_file_sha256(path: Path) -> str:
    """Compute SHA-256 hex digest of file contents (read-only, streamed)."""
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(_HASH_CHUNK_BYTES)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def wait_until_file_ready(
    path: Path,
    wait_seconds: float = 0.35,
    retries: int = 4,
    stop_event: Any | None = None,
) -> tuple[bool, int, float]:
    """Wait until a file has finished copying (stable size + mtime and readable).

    Returns (ready, size, mtime).
    """
    prev_sig: tuple[int, float] | None = None
    for attempt in range(max(1, retries + 1)):
        if stop_event is not None and stop_event.is_set():
            return False, 0, 0.0
        try:
            st = path.stat()
            if not path.is_file() or st.st_size <= 0:
                return False, 0, 0.0
            sig = (int(st.st_size), float(st.st_mtime))
            # Verify file can be opened for reading (catches Windows sharing locks during copy)
            with path.open("rb") as f:
                f.read(1)
            if prev_sig is not None and sig == prev_sig:
                return True, sig[0], sig[1]
            prev_sig = sig
        except OSError:
            prev_sig = None

        if attempt < retries:
            if stop_event is not None:
                if stop_event.wait(wait_seconds):
                    return False, 0, 0.0
            else:
                time.sleep(wait_seconds)

    if prev_sig is not None:
        return True, prev_sig[0], prev_sig[1]
    return False, 0, 0.0


@dataclass(frozen=True)
class ScannedFile:
    rel_path: str
    abs_path: Path
    kind: str  # "image" or "video"
    pin_id: str
    size: int
    mtime: float
    json_path: Path | None
    json_mtime: float | None
    folder_path: str = ""

    @property
    def abs_key(self) -> str:
        return normalize_abs_key(self.abs_path)


@dataclass(frozen=True)
class PinMetadata:
    pin_id: str
    title: str
    description: str
    alt_text: str
    board: str
    uploader: str
    pin_url: str
    search_text: str
    metadata_status: str


def _infer_pin_id(stem: str) -> str:
    """Extract Pinterest pin ID from filename stem (e.g., 123456_1 -> 123456)."""
    if "_" in stem:
        base, suffix = stem.rsplit("_", 1)
        if suffix.isdigit() and base:
            return base
    return stem


def _find_json_for_media(stem: str, json_map: dict[str, tuple[Path, float]]) -> tuple[Path | None, float | None]:
    """Match <stem>.json, falling back to <base>.json for multi-file pins like 123456_1.jpg."""
    if stem in json_map:
        return json_map[stem]
    if "_" in stem:
        base, suffix = stem.rsplit("_", 1)
        if suffix.isdigit() and base in json_map:
            return json_map[base]
    return None, None


def scan_media_folders(media_folders: list[str]) -> list[ScannedFile]:
    """Walk configured media folders (read-only) with os.scandir and return discovered media files."""
    results: list[ScannedFile] = []
    seen_roots: set[str] = set()
    valid_roots: list[tuple[str, Path]] = []
    for raw in media_folders:
        if not raw:
            continue
        folder_str = normalize_folder_str(raw)
        key = normalize_abs_key(folder_str)
        if key in seen_roots:
            continue
        root = Path(folder_str)
        if not root.exists() or not root.is_dir():
            continue
        seen_roots.add(key)
        valid_roots.append((folder_str, root))

    seen_abs_keys: set[str] = set()

    for folder_str, root in valid_roots:
        root_str = str(root)
        visited_dirs: set[str] = set()
        try:
            visited_dirs.add(normalize_abs_key(os.path.realpath(root_str)))
        except OSError:
            visited_dirs.add(normalize_abs_key(root_str))

        # Iterative DFS using os.scandir so DirEntry.stat() reuses cached Windows metadata.
        dir_stack: list[tuple[str, str]] = [(root_str, "")]
        while dir_stack:
            dirpath, rel_dir = dir_stack.pop()
            subdirs: list[tuple[str, str]] = []
            json_map: dict[str, tuple[Path, float]] = {}
            media_entries: list[tuple[str, str, str, int, float]] = []

            try:
                with os.scandir(dirpath) as it:
                    for entry in it:
                        name = entry.name
                        try:
                            if entry.is_dir(follow_symlinks=True):
                                real_dir = normalize_abs_key(os.path.realpath(entry.path))
                                if real_dir in visited_dirs:
                                    continue
                                visited_dirs.add(real_dir)
                                next_rel = f"{rel_dir}/{name}" if rel_dir else name
                                subdirs.append((entry.path, next_rel))
                                continue
                            if not entry.is_file(follow_symlinks=True):
                                continue
                        except OSError:
                            continue

                        dot_idx = name.rfind(".")
                        ext = name[dot_idx:].lower() if dot_idx >= 0 else ""
                        if ext == ".json":
                            try:
                                st = entry.stat(follow_symlinks=True)
                                stem = name[:dot_idx]
                                json_map[stem] = (Path(entry.path), float(st.st_mtime))
                            except OSError:
                                continue
                        elif ext in IMAGE_EXTS:
                            try:
                                st = entry.stat(follow_symlinks=True)
                                media_entries.append((name, entry.path, "image", int(st.st_size), float(st.st_mtime)))
                            except OSError:
                                continue
                        elif ext in VIDEO_EXTS:
                            try:
                                st = entry.stat(follow_symlinks=True)
                                media_entries.append((name, entry.path, "video", int(st.st_size), float(st.st_mtime)))
                            except OSError:
                                continue
            except OSError:
                continue

            if subdirs:
                subdirs.sort(key=lambda pair: pair[0], reverse=True)
                dir_stack.extend(subdirs)

            for name, abs_str, kind, size, mtime in media_entries:
                rel = normalize_rel_path(f"{rel_dir}/{name}" if rel_dir else name)
                abs_path = Path(abs_str)
                abs_key = normalize_abs_key(abs_path)
                if abs_key in seen_abs_keys:
                    continue
                seen_abs_keys.add(abs_key)
                dot_idx = name.rfind(".")
                stem = name[:dot_idx] if dot_idx > 0 else name
                json_path, json_mtime = _find_json_for_media(stem, json_map)
                results.append(
                    ScannedFile(
                        rel_path=rel,
                        abs_path=abs_path,
                        kind=kind,
                        pin_id=_infer_pin_id(stem),
                        size=size,
                        mtime=mtime,
                        json_path=json_path,
                        json_mtime=json_mtime,
                        folder_path=folder_str,
                    )
                )

    results.sort(key=lambda x: (x.folder_path.lower(), x.rel_path))
    return results


def read_json_metadata(json_path: Path | None, fallback_pin_id: str) -> tuple[PinMetadata | None, str | None]:
    """Read and parse a pin JSON file safely.

    Returns (PinMetadata, None) if valid or no JSON exists;
    returns (None, error_message) if JSON exists but is invalid or half-written.
    """
    if json_path is None:
        return (
            PinMetadata(
                pin_id=fallback_pin_id,
                title="",
                description="",
                alt_text="",
                board="",
                uploader="",
                pin_url="",
                search_text="",
                metadata_status="",
            ),
            None,
        )

    try:
        with json_path.open("r", encoding="utf-8") as f:
            data: Any = json.load(f)
        if not isinstance(data, dict):
            return None, "JSON root is not an object"
    except Exception as exc:
        return None, f"Invalid JSON ({json_path.name}): {exc}"

    def _s(key: str) -> str:
        val = data.get(key)
        return "" if val is None else str(val).strip()

    return (
        PinMetadata(
            pin_id=_s("id") or fallback_pin_id,
            title=_s("title"),
            description=_s("description"),
            alt_text=_s("alt_text"),
            board=_s("board"),
            uploader=_s("uploader"),
            pin_url=_s("pin_url"),
            search_text=_s("search_text"),
            metadata_status=_s("metadata_status"),
        ),
        None,
    )
