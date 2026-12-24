"""Incremental background indexer with content-hash caching, debounced sync worker, and backups."""

from __future__ import annotations

import logging
import os
import threading
import time
from dataclasses import dataclass
from typing import Any, Iterable

from app.backup import maybe_create_daily_backup
from app.config import AppConfig, normalize_folder_str
from app.db import Database, ExistingRecord
from app.embedder import EmbedderProtocol, load_rgb_image
from app.scanner import (
    ScannedFile,
    compute_file_sha256,
    normalize_abs_key,
    read_json_metadata,
    scan_media_folders,
    wait_until_file_ready,
)

logger = logging.getLogger(__name__)

MTIME_EPS = 1e-6


def _mtime_differs(a: float | None, b: float | None) -> bool:
    if a is None and b is None:
        return False
    if a is None or b is None:
        return True
    return abs(a - b) > MTIME_EPS


@dataclass
class IndexStatus:
    phase: str = "idle"  # idle | scanning | loading_model | indexing | paused | error
    done: int = 0
    total: int = 0
    errors: int = 0
    files_per_sec: float = 0.0
    eta_seconds: float | None = None

    def to_dict(self, sync_version: int = 0) -> dict[str, Any]:
        return {
            "phase": self.phase,
            "done": self.done,
            "total": self.total,
            "errors": self.errors,
            "files_per_sec": round(self.files_per_sec, 2),
            "eta_seconds": (None if self.eta_seconds is None else round(self.eta_seconds, 1)),
            "sync_version": sync_version,
        }


class Indexer:
    """Coordinates single-worker incremental sync, hash reuse, embedding, and daily backups."""

    def __init__(
        self,
        cfg: AppConfig,
        db: Database,
        embedder: EmbedderProtocol,
        on_text_changed: Any | None = None,
        auto_tagger: Any | None = None,
    ) -> None:
        self.cfg = cfg
        self.db = db
        self.embedder = embedder
        self._on_text_changed = on_text_changed
        self._auto_tagger = auto_tagger

        self._folders_lock = threading.RLock()
        self._status_lock = threading.RLock()
        self._status = IndexStatus()
        self._folder_totals: dict[str, int] = {}
        self._folder_pending: dict[str, int] = {}
        self._folder_scanning: set[str] = set()
        # Cross-folder progress bar session state (counts all supported files in processed folders)
        self._batch_active: bool = False
        self._batch_scanning: bool = False
        self._batch_complete: bool = False
        self._batch_seq: int = 0
        self._batch_done: dict[str, str] = {}     # abs_key -> folder_key
        self._batch_pending: dict[str, str] = {}  # abs_key -> folder_key
        self._batch_target_folders: set[str] = set()
        self._batch_pending_bar_trigger: bool = False
        self._batch_pending_explicit_all: bool = False
        self._batch_anchor_pct: float = 0.0
        self._batch_anchor_done: int = 0
        self._batch_high_water: float = 0.0
        self._batch_last_done: int = 0
        self._batch_last_total: int = 0
        self._batch_errors: int = 0
        self._folder_requeue_flag: bool = False
        self._run_lock = threading.Lock()
        self._pause_event = threading.Event()
        self._pause_event.set()  # set = not paused
        self._stop_event = threading.Event()

        # Single queued/debounced worker state
        self._sync_event = threading.Event()
        self._sync_lock = threading.Lock()
        self._sync_pending = False
        self._sync_deadline = 0.0
        self._worker_thread: threading.Thread | None = None
        self._bg_thread: threading.Thread | None = None
        self.last_timing: dict[str, float | int] = {
            "image_seconds": 0.0,
            "image_count": 0,
            "video_seconds": 0.0,
            "video_count": 0,
        }

    def get_folders_snapshot(self) -> list[str]:
        with self._folders_lock:
            return list(self.cfg.media_folders)

    def set_folders(self, raw_folders: list[str], trigger_sync: bool = True) -> list[str]:
        """Replace active folders, immediately hide old items, and optionally queue a reconcile sync."""
        cleaned: list[str] = []
        seen: set[str] = set()
        for entry in raw_folders:
            if not isinstance(entry, str) or not entry.strip():
                continue
            norm = normalize_folder_str(entry.strip())
            key = normalize_abs_key(norm)
            if key in seen:
                continue
            seen.add(key)
            cleaned.append(norm)

        with self._folders_lock:
            prev_keys = {normalize_abs_key(p) for p in self.cfg.media_folders}
            self.cfg.media_folders = cleaned
            new_keys = {normalize_abs_key(p) for p in cleaned}

        removed_folder_keys = prev_keys - new_keys
        added_folder_keys = new_keys - prev_keys

        if removed_folder_keys or added_folder_keys:
            with self._status_lock:
                if removed_folder_keys:
                    self._batch_pending = {
                        ak: fk for ak, fk in self._batch_pending.items() if fk not in removed_folder_keys
                    }
                    self._batch_target_folders -= removed_folder_keys
                    self._folder_pending = {
                        fk: cnt for fk, cnt in self._folder_pending.items() if fk not in removed_folder_keys
                    }
                    self._folder_scanning = {
                        fk for fk in self._folder_scanning if fk not in removed_folder_keys
                    }
                    if self._batch_active:
                        self._reanchor_locked()
                        done_cnt = len(self._batch_done)
                        pending_cnt = len(self._batch_pending)
                        total_cnt = done_cnt + pending_cnt
                        self._status.done = done_cnt
                        self._status.total = total_cnt
                        self._update_batch_progress_locked()
                        if (
                            pending_cnt == 0
                            and not added_folder_keys
                            and not self._batch_scanning
                            and not self._run_lock.locked()
                        ):
                            self._finalize_batch_locked()
                if added_folder_keys:
                    if trigger_sync:
                        self._batch_target_folders |= added_folder_keys
                        self._batch_pending_bar_trigger = True
                        self._start_batch_locked(scanning=True)
                        if self._status.phase != "paused":
                            self._status.phase = "scanning"
                    if self._run_lock.locked():
                        self._folder_requeue_flag = True

        deactivated = self.db.deactivate_outside_folders(cleaned)
        self.db.refresh_vectors()
        self.db.bump_sync_version()
        if deactivated > 0:
            self._notify_text_changed(rescan_visual=True)
        if trigger_sync and (added_folder_keys or removed_folder_keys):
            self.request_sync(immediate=True)
        return cleaned

    def get_folder_statuses(self) -> list[dict[str, Any]]:
        """Return per-folder indexing progress: total, indexed, failed, and Ready/Indexing."""
        folders = self.get_folders_snapshot()
        try:
            db_counts = self.db.get_per_folder_db_counts()
        except Exception:
            db_counts = {}
        with self._status_lock:
            phase = self._status.phase
            totals = dict(self._folder_totals)
            pending = dict(self._folder_pending)
            scanning_keys = set(self._folder_scanning)
        out: list[dict[str, Any]] = []
        active_indexing = phase in {"scanning", "loading_model", "indexing", "paused"}
        for folder in folders:
            fkey = normalize_abs_key(folder)
            name = os.path.basename(folder.rstrip("\\/")) or folder
            info = db_counts.get(fkey, {"total_db": 0, "indexed": 0, "failed": 0})
            indexed = int(info["indexed"])
            failed = int(info["failed"])
            known_total = totals.get(fkey, 0)
            total = max(known_total, int(info["total_db"]), indexed + failed)
            has_pending = pending.get(fkey, 0) > 0
            is_folder_busy = active_indexing and (
                phase in {"scanning", "loading_model"}
                or fkey in scanning_keys
                or has_pending
                or (total > 0 and (indexed + failed) < total)
            )
            out.append(
                {
                    "path": folder,
                    "key": fkey,
                    "name": name,
                    "total": total,
                    "indexed": indexed,
                    "failed": failed,
                    "status": "Indexing" if is_folder_busy else "Ready",
                }
            )
        return out

    def _has_pending_sync(self) -> bool:
        with self._sync_lock:
            return bool(self._sync_pending)

    def _is_key_pending(self, abs_key: str) -> bool:
        with self._status_lock:
            return abs_key in self._batch_pending

    def _start_batch_locked(self, scanning: bool = False) -> None:
        if not self._batch_active:
            self._batch_seq += 1
            self._batch_active = True
            self._batch_complete = False
            self._batch_done = {}
            self._batch_pending = {}
            self._batch_anchor_pct = 0.0
            self._batch_anchor_done = 0
            self._batch_high_water = 0.0
            self._batch_last_done = 0
            self._batch_last_total = 0
            self._batch_errors = 0
        if scanning:
            self._batch_scanning = True

    def _reanchor_locked(self) -> None:
        self._batch_anchor_pct = self._batch_high_water
        self._batch_anchor_done = len(self._batch_done)

    def _add_pending_items_locked(self, items: Iterable[tuple[str, str]]) -> None:
        new_items: list[tuple[str, str]] = []
        for abs_key, folder_key in items:
            if abs_key in self._batch_done or abs_key in self._batch_pending:
                continue
            new_items.append((abs_key, folder_key))
        if not new_items:
            return
        if self._batch_high_water > 0.0:
            self._reanchor_locked()
        for abs_key, folder_key in new_items:
            self._batch_pending[abs_key] = folder_key

    def _mark_batch_done(self, abs_key: str, folder_key: str) -> None:
        with self._status_lock:
            if abs_key in self._batch_pending:
                self._batch_pending.pop(abs_key, None)
                self._batch_done[abs_key] = folder_key
                self._update_batch_progress_locked()

    def _mark_batch_done_many(self, items: Iterable[tuple[str, str]]) -> None:
        with self._status_lock:
            changed = False
            for abs_key, folder_key in items:
                if abs_key in self._batch_pending:
                    self._batch_pending.pop(abs_key, None)
                    self._batch_done[abs_key] = folder_key
                    changed = True
            if changed:
                self._update_batch_progress_locked()

    def _update_batch_progress_locked(self, fps: float | None = None, eta: float | None = None) -> None:
        done_cnt = len(self._batch_done)
        pending_cnt = len(self._batch_pending)
        total_cnt = done_cnt + pending_cnt
        self._status.done = done_cnt
        self._status.total = total_cnt
        self._status.errors = self._batch_errors
        if fps is not None:
            self._status.files_per_sec = fps
        if eta is not None:
            self._status.eta_seconds = eta
        if total_cnt > 0:
            denom = max(1, total_cnt - self._batch_anchor_done)
            numer = max(0, done_cnt - self._batch_anchor_done)
            real_pct = self._batch_anchor_pct + (100.0 - self._batch_anchor_pct) * (numer / denom)
            if real_pct > 100.0:
                real_pct = 100.0
            # Never complete to 100% while more work is already queued to join this bar
            if pending_cnt == 0 and (self._has_pending_sync() or self._batch_scanning):
                real_pct = min(max(self._batch_high_water, real_pct), 99.0)
            if real_pct > self._batch_high_water:
                self._batch_high_water = real_pct

    def _finalize_batch_locked(self) -> None:
        if self._batch_active:
            done_cnt = len(self._batch_done)
            pending_cnt = len(self._batch_pending)
            total_cnt = done_cnt + pending_cnt
            final_total = max(total_cnt, done_cnt)
            self._batch_last_done = final_total
            self._batch_last_total = final_total
            self._status.done = final_total
            self._status.total = final_total
            self._batch_high_water = 100.0
            self._batch_complete = True
            self._batch_active = False
            self._batch_scanning = False
            self._batch_pending.clear()
            self._batch_done.clear()
            self._batch_target_folders.clear()
            self._batch_pending_bar_trigger = False
            self._batch_pending_explicit_all = False

    def get_status(self) -> dict[str, Any]:
        with self._status_lock:
            base = self._status.to_dict(sync_version=self.db.sync_version)
            phase = self._status.phase
            bar_active = bool(self._batch_active)
            bar_done = len(self._batch_done) if bar_active else (self._batch_last_done if self._batch_complete else 0)
            bar_total = (
                len(self._batch_done) + len(self._batch_pending)
                if bar_active
                else (self._batch_last_total if self._batch_complete else 0)
            )
            bar_percent = round(min(100.0, max(0.0, self._batch_high_water)), 2) if (bar_active or self._batch_complete) else 0.0
            bar_seq = self._batch_seq
            bar_complete = bool(self._batch_complete and not bar_active)
            bar_paused = bool(bar_active and phase == "paused")
        base["folders"] = self.get_folder_statuses()
        base["bar_active"] = bar_active
        base["bar_done"] = bar_done
        base["bar_total"] = bar_total
        base["bar_percent"] = bar_percent
        base["bar_seq"] = bar_seq
        base["bar_complete"] = bar_complete
        base["bar_paused"] = bar_paused
        return base

    @property
    def is_indexing(self) -> bool:
        with self._status_lock:
            return self._status.phase in {"scanning", "loading_model", "indexing", "paused"}

    def pause(self) -> bool:
        self._pause_event.clear()
        with self._status_lock:
            if self._status.phase == "indexing":
                self._status.phase = "paused"
        return True

    def resume(self) -> bool:
        self._pause_event.set()
        with self._status_lock:
            if self._status.phase == "paused":
                self._status.phase = "indexing"
        return True

    def stop(self) -> None:
        self._stop_event.set()
        self._pause_event.set()
        self._sync_event.set()

    def start_worker(self) -> None:
        """Start the single long-lived background sync worker thread."""
        with self._sync_lock:
            if self._worker_thread is not None and self._worker_thread.is_alive():
                return
            self._stop_event.clear()
            t = threading.Thread(target=self._worker_loop, daemon=True, name="indexer-worker")
            self._worker_thread = t
            t.start()

    def request_sync(self, immediate: bool = False) -> None:
        """Queue a debounced sync on the single worker (never drops events silently)."""
        delay = 0.0 if immediate else max(0.05, float(self.cfg.sync_debounce_seconds))
        target = time.monotonic() + delay
        with self._sync_lock:
            if not self._sync_pending or target < self._sync_deadline:
                self._sync_deadline = target
            self._sync_pending = True
        self._sync_event.set()
        # Ensure worker is running if called standalone after server startup
        if self._worker_thread is None or not self._worker_thread.is_alive():
            self.start_worker()

    def _worker_loop(self) -> None:
        poll_interval = max(5.0, float(self.cfg.fallback_poll_seconds))
        while not self._stop_event.is_set():
            triggered = self._sync_event.wait(timeout=poll_interval)
            if self._stop_event.is_set():
                break

            if triggered:
                self._sync_event.clear()
                # Wait out debounce window; coalesce multiple rapid events
                while not self._stop_event.is_set():
                    with self._sync_lock:
                        if not self._sync_pending:
                            break
                        remaining = self._sync_deadline - time.monotonic()
                        if remaining <= 0:
                            self._sync_pending = False
                            break
                    if self._stop_event.wait(timeout=min(remaining, 0.25)):
                        return
                if self._stop_event.is_set():
                    break

            try:
                self.run_incremental_scan()
            except Exception as exc:
                logger.error("Background sync pass failed: %s", exc)

    def start_background_scan(self) -> bool:
        """Queue an immediate background scan on the single worker."""
        with self._status_lock:
            self._batch_pending_bar_trigger = True
            self._batch_pending_explicit_all = True
            self._start_batch_locked(scanning=True)
            if self._status.phase != "paused":
                self._status.phase = "scanning"
        self.request_sync(immediate=True)
        return True

    def wait_until_idle(self, timeout: float | None = None) -> None:
        if self._bg_thread is not None:
            self._bg_thread.join(timeout=timeout)

    def _set_status(self, **kwargs: Any) -> None:
        with self._status_lock:
            for k, v in kwargs.items():
                setattr(self._status, k, v)

    def _wait_if_paused(self) -> bool:
        """Block while paused; returns False if stop was requested."""
        while not self._pause_event.is_set():
            if self._stop_event.is_set():
                return False
            time.sleep(0.2)
        return not self._stop_event.is_set()

    def run_incremental_scan(
        self,
        scanned_files: list[ScannedFile] | None = None,
        allow_bar: bool = True,
    ) -> dict[str, int]:
        """Run one incremental sync pass (reusing cached embeddings) and return counts."""
        if not self._run_lock.acquire(blocking=False):
            # Never silently drop: ensure worker runs again once current pass finishes
            with self._sync_lock:
                self._sync_pending = True
                self._sync_deadline = time.monotonic()
            self._sync_event.set()
            return {
                "new": 0,
                "changed": 0,
                "reused": 0,
                "reactivated": 0,
                "text_only": 0,
                "removed": 0,
                "skipped": 0,
                "errors": 0,
            }

        counts = {
            "new": 0,
            "changed": 0,
            "reused": 0,
            "reactivated": 0,
            "text_only": 0,
            "removed": 0,
            "skipped": 0,
            "errors": 0,
        }
        requeued_mid_run = False
        try:
            with self._status_lock:
                self._folder_requeue_flag = False
                bar_triggered = allow_bar and (self._batch_pending_bar_trigger or self._batch_active)
                explicit_all = self._batch_pending_explicit_all
                target_folders = set(self._batch_target_folders)
                self._batch_pending_bar_trigger = False
                if bar_triggered:
                    self._start_batch_locked(scanning=True)
                    if self._status.phase != "paused":
                        self._status.phase = "scanning"
                    self._update_batch_progress_locked()
                else:
                    self._status.phase = "scanning"
                    self._status.done = 0
                    self._status.total = 0
                    self._status.errors = 0
                    self._status.files_per_sec = 0.0
                    self._status.eta_seconds = None
            folders = self.get_folders_snapshot()
            files = scanned_files if scanned_files is not None else scan_media_folders(folders)
            # Record authoritative on-disk totals per active folder
            folder_totals_now: dict[str, int] = {normalize_abs_key(p): 0 for p in folders}
            for sf in files:
                fkey = normalize_abs_key(sf.folder_path)
                folder_totals_now[fkey] = folder_totals_now.get(fkey, 0) + 1
            active_folder_keys_now = set(folder_totals_now.keys())
            with self._status_lock:
                self._folder_totals = folder_totals_now
            existing = self.db.get_all_existing()
            cached_hashes = self.db.get_cached_hashes(self.cfg.model_version)
            model_ver = self.cfg.model_version

            disk_by_abs = {f.abs_key: f for f in files}
            removed_keys = [
                rec.abs_key
                for rec in existing.values()
                if rec.active and rec.abs_key not in disk_by_abs
            ]

            to_reactivate: list[str] = []
            to_reactivate_pairs: list[tuple[str, str]] = []
            to_text_only: list[tuple[ScannedFile, ExistingRecord]] = []
            to_hash_candidates: list[tuple[ScannedFile, bool]] = []
            already_ready_pairs: list[tuple[str, str]] = []

            for sf in files:
                fkey = normalize_abs_key(sf.folder_path)
                rec = existing.get(sf.abs_key)
                if rec is None:
                    to_hash_candidates.append((sf, True))
                    continue

                media_changed = (sf.size != rec.size) or _mtime_differs(sf.mtime, rec.mtime)
                needs_model = (rec.model_version != model_ver) or (not rec.has_embedding)

                if media_changed:
                    to_hash_candidates.append((sf, False))
                    continue

                if rec.status == "error":
                    # Retry corrupt media only if its mtime/size changes
                    if not rec.active:
                        to_reactivate.append(rec.abs_key)
                        to_reactivate_pairs.append((rec.abs_key, fkey))
                    else:
                        already_ready_pairs.append((sf.abs_key, fkey))
                    counts["skipped"] += 1
                    continue

                if needs_model:
                    to_hash_candidates.append((sf, False))
                    continue

                if not rec.active:
                    to_reactivate.append(rec.abs_key)
                    to_reactivate_pairs.append((rec.abs_key, fkey))
                    counts["reactivated"] += 1

                if _mtime_differs(sf.json_mtime, rec.json_mtime):
                    to_text_only.append((sf, rec))
                else:
                    if rec.active:
                        already_ready_pairs.append((sf.abs_key, fkey))
                    counts["skipped"] += 1

            # Register ALL supported files in target folder(s) (or all work items on watcher/poll sync)
            has_file_work = bool(to_reactivate or to_text_only or to_hash_candidates)
            with self._status_lock:
                # Merge any folders added while scan_media_folders() was running
                target_folders |= self._batch_target_folders
                if self._batch_pending_explicit_all:
                    explicit_all = True
                if allow_bar and (self._batch_active or has_file_work):
                    self._start_batch_locked(scanning=False)
                    self._batch_scanning = False
                    # All files that actually need work belong in the bar
                    work_pairs: list[tuple[str, str]] = list(to_reactivate_pairs)
                    for sf, _rec in to_text_only:
                        fk = normalize_abs_key(sf.folder_path)
                        if fk in active_folder_keys_now:
                            work_pairs.append((sf.abs_key, fk))
                    for sf, _is_new in to_hash_candidates:
                        fk = normalize_abs_key(sf.folder_path)
                        if fk in active_folder_keys_now:
                            work_pairs.append((sf.abs_key, fk))
                    # For added/re-added or explicitly scanned folders, include ALL supported files
                    for sf in files:
                        fk = normalize_abs_key(sf.folder_path)
                        if fk not in active_folder_keys_now:
                            continue
                        if explicit_all or fk in target_folders:
                            work_pairs.append((sf.abs_key, fk))
                    self._add_pending_items_locked(work_pairs)
                    self._update_batch_progress_locked()
                elif not allow_bar:
                    self._batch_scanning = False

            # 1. Hide deleted / removed files without deleting cached embeddings
            if removed_keys:
                counts["removed"] = self.db.deactivate_by_abs_keys(removed_keys)
                self.db.refresh_vectors()
                self.db.bump_sync_version()

            # Already-active, unchanged files are immediately search-ready
            if already_ready_pairs:
                self._mark_batch_done_many(already_ready_pairs)

            # 2. Re-activate previously cached files that returned to active folders
            if to_reactivate:
                self.db.activate_by_abs_keys(to_reactivate)
                self.db.refresh_vectors()
                self.db.bump_sync_version()
                text_only_keys = {sf.abs_key for sf, _rec in to_text_only}
                self._mark_batch_done_many(
                    (ak, fk) for ak, fk in to_reactivate_pairs if ak not in text_only_keys
                )

            # 3. Text-only updates (JSON added/changed without touching embeddings)
            if to_text_only:
                text_batch: list[dict[str, Any]] = []
                text_batch_keys: list[tuple[str, str]] = []
                for sf, _rec in to_text_only:
                    sf_fkey = normalize_abs_key(sf.folder_path)
                    meta, json_err = read_json_metadata(sf.json_path, sf.pin_id)
                    if json_err or meta is None:
                        logger.warning("Skipping invalid JSON for %s: %s", sf.rel_path, json_err)
                        counts["skipped"] += 1
                        self._mark_batch_done(sf.abs_key, sf_fkey)
                        continue
                    text_batch.append(
                        {
                            "abs_key": sf.abs_key,
                            "pin_id": meta.pin_id,
                            "json_mtime": sf.json_mtime,
                            "title": meta.title,
                            "description": meta.description,
                            "alt_text": meta.alt_text,
                            "board": meta.board,
                            "uploader": meta.uploader,
                            "pin_url": meta.pin_url,
                            "search_text": meta.search_text,
                            "metadata_status": meta.metadata_status,
                            "active": True,
                        }
                    )
                    text_batch_keys.append((sf.abs_key, sf_fkey))
                    counts["text_only"] += 1
                    if len(text_batch) >= self.cfg.commit_interval:
                        self.db.update_text_batch(text_batch)
                        self.db.refresh_vectors()
                        self.db.bump_sync_version()
                        self._mark_batch_done_many(text_batch_keys)
                        self._notify_text_changed(rescan_visual=False)
                        text_batch.clear()
                        text_batch_keys.clear()
                if text_batch:
                    self.db.update_text_batch(text_batch)
                    self.db.refresh_vectors()
                    self.db.bump_sync_version()
                    self._mark_batch_done_many(text_batch_keys)
                    self._notify_text_changed(rescan_visual=False)
                    text_batch_keys.clear()

            # 4. Wait until new/changed files finish copying, compute hash, reuse cache where possible
            reused_rows: list[dict[str, Any]] = []
            reused_batch_keys: list[tuple[str, str]] = []
            embed_queue: list[tuple[ScannedFile, bool, str]] = []

            for sf, is_new in to_hash_candidates:
                if self._stop_event.is_set():
                    break
                sf_fkey = normalize_abs_key(sf.folder_path)
                ready, stable_size, stable_mtime = wait_until_file_ready(
                    sf.abs_path,
                    wait_seconds=self.cfg.file_ready_wait_seconds,
                    retries=self.cfg.file_ready_retries,
                    stop_event=self._stop_event,
                )
                if not ready:
                    logger.debug("File not ready yet (will retry next sync): %s", sf.abs_path)
                    counts["skipped"] += 1
                    self._mark_batch_done(sf.abs_key, sf_fkey)
                    continue
                if stable_size != sf.size or _mtime_differs(stable_mtime, sf.mtime):
                    sf = ScannedFile(
                        rel_path=sf.rel_path,
                        abs_path=sf.abs_path,
                        kind=sf.kind,
                        pin_id=sf.pin_id,
                        size=stable_size,
                        mtime=stable_mtime,
                        json_path=sf.json_path,
                        json_mtime=sf.json_mtime,
                        folder_path=sf.folder_path,
                    )
                try:
                    content_hash = compute_file_sha256(sf.abs_path)
                except OSError as exc:
                    logger.debug("Could not hash %s (%s); will retry next sync", sf.rel_path, exc)
                    counts["skipped"] += 1
                    self._mark_batch_done(sf.abs_key, sf_fkey)
                    continue

                if content_hash in cached_hashes:
                    reused_rows.append(
                        self._build_ok_row(sf, content_hash, model_ver, embedding=None)
                    )
                    reused_batch_keys.append((sf.abs_key, sf_fkey))
                    counts["reused"] += 1
                    if len(reused_rows) >= self.cfg.commit_interval:
                        self.db.upsert_items_batch(reused_rows)
                        self.db.refresh_vectors()
                        self.db.bump_sync_version()
                        self._mark_batch_done_many(reused_batch_keys)
                        reused_rows.clear()
                        reused_batch_keys.clear()
                else:
                    embed_queue.append((sf, is_new, content_hash))

            if reused_rows:
                self.db.upsert_items_batch(reused_rows)
                self.db.refresh_vectors()
                self.db.bump_sync_version()
                self._mark_batch_done_many(reused_batch_keys)
                reused_rows.clear()
                reused_batch_keys.clear()

            # 5. Embed only truly unseen content (never embed duplicate content twice)
            total_embed = len(embed_queue)
            active_folder_keys = {normalize_abs_key(p) for p in self.get_folders_snapshot()}
            pending_per_folder: dict[str, int] = {}
            for q_sf, _q_new, _q_hash in embed_queue:
                qfkey = normalize_abs_key(q_sf.folder_path)
                if qfkey not in active_folder_keys:
                    continue
                pending_per_folder[qfkey] = pending_per_folder.get(qfkey, 0) + 1
            with self._status_lock:
                self._folder_pending = pending_per_folder
                self._folder_scanning = set(pending_per_folder.keys())
                if allow_bar and total_embed > 0 and pending_per_folder:
                    self._start_batch_locked(scanning=False)
                    embed_pairs = [
                        (q_sf.abs_key, normalize_abs_key(q_sf.folder_path))
                        for q_sf, _q_new, _q_hash in embed_queue
                        if normalize_abs_key(q_sf.folder_path) in active_folder_keys
                    ]
                    self._add_pending_items_locked(embed_pairs)
                    self._update_batch_progress_locked()
            if total_embed > 0 and not self._stop_event.is_set():
                if not self.embedder.is_loaded:
                    with self._status_lock:
                        if self._status.phase != "paused":
                            self._status.phase = "loading_model"
                    self.embedder.encode_text_query("warmup")

                with self._status_lock:
                    if self._status.phase != "paused":
                        self._status.phase = "indexing"
                    self._update_batch_progress_locked()
                start_t = time.perf_counter()
                done = 0
                img_time = 0.0
                img_done = 0
                vid_time = 0.0
                vid_done = 0
                pending_db_rows: list[dict[str, Any]] = []
                pending_tag_entries: list[tuple[str, Any]] = []
                pending_batch_keys: list[tuple[str, str]] = []

                def _flush_pending_batch() -> None:
                    if not pending_db_rows:
                        if pending_batch_keys:
                            self._mark_batch_done_many(pending_batch_keys)
                            pending_batch_keys.clear()
                        return
                    self.db.upsert_items_batch(pending_db_rows)
                    if pending_tag_entries and self._auto_tagger is not None:
                        try:
                            self._auto_tagger.tag_batch(self.db, pending_tag_entries)
                        except Exception as tag_exc:
                            logger.warning("Auto-tagging batch failed: %s", tag_exc)
                    pending_tag_entries.clear()
                    pending_db_rows.clear()
                    self.db.refresh_vectors()
                    self.db.bump_sync_version()
                    if pending_batch_keys:
                        self._mark_batch_done_many(pending_batch_keys)
                        pending_batch_keys.clear()

                idx = 0
                while idx < total_embed:
                    if not self._wait_if_paused():
                        break

                    # If a new folder was added while indexing, flush and re-scan so it joins the same bar
                    with self._status_lock:
                        should_requeue = self._folder_requeue_flag
                    if should_requeue:
                        requeued_mid_run = True
                        break

                    sf, is_new, content_hash = embed_queue[idx]
                    sf_fkey = normalize_abs_key(sf.folder_path)

                    # Skip files whose folder was removed while indexing
                    if allow_bar and self._batch_active and not self._is_key_pending(sf.abs_key):
                        idx += 1
                        continue

                    # Same-run duplicate content reuse (e.g., two copies added at once)
                    if content_hash in cached_hashes:
                        idx += 1
                        pending_db_rows.append(
                            self._build_ok_row(sf, content_hash, model_ver, embedding=None)
                        )
                        pending_batch_keys.append((sf.abs_key, sf_fkey))
                        counts["reused"] += 1
                        done += 1
                    elif sf.kind == "image":
                        t_batch = time.perf_counter()
                        img_group: list[tuple[ScannedFile, bool, str, Any]] = []
                        while idx < total_embed and len(img_group) < self.cfg.batch_size:
                            cand_sf, cand_new, cand_hash = embed_queue[idx]
                            if cand_sf.kind != "image":
                                break
                            if cand_hash in cached_hashes:
                                break
                            # Avoid embedding the same hash twice inside the same batch
                            if any(item[2] == cand_hash for item in img_group):
                                break
                            idx += 1
                            cand_fkey = normalize_abs_key(cand_sf.folder_path)
                            if allow_bar and self._batch_active and not self._is_key_pending(cand_sf.abs_key):
                                continue
                            try:
                                pil_img = load_rgb_image(cand_sf.abs_path)
                                img_group.append((cand_sf, cand_new, cand_hash, pil_img))
                            except Exception as exc:
                                logger.warning("Error loading image %s: %s", cand_sf.rel_path, exc)
                                pending_db_rows.append(
                                    self._build_error_row(cand_sf, cand_hash, model_ver, f"Image load failed: {exc}")
                                )
                                pending_batch_keys.append((cand_sf.abs_key, cand_fkey))
                                counts["errors"] += 1
                                with self._status_lock:
                                    self._batch_errors += 1
                                done += 1

                        if img_group:
                            try:
                                vecs = self.embedder.encode_images(
                                    [item[3] for item in img_group],
                                    batch_size=self.cfg.batch_size,
                                )
                                for (g_sf, g_new, g_hash, _), vec in zip(img_group, vecs):
                                    g_fkey = normalize_abs_key(g_sf.folder_path)
                                    pending_db_rows.append(
                                        self._build_ok_row(g_sf, g_hash, model_ver, embedding=vec)
                                    )
                                    pending_batch_keys.append((g_sf.abs_key, g_fkey))
                                    pending_tag_entries.append((g_hash, vec))
                                    cached_hashes.add(g_hash)
                                    counts["new" if g_new else "changed"] += 1
                                    done += 1
                                    img_done += 1
                            except Exception as exc:
                                logger.warning("Batch image encode failed (%s), retrying singly", exc)
                                for g_sf, g_new, g_hash, g_img in img_group:
                                    g_fkey = normalize_abs_key(g_sf.folder_path)
                                    try:
                                        vec = self.embedder.encode_images([g_img], batch_size=1)[0]
                                        pending_db_rows.append(
                                            self._build_ok_row(g_sf, g_hash, model_ver, embedding=vec)
                                        )
                                        pending_tag_entries.append((g_hash, vec))
                                        cached_hashes.add(g_hash)
                                        counts["new" if g_new else "changed"] += 1
                                        img_done += 1
                                    except Exception as single_exc:
                                        logger.warning("Error encoding image %s: %s", g_sf.rel_path, single_exc)
                                        pending_db_rows.append(
                                            self._build_error_row(
                                                g_sf, g_hash, model_ver, f"Image encode failed: {single_exc}"
                                            )
                                        )
                                        counts["errors"] += 1
                                        with self._status_lock:
                                            self._batch_errors += 1
                                    pending_batch_keys.append((g_sf.abs_key, g_fkey))
                                    done += 1
                        img_time += time.perf_counter() - t_batch
                    else:
                        t_vid = time.perf_counter()
                        idx += 1
                        try:
                            vec = self.embedder.encode_video(sf.abs_path, num_frames=self.cfg.video_frames)
                            pending_db_rows.append(
                                self._build_ok_row(sf, content_hash, model_ver, embedding=vec)
                            )
                            pending_tag_entries.append((content_hash, vec))
                            cached_hashes.add(content_hash)
                            counts["new" if is_new else "changed"] += 1
                            vid_done += 1
                        except Exception as exc:
                            logger.warning("Error encoding video %s: %s", sf.rel_path, exc)
                            pending_db_rows.append(
                                self._build_error_row(sf, content_hash, model_ver, f"Video encode failed: {exc}")
                            )
                            counts["errors"] += 1
                            with self._status_lock:
                                self._batch_errors += 1
                        pending_batch_keys.append((sf.abs_key, sf_fkey))
                        done += 1
                        vid_time += time.perf_counter() - t_vid

                    if len(pending_db_rows) >= self.cfg.commit_interval or sf.kind == "video":
                        _flush_pending_batch()

                    elapsed = max(1e-6, time.perf_counter() - start_t)
                    fps = done / elapsed
                    with self._status_lock:
                        pending_left = len(self._batch_pending)
                        eta = (pending_left / fps) if fps > 0 else None
                        self._update_batch_progress_locked(fps=fps, eta=eta)
                        report_done = self._status.done
                        report_total = self._status.total

                    if done > 0 and (done % self.cfg.log_interval == 0 or done == total_embed):
                        eta_str = f"{eta:.1f}s" if eta is not None else "?"
                        print(f"[index] {report_done}/{report_total} ({fps:.2f} files/s, ETA {eta_str})")

                if pending_db_rows or pending_batch_keys:
                    _flush_pending_batch()

                self.last_timing = {
                    "image_seconds": img_time,
                    "image_count": img_done,
                    "video_seconds": vid_time,
                    "video_count": vid_done,
                }

            any_changed = (
                counts["new"] > 0
                or counts["changed"] > 0
                or counts["reused"] > 0
                or counts["reactivated"] > 0
                or counts["text_only"] > 0
                or counts["removed"] > 0
            )
            summary = (
                f"{counts['new']} new, {counts['changed']} changed, "
                f"{counts['reused']} reused, {counts['reactivated']} reactivated, "
                f"{counts['text_only']} text-only updates, "
                f"{counts['removed']} hidden, {counts['skipped']} skipped"
            )
            print(f"[scan] {summary}")
            logger.info("Scan finished: %s (errors=%d)", summary, counts["errors"])

            with self._status_lock:
                folder_requeued = self._folder_requeue_flag
            continue_batch = (requeued_mid_run or folder_requeued or self._has_pending_sync()) and not self._stop_event.is_set()
            if continue_batch:
                with self._status_lock:
                    self._folder_requeue_flag = False
                    if self._batch_active:
                        self._update_batch_progress_locked()
                        if self._status.phase != "paused":
                            self._status.phase = "scanning"
                with self._sync_lock:
                    self._sync_pending = True
                    self._sync_deadline = time.monotonic()
                self._sync_event.set()
            else:
                with self._status_lock:
                    self._folder_pending = {}
                    self._folder_scanning = set()
                    self._folder_requeue_flag = False
                    self._finalize_batch_locked()
                    self._status.phase = "idle"
                    self._status.files_per_sec = 0.0
                    self._status.eta_seconds = 0.0
            if any_changed:
                if self._auto_tagger is not None:
                    try:
                        added_tags = self._auto_tagger.backfill_missing_tags(self.db)
                        if added_tags > 0:
                            self.db.refresh_vectors()
                            self.db.bump_sync_version()
                    except Exception as tag_exc:
                        logger.debug("Post-scan auto-tag backfill failed: %s", tag_exc)
                self._notify_text_changed(rescan_visual=True)
                try:
                    maybe_create_daily_backup(self.db.db_path)
                except Exception as exc:
                    logger.warning("Daily backup check failed: %s", exc)
            return counts
        except Exception as exc:
            logger.exception("Scan failed: %s", exc)
            self._set_status(phase="error")
            raise
        finally:
            self._run_lock.release()

    def _notify_text_changed(self, rescan_visual: bool) -> None:
        if callable(self._on_text_changed):
            try:
                self._on_text_changed(rescan_visual)
            except Exception as exc:
                logger.debug("on_text_changed callback failed: %s", exc)

    @staticmethod
    def _build_ok_row(
        sf: ScannedFile,
        content_hash: str,
        model_version: str,
        embedding: Any | None,
    ) -> dict[str, Any]:
        meta, json_err = read_json_metadata(sf.json_path, sf.pin_id)
        if json_err or meta is None:
            logger.warning("Ignoring invalid JSON during embed for %s: %s", sf.rel_path, json_err)
            return {
                "abs_key": sf.abs_key,
                "abs_path": str(sf.abs_path),
                "folder_path": sf.folder_path,
                "rel_path": sf.rel_path,
                "kind": sf.kind,
                "pin_id": sf.pin_id,
                "size": sf.size,
                "mtime": sf.mtime,
                "json_mtime": None,
                "content_hash": content_hash,
                "model_version": model_version,
                "active": True,
                "title": "",
                "description": "",
                "alt_text": "",
                "board": "",
                "uploader": "",
                "pin_url": "",
                "search_text": "",
                "metadata_status": "",
                "embedding": embedding,
                "status": "indexed",
                "error_message": "",
            }
        return {
            "abs_key": sf.abs_key,
            "abs_path": str(sf.abs_path),
            "folder_path": sf.folder_path,
            "rel_path": sf.rel_path,
            "kind": sf.kind,
            "pin_id": meta.pin_id,
            "size": sf.size,
            "mtime": sf.mtime,
            "json_mtime": sf.json_mtime,
            "content_hash": content_hash,
            "model_version": model_version,
            "active": True,
            "title": meta.title,
            "description": meta.description,
            "alt_text": meta.alt_text,
            "board": meta.board,
            "uploader": meta.uploader,
            "pin_url": meta.pin_url,
            "search_text": meta.search_text,
            "metadata_status": meta.metadata_status,
            "embedding": embedding,
            "status": "indexed",
            "error_message": "",
        }

    @staticmethod
    def _build_error_row(
        sf: ScannedFile,
        content_hash: str | None,
        model_version: str,
        error_message: str,
    ) -> dict[str, Any]:
        return {
            "abs_key": sf.abs_key,
            "abs_path": str(sf.abs_path),
            "folder_path": sf.folder_path,
            "rel_path": sf.rel_path,
            "kind": sf.kind,
            "pin_id": sf.pin_id,
            "size": sf.size,
            "mtime": sf.mtime,
            "json_mtime": sf.json_mtime,
            "content_hash": content_hash,
            "model_version": model_version,
            "active": True,
            "title": "",
            "description": "",
            "alt_text": "",
            "board": "",
            "uploader": "",
            "pin_url": "",
            "search_text": "",
            "metadata_status": "",
            "embedding": None,
            "status": "error",
            "error_message": error_message,
        }
