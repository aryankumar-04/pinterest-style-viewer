"""CLI entry point for Pinterest_Search."""

from __future__ import annotations

import argparse
import logging
import os
import signal
import sys
import time
from logging.handlers import RotatingFileHandler
from pathlib import Path

import psutil
import uvicorn

from app.backup import restore_latest_good_backup, verify_sqlite_integrity
from app.config import BASE_DIR, AppConfig, load_config
from app.db import Database
from app.embedder import ClipEmbedder
from app.indexer import Indexer
from app.scanner import ScannedFile, read_json_metadata, scan_media_folders
from app.search import run_search
from app.server import create_app
from app.text_index import normalize_text


def setup_logging(logs_dir: Path) -> None:
    logs_dir.mkdir(parents=True, exist_ok=True)
    log_file = logs_dir / "pinterest_search.log"
    fmt = logging.Formatter("%(asctime)s [%(levelname)s] %(name)s: %(message)s")

    root = logging.getLogger()
    root.setLevel(logging.INFO)
    if not root.handlers:
        fh = RotatingFileHandler(log_file, maxBytes=2_000_000, backupCount=3, encoding="utf-8")
        fh.setFormatter(fmt)
        sh = logging.StreamHandler(sys.stdout)
        sh.setLevel(logging.WARNING)
        sh.setFormatter(fmt)
        root.addHandler(fh)
        root.addHandler(sh)


def pick_test_sample(all_files: list[ScannedFile], count: int) -> list[ScannedFile]:
    """Deterministically pick a diverse sample: images & videos, with & without JSON."""
    if len(all_files) <= count:
        return all_files

    img_rich: list[ScannedFile] = []
    img_plain_json: list[ScannedFile] = []
    img_no_json: list[ScannedFile] = []
    vid_json: list[ScannedFile] = []
    vid_no_json: list[ScannedFile] = []

    for sf in all_files:
        if sf.kind == "video":
            if sf.json_path is not None:
                vid_json.append(sf)
            else:
                vid_no_json.append(sf)
        else:
            if sf.json_path is None:
                img_no_json.append(sf)
            else:
                meta, err = read_json_metadata(sf.json_path, sf.pin_id)
                if err is None and meta is not None and (meta.title or meta.description or meta.alt_text):
                    img_rich.append(sf)
                else:
                    img_plain_json.append(sf)

    chosen: list[ScannedFile] = []
    seen: set[str] = set()

    def _take(pool: list[ScannedFile], target: int) -> None:
        if not pool or target <= 0:
            return
        step = max(1, len(pool) // max(1, target))
        picked = 0
        for item in pool[::step]:
            if item.rel_path not in seen:
                chosen.append(item)
                seen.add(item.rel_path)
                picked += 1
                if picked >= target or len(chosen) >= count:
                    return
        for item in pool:
            if item.rel_path not in seen:
                chosen.append(item)
                seen.add(item.rel_path)
                picked += 1
                if picked >= target or len(chosen) >= count:
                    return

    vid_target = min(len(vid_json) + len(vid_no_json), max(2, count // 5))
    _take(vid_json, min(len(vid_json), max(1, vid_target // 2)))
    _take(vid_no_json, vid_target - len(chosen))

    remaining = count - len(chosen)
    rich_target = max(1, remaining // 2)
    _take(img_rich, rich_target)
    _take(img_plain_json, min(2, count - len(chosen)))
    _take(img_no_json, count - len(chosen))

    if len(chosen) < count:
        _take(all_files, count - len(chosen))

    chosen.sort(key=lambda x: x.rel_path)
    return chosen[:count]


def run_test_mode(cfg: AppConfig, sample_size: int, reset_db: bool = False) -> int:
    test_db_path = BASE_DIR / "index_test.db"
    cfg.db_path = test_db_path
    if reset_db and test_db_path.exists():
        for suffix in ("", "-wal", "-shm"):
            p = Path(f"{test_db_path}{suffix}")
            if p.exists():
                p.unlink()

    print(f"=== Pinterest_Search --test {sample_size} ===")
    print(f"Database: {test_db_path}")

    all_files = scan_media_folders(cfg.media_folders)
    db = Database(test_db_path)

    existing_map = db.get_all_existing()
    if not reset_db and len(existing_map) == sample_size:
        by_rel = {f.rel_path: f for f in all_files}
        sample = [by_rel[rel] for rel in sorted(existing_map.keys()) if rel in by_rel]
        if len(sample) < sample_size:
            sample = pick_test_sample(all_files, sample_size)
    else:
        sample = pick_test_sample(all_files, sample_size)

    n_img = sum(1 for f in sample if f.kind == "image")
    n_vid = sum(1 for f in sample if f.kind == "video")
    n_json = sum(1 for f in sample if f.json_path is not None)
    print(f"Sample: {len(sample)} files ({n_img} images, {n_vid} videos, {n_json} with JSON, {len(sample) - n_json} without JSON)")

    embedder = ClipEmbedder(cfg)
    indexer = Indexer(cfg, db, embedder)

    t0 = time.perf_counter()
    embedder.load()
    model_load_s = time.perf_counter() - t0
    print(f"Model load time: {model_load_s:.2f}s (cpu_threads={cfg.resolved_cpu_threads()})")

    proc = psutil.Process(os.getpid())
    proc.cpu_percent(interval=None)

    t_idx_start = time.perf_counter()
    counts = indexer.run_incremental_scan(scanned_files=sample)
    idx_elapsed = time.perf_counter() - t_idx_start

    cpu_pct = proc.cpu_percent(interval=None)
    mem_mb = proc.memory_info().rss / (1024 * 1024)
    db._get_conn().execute("PRAGMA wal_checkpoint(TRUNCATE);")
    db_size_kb = test_db_path.stat().st_size / 1024.0 if test_db_path.exists() else 0.0

    print(f"Index pass finished in {idx_elapsed:.2f}s | counts={counts}")
    t_info = indexer.last_timing
    sec_per_img = (t_info["image_seconds"] / t_info["image_count"]) if t_info["image_count"] else 0.0
    sec_per_vid = (t_info["video_seconds"] / t_info["video_count"]) if t_info["video_count"] else 0.0
    print(f"Seconds per image: {sec_per_img:.3f}s ({t_info['image_count']} imgs) | Seconds per video: {sec_per_vid:.3f}s ({t_info['video_count']} vids)")
    print(f"Process CPU%: {cpu_pct:.1f}% | RSS Memory: {mem_mb:.1f} MB | DB size: {db_size_kb:.1f} KB")

    # Find a real person/subject name from a JSON title in the sample
    skip_words = {"on", "in", "at", "the", "and", "of", "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"}
    sample_title_query = None
    for sf in sample:
        if sf.json_path is not None:
            meta, err = read_json_metadata(sf.json_path, sf.pin_id)
            if err is None and meta and meta.title.strip():
                norm_title = normalize_text(meta.title)
                words = [w for w in norm_title.split() if w.isalpha() and len(w) >= 2 and w.lower() not in skip_words]
                if len(words) >= 2 and len(norm_title) <= 35:
                    sample_title_query = " ".join(words[:2])
                    break
    if not sample_title_query:
        for sf in sample:
            if sf.json_path is not None:
                meta, err = read_json_metadata(sf.json_path, sf.pin_id)
                if err is None and meta and meta.title.strip():
                    norm_title = normalize_text(meta.title)
                    words = [w for w in norm_title.split() if w.isalpha() and len(w) >= 3]
                    if words:
                        sample_title_query = " ".join(words[:2])
                        break
    if not sample_title_query:
        sample_title_query = "mountain sunset"

    queries = [
        ("color/clothing", "white dress"),
        ("json_title_name", sample_title_query),
        ("object", "car"),
        ("nonsense", "zxqvblargf98721"),
    ]

    print("\n=== Sample Searches ===")
    for label, q in queries:
        resp = run_search(db, embedder, cfg, q, limit=5, offset=0)
        print(f"\n[{label}] q={q!r} -> total={resp.total}")
        for r in resp.results:
            print(
                f"  score={r['score']:.4f} match={r['match']:<6} kind={r['kind']:<5} "
                f"file={r['file_name']} title={r['title']!r}"
            )

    db.close()
    return 0


def print_resolved_paths(cfg: AppConfig) -> None:
    print("[paths] Resolved configuration paths:")
    print(f"  base_dir:        {cfg.base_dir}")
    print(f"  media_folders:   {cfg.media_folders}")
    print(f"  models_dir:      {cfg.models_dir} (exists={cfg.models_dir.exists()})")
    print(f"  model_local_dir: {cfg.model_local_dir} (exists={cfg.model_local_dir.exists()})")
    print(f"  db_path:         {cfg.db_path} (exists={cfg.db_path.exists()})")
    print(f"  logs_dir:        {cfg.logs_dir} (exists={cfg.logs_dir.exists()})")


def check_and_open_db(cfg: AppConfig, run_integrity: bool = False) -> Database:
    """Open index.db, automatically restoring from the latest good backup if corrupted."""
    existed = cfg.db_path.exists()
    restore_note: str | None = None
    if not existed:
        msg = f"index.db is missing at {cfg.db_path} — a new empty index will be created."
        print(f"[db] WARNING: {msg}")
        logging.getLogger(__name__).warning(msg)
        db = Database(
            cfg.db_path,
            model_version=cfg.model_version,
            legacy_media_folders=cfg.legacy_media_folders,
            active_folders=cfg.media_folders,
        )
        db.health_warning = msg
        return db

    ok, detail = verify_sqlite_integrity(cfg.db_path)
    if not ok:
        err_msg = f"index.db appears corrupted ({detail}). Attempting restore from latest backup..."
        print(f"[db] ERROR: {err_msg}")
        logging.getLogger(__name__).error(err_msg)
        restored, restore_msg = restore_latest_good_backup(cfg.db_path)
        print(f"[db] {restore_msg}")
        if restored:
            restore_note = restore_msg
        else:
            restore_note = f"{err_msg} {restore_msg}"

    try:
        db = Database(
            cfg.db_path,
            model_version=cfg.model_version,
            legacy_media_folders=cfg.legacy_media_folders,
            active_folders=cfg.media_folders,
        )
    except Exception as exc:
        restored, restore_msg = restore_latest_good_backup(cfg.db_path)
        if restored:
            print(f"[db] {restore_msg}")
            db = Database(
                cfg.db_path,
                model_version=cfg.model_version,
                legacy_media_folders=cfg.legacy_media_folders,
                active_folders=cfg.media_folders,
            )
            restore_note = restore_msg
        else:
            raise RuntimeError(
                f"index.db at '{cfg.db_path}' appears damaged or unreadable: {exc}. "
                f"{restore_msg} Run 'python run.py --rebuild' if needed."
            ) from exc

    if restore_note:
        db.health_warning = restore_note

    if run_integrity:
        ok, detail = db.check_integrity()
        if not ok:
            msg = f"index.db integrity check failed ({detail}) at {cfg.db_path}."
            print(f"[db] ERROR: {msg}")
            logging.getLogger(__name__).error(msg)
            db.health_warning = msg
            return db

    count = db.count_indexed()
    if count == 0:
        msg = f"index.db at {cfg.db_path} is empty (0 indexed items)."
        print(f"[db] WARNING: {msg}")
        logging.getLogger(__name__).warning(msg)
        if not db.health_warning:
            db.health_warning = msg
    else:
        print(f"[db] OK: {count} active indexed items ({cfg.db_path})")
    return db


def run_server(cfg: AppConfig, auto_scan: bool = True, preloaded_db: Database | None = None, preloaded_embedder: ClipEmbedder | None = None) -> int:
    t0 = time.perf_counter()
    print_resolved_paths(cfg)
    db = preloaded_db if preloaded_db is not None else check_and_open_db(cfg, run_integrity=not auto_scan)
    app = create_app(cfg, db=db, embedder=preloaded_embedder, auto_scan=auto_scan)
    if os.environ.get("MOSAIC_TIMING") == "1":
        print(f"[helper-timing +{(time.perf_counter() - t0) * 1000:.0f}ms] starting uvicorn", flush=True)
    print(f"Starting Pinterest_Search server at http://{cfg.host}:{cfg.port}")
    # Single process, no reload: avoids double-loading the CLIP model.
    uvicorn.run(app, host=cfg.host, port=cfg.port, log_level="info")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Pinterest_Search offline hybrid media search")
    parser.add_argument("--test", type=int, metavar="N", help="Index N sample files into index_test.db and run sample searches")
    parser.add_argument("--fresh", action="store_true", help="Reset index_test.db before running --test")
    parser.add_argument("--index", action="store_true", help="Index everything first, then keep server running")
    parser.add_argument("--rebuild", action="store_true", help="Rebuild index.db from scratch (asks for confirmation)")
    args = parser.parse_args(argv)

    cfg = load_config()
    setup_logging(cfg.logs_dir)

    if args.test is not None:
        return run_test_mode(cfg, args.test, reset_db=args.fresh)

    if args.rebuild:
        answer = input(f"This will erase and rebuild '{cfg.db_path}'. Continue? [y/N]: ").strip().lower()
        if answer not in {"y", "yes"}:
            print("Cancelled.")
            return 1
        db = Database(cfg.db_path)
        db.reset()
        embedder = ClipEmbedder(cfg)
        indexer = Indexer(cfg, db, embedder)

        def _handle_sigint(_sig, _frame):
            print("\nStopping rebuild cleanly after current item...")
            indexer.stop()

        old_handler = signal.signal(signal.SIGINT, _handle_sigint)
        try:
            embedder.load()
            indexer.run_incremental_scan()
        finally:
            signal.signal(signal.SIGINT, old_handler)
            db.close()
        print("Rebuild complete. Run 'python run.py' to start the server.")
        return 0

    if args.index:
        db = Database(cfg.db_path)
        embedder = ClipEmbedder(cfg)
        indexer = Indexer(cfg, db, embedder)

        def _handle_sigint(_sig, _frame):
            print("\nStopping indexing cleanly after current batch...")
            indexer.stop()

        old_handler = signal.signal(signal.SIGINT, _handle_sigint)
        try:
            embedder.load()
            indexer.run_incremental_scan()
        finally:
            signal.signal(signal.SIGINT, old_handler)

        if indexer._stop_event.is_set():
            db.close()
            return 0
        return run_server(cfg, auto_scan=False, preloaded_db=db, preloaded_embedder=embedder)

    return run_server(cfg, auto_scan=True)


if __name__ == "__main__":
    raise SystemExit(main())
