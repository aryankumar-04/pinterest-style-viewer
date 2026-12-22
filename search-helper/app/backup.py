"""Safe SQLite backup, retention, daily throttling, and corruption recovery."""

from __future__ import annotations

import logging
import shutil
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

logger = logging.getLogger(__name__)

BACKUP_PREFIX = "index_"
BACKUP_SUFFIX = ".db"
MAX_AUTO_BACKUPS = 5
DAILY_BACKUP_SECONDS = 24 * 60 * 60


def get_backup_dir(db_path: Path) -> Path:
    return db_path.parent / "backup"


def list_auto_backups(backup_dir: Path) -> list[Path]:
    """Return automated backups sorted newest-first by mtime then name."""
    if not backup_dir.exists():
        return []
    candidates = [
        p
        for p in backup_dir.iterdir()
        if p.is_file() and p.name.startswith(BACKUP_PREFIX) and p.name.endswith(BACKUP_SUFFIX)
    ]
    candidates.sort(key=lambda p: (p.stat().st_mtime, p.name), reverse=True)
    return candidates


def verify_sqlite_integrity(db_path: Path) -> tuple[bool, str]:
    """Open a SQLite file read-only and run PRAGMA integrity_check."""
    if not db_path.exists() or db_path.stat().st_size == 0:
        return False, "missing or empty file"
    conn: sqlite3.Connection | None = None
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=10.0)
        rows = conn.execute("PRAGMA integrity_check;").fetchall()
        if rows and len(rows) == 1 and str(rows[0][0]).lower() == "ok":
            return True, "ok"
        details = "; ".join(str(r[0]) for r in rows[:5])
        return False, details or "unknown integrity error"
    except sqlite3.DatabaseError as exc:
        return False, str(exc)
    except OSError as exc:
        return False, str(exc)
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def prune_old_backups(backup_dir: Path, keep: int = MAX_AUTO_BACKUPS) -> int:
    """Keep only the newest `keep` automated backups (never touches manual .bak files)."""
    removed = 0
    backups = list_auto_backups(backup_dir)
    for old_path in backups[max(0, keep) :]:
        try:
            old_path.unlink()
            removed += 1
        except OSError as exc:
            logger.warning("Could not prune old backup %s: %s", old_path.name, exc)
    return removed


def create_sqlite_backup(
    db_path: Path,
    reason: str = "sync",
    keep: int = MAX_AUTO_BACKUPS,
    backup_dir: Path | None = None,
) -> Path | None:
    """Create a consistent SQLite backup using Connection.backup() and keep last `keep`."""
    if not db_path.exists() or db_path.stat().st_size == 0:
        return None
    target_dir = backup_dir or get_backup_dir(db_path)
    target_dir.mkdir(parents=True, exist_ok=True)

    stamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    safe_reason = "".join(ch if (ch.isalnum() or ch in "-_") else "_" for ch in reason)[:24] or "sync"
    dest_path = target_dir / f"{BACKUP_PREFIX}{stamp}_{safe_reason}{BACKUP_SUFFIX}"
    tmp_path = target_dir / f".{dest_path.name}.tmp"

    src_conn: sqlite3.Connection | None = None
    dst_conn: sqlite3.Connection | None = None
    try:
        if tmp_path.exists():
            tmp_path.unlink()
        src_conn = sqlite3.connect(str(db_path), timeout=30.0)
        dst_conn = sqlite3.connect(str(tmp_path), timeout=30.0)
        src_conn.backup(dst_conn, pages=256, sleep=0.05)
        dst_conn.commit()
        dst_conn.close()
        dst_conn = None
        src_conn.close()
        src_conn = None

        ok, detail = verify_sqlite_integrity(tmp_path)
        if not ok:
            logger.error("Backup verification failed (%s); discarding %s", detail, tmp_path.name)
            try:
                tmp_path.unlink()
            except OSError:
                pass
            return None

        tmp_path.replace(dest_path)
        prune_old_backups(target_dir, keep=keep)
        logger.info("Created SQLite backup: %s", dest_path.name)
        return dest_path
    except Exception as exc:
        logger.warning("Failed to create SQLite backup: %s", exc)
        for conn in (dst_conn, src_conn):
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        return None


def maybe_create_daily_backup(
    db_path: Path,
    keep: int = MAX_AUTO_BACKUPS,
    backup_dir: Path | None = None,
) -> Path | None:
    """Create a backup if no automated daily backup exists within the last 24 hours."""
    target_dir = backup_dir or get_backup_dir(db_path)
    backups = list_auto_backups(target_dir)
    if backups:
        try:
            age_seconds = datetime.now(timezone.utc).timestamp() - backups[0].stat().st_mtime
            if age_seconds < DAILY_BACKUP_SECONDS:
                return None
        except OSError:
            pass
    return create_sqlite_backup(db_path, reason="daily", keep=keep, backup_dir=target_dir)


def _find_restore_candidates(backup_dir: Path) -> list[Path]:
    """Newest automated backups first, then any existing manual .bak files as fallback."""
    candidates = list_auto_backups(backup_dir)
    if backup_dir.exists():
        manual = [
            p
            for p in backup_dir.iterdir()
            if p.is_file() and p not in candidates and (p.name.endswith(".db.bak") or p.name.endswith(".bak"))
        ]
        manual.sort(key=lambda p: (p.stat().st_mtime, p.name), reverse=True)
        candidates.extend(manual)
    return candidates


def restore_latest_good_backup(db_path: Path, backup_dir: Path | None = None) -> tuple[bool, str]:
    """Restore the newest integrity-checked backup over a corrupt database file.

    Returns (restored, message). Moves the corrupt DB aside rather than deleting it.
    """
    target_dir = backup_dir or get_backup_dir(db_path)
    candidates = _find_restore_candidates(target_dir)
    if not candidates:
        return False, "No backup files found to restore."

    for candidate in candidates:
        ok, detail = verify_sqlite_integrity(candidate)
        if not ok:
            logger.warning("Skipping corrupt backup %s (%s)", candidate.name, detail)
            continue

        # Move corrupt DB files aside safely (never silently destroy them)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
        for suffix in ("", "-wal", "-shm"):
            p = Path(f"{db_path}{suffix}")
            if p.exists():
                corrupt_dest = target_dir / f"corrupt_{stamp}_{p.name}"
                try:
                    target_dir.mkdir(parents=True, exist_ok=True)
                    p.replace(corrupt_dest)
                except OSError:
                    try:
                        p.unlink()
                    except OSError:
                        pass

        tmp_restore = db_path.parent / f".{db_path.name}.restore.tmp"
        try:
            shutil.copy2(candidate, tmp_restore)
            tmp_restore.replace(db_path)
            msg = f"Restored index.db from backup '{candidate.name}'."
            logger.warning(msg)
            return True, msg
        except OSError as exc:
            logger.error("Failed restoring backup %s: %s", candidate.name, exc)
            if tmp_restore.exists():
                try:
                    tmp_restore.unlink()
                except OSError:
                    pass

    return False, "All available backups failed integrity verification."
