"""SQLite (WAL + FTS5) persistence with content-addressed embedding cache and active-folder scoping."""

from __future__ import annotations

import hashlib
import logging
import math
import os
import sqlite3
import threading
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable

import numpy as np

from app.backup import create_sqlite_backup
from app.config import DEFAULT_MODEL_VERSION
from app.scanner import compute_file_sha256, normalize_abs_key, normalize_rel_path
from app.text_index import (
    extract_path_search_text,
    extract_related_tokens,
    extract_source_keys,
    normalize_text,
)

logger = logging.getLogger(__name__)

SCHEMA_VERSION = "2"

SCHEMA_V2_SQL = """
CREATE TABLE IF NOT EXISTS schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS embeddings (
    content_hash TEXT NOT NULL,
    model_version TEXT NOT NULL,
    kind TEXT NOT NULL,
    embedding BLOB NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (content_hash, model_version)
);

CREATE TABLE IF NOT EXISTS items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    abs_key TEXT UNIQUE NOT NULL,
    abs_path TEXT NOT NULL,
    folder_path TEXT NOT NULL,
    folder_key TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    kind TEXT NOT NULL,
    pin_id TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL,
    mtime REAL NOT NULL,
    json_mtime REAL,
    content_hash TEXT,
    model_version TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    title TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    alt_text TEXT NOT NULL DEFAULT '',
    board TEXT NOT NULL DEFAULT '',
    uploader TEXT NOT NULL DEFAULT '',
    pin_url TEXT NOT NULL DEFAULT '',
    search_text TEXT NOT NULL DEFAULT '',
    metadata_status TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    error_message TEXT NOT NULL DEFAULT '',
    indexed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_items_status ON items(status);
CREATE INDEX IF NOT EXISTS idx_items_pin_id ON items(pin_id);
CREATE INDEX IF NOT EXISTS idx_items_active ON items(active);
CREATE INDEX IF NOT EXISTS idx_items_folder_key ON items(folder_key);
CREATE INDEX IF NOT EXISTS idx_items_content_hash ON items(content_hash);

CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
    title,
    description,
    alt_text,
    board,
    search_text,
    content='items',
    content_rowid='id',
    tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS items_ai AFTER INSERT ON items BEGIN
    INSERT INTO items_fts(rowid, title, description, alt_text, board, search_text)
    VALUES (new.id, new.title, new.description, new.alt_text, new.board, new.search_text);
END;

CREATE TRIGGER IF NOT EXISTS items_ad AFTER DELETE ON items BEGIN
    INSERT INTO items_fts(items_fts, rowid, title, description, alt_text, board, search_text)
    VALUES ('delete', old.id, old.title, old.description, old.alt_text, old.board, old.search_text);
END;

CREATE TRIGGER IF NOT EXISTS items_au AFTER UPDATE OF title, description, alt_text, board, search_text ON items BEGIN
    INSERT INTO items_fts(items_fts, rowid, title, description, alt_text, board, search_text)
    VALUES ('delete', old.id, old.title, old.description, old.alt_text, old.board, old.search_text);
    INSERT INTO items_fts(rowid, title, description, alt_text, board, search_text)
    VALUES (new.id, new.title, new.description, new.alt_text, new.board, new.search_text);
END;

CREATE TABLE IF NOT EXISTS visual_term_hits (
    term TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS visual_term_hits_v2 (
    folder_sig TEXT NOT NULL,
    term TEXT NOT NULL,
    count INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (folder_sig, term)
);

CREATE TABLE IF NOT EXISTS item_path_text (
    item_id INTEGER PRIMARY KEY,
    path_text TEXT NOT NULL DEFAULT ''
);

CREATE VIRTUAL TABLE IF NOT EXISTS path_fts USING fts5(
    path_text,
    content='item_path_text',
    content_rowid='item_id',
    tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS item_path_text_ai AFTER INSERT ON item_path_text BEGIN
    INSERT INTO path_fts(rowid, path_text) VALUES (new.item_id, new.path_text);
END;

CREATE TRIGGER IF NOT EXISTS item_path_text_ad AFTER DELETE ON item_path_text BEGIN
    INSERT INTO path_fts(path_fts, rowid, path_text) VALUES ('delete', old.item_id, old.path_text);
END;

CREATE TRIGGER IF NOT EXISTS item_path_text_au AFTER UPDATE OF path_text ON item_path_text BEGIN
    INSERT INTO path_fts(path_fts, rowid, path_text) VALUES ('delete', old.item_id, old.path_text);
    INSERT INTO path_fts(rowid, path_text) VALUES (new.item_id, new.path_text);
END;

CREATE TABLE IF NOT EXISTS auto_tags (
    content_hash TEXT NOT NULL,
    model_version TEXT NOT NULL,
    tag TEXT NOT NULL,
    score REAL NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (content_hash, model_version, tag)
);

CREATE INDEX IF NOT EXISTS idx_auto_tags_tag ON auto_tags(tag);
CREATE INDEX IF NOT EXISTS idx_auto_tags_hash_model ON auto_tags(content_hash, model_version);

CREATE TABLE IF NOT EXISTS auto_tag_checked (
    content_hash TEXT NOT NULL,
    model_version TEXT NOT NULL,
    checked_at TEXT NOT NULL,
    PRIMARY KEY (content_hash, model_version)
);
"""


def build_folder_signature(media_folders: Iterable[str]) -> str:
    """Stable hash representing the current active folder list."""
    keys = sorted({normalize_abs_key(p) for p in media_folders if p and str(p).strip()})
    if not keys:
        return "empty"
    return hashlib.sha256("|".join(keys).encode("utf-8")).hexdigest()[:16]


@dataclass(frozen=True)
class ExistingRecord:
    id: int
    abs_key: str
    abs_path: str
    folder_path: str
    folder_key: str
    rel_path: str
    size: int
    mtime: float
    json_mtime: float | None
    content_hash: str | None
    model_version: str | None
    active: bool
    status: str
    has_embedding: bool


@dataclass(frozen=True)
class ItemMeta:
    id: int
    rel_path: str
    file_name: str
    kind: str
    pin_id: str
    title: str
    description: str
    alt_text: str
    board: str
    search_text: str
    folder_path: str = ""
    abs_path: str = ""
    folder_key: str = ""
    content_hash: str = ""
    path_text: str = ""


@dataclass(frozen=True)
class FtsHit:
    id: int
    bm25: float
    title: str
    description: str
    alt_text: str
    board: str
    search_text: str


@dataclass(frozen=True)
class RelatedIndex:
    row_by_id: dict[int, int] = field(default_factory=dict)
    all_meta_by_id: dict[int, ItemMeta] = field(default_factory=dict)
    all_meta_by_rel_path: dict[str, ItemMeta] = field(default_factory=dict)
    all_meta_by_folder_rel: dict[tuple[str, str], ItemMeta] = field(default_factory=dict)
    idf: dict[str, float] = field(default_factory=dict)
    tokens_by_id: dict[int, frozenset[str]] = field(default_factory=dict)
    token_idf_sum_by_id: dict[int, float] = field(default_factory=dict)
    postings: dict[str, tuple[int, ...]] = field(default_factory=dict)
    source_keys_by_id: dict[int, frozenset[str]] = field(default_factory=dict)
    source_postings: dict[str, tuple[int, ...]] = field(default_factory=dict)


@dataclass(frozen=True)
class VectorSnapshot:
    ids: np.ndarray
    matrix: np.ndarray
    meta_by_id: dict[int, ItemMeta]
    related: RelatedIndex = field(default_factory=RelatedIndex)


class Database:
    """Thread-safe SQLite WAL database wrapper with content-hash embedding cache."""

    def __init__(
        self,
        db_path: Path,
        model_version: str = DEFAULT_MODEL_VERSION,
        legacy_media_folders: list[str] | None = None,
        active_folders: list[str] | None = None,
    ) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.model_version = model_version or DEFAULT_MODEL_VERSION
        self._legacy_media_folders = list(legacy_media_folders or [])
        self._initial_active_folders = list(active_folders) if active_folders is not None else None
        self._write_lock = threading.RLock()
        self._vec_lock = threading.RLock()
        self._local = threading.local()
        self._snapshot = VectorSnapshot(
            ids=np.empty((0,), dtype=np.int64),
            matrix=np.empty((0, 0), dtype=np.float32),
            meta_by_id={},
        )
        self._sync_version = 0
        self.existed_on_open = self.db_path.exists()
        self.health_warning: str | None = None
        self._init_or_migrate_schema()
        self.refresh_vectors()

    @property
    def sync_version(self) -> int:
        with self._vec_lock:
            return self._sync_version

    def bump_sync_version(self) -> int:
        with self._vec_lock:
            self._sync_version += 1
            return self._sync_version

    def check_integrity(self) -> tuple[bool, str]:
        """Run PRAGMA integrity_check on the database."""
        try:
            conn = self._get_conn()
            rows = conn.execute("PRAGMA integrity_check;").fetchall()
            if rows and len(rows) == 1 and str(rows[0][0]).lower() == "ok":
                return True, "ok"
            details = "; ".join(str(r[0]) for r in rows[:5])
            return False, details or "unknown integrity error"
        except sqlite3.DatabaseError as exc:
            return False, str(exc)

    def _get_conn(self) -> sqlite3.Connection:
        conn: sqlite3.Connection | None = getattr(self._local, "conn", None)
        if conn is None:
            conn = sqlite3.connect(
                str(self.db_path),
                timeout=30.0,
                check_same_thread=False,
            )
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.execute("PRAGMA synchronous=NORMAL;")
            conn.execute("PRAGMA busy_timeout=5000;")
            self._local.conn = conn
        return conn

    def _table_exists(self, conn: sqlite3.Connection, name: str) -> bool:
        row = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
            (name,),
        ).fetchone()
        return row is not None

    def _get_items_columns(self, conn: sqlite3.Connection) -> set[str]:
        rows = conn.execute("PRAGMA table_info(items);").fetchall()
        return {str(r["name"]) for r in rows}

    def _resolve_legacy_path(self, old_rel_path: str) -> tuple[str, str, str]:
        """Map a v1 rel_path back to (folder_path, rel_path, abs_path)."""
        cleaned = normalize_rel_path(old_rel_path)
        roots = self._legacy_media_folders or []
        if not roots:
            return "", cleaned, cleaned
        if len(roots) > 1 and cleaned.startswith("root_"):
            slash = cleaned.find("/")
            if slash > 5:
                idx_str = cleaned[5:slash]
                if idx_str.isdigit():
                    idx = int(idx_str)
                    if 0 <= idx < len(roots):
                        folder = roots[idx]
                        sub_rel = cleaned[slash + 1 :]
                        return folder, sub_rel, str(Path(folder) / sub_rel)
        folder = roots[0]
        return folder, cleaned, str(Path(folder) / cleaned)

    def _migrate_v1_to_v2(self, conn: sqlite3.Connection) -> None:
        """Safely migrate v1 items (with inline embeddings) to v2 schema without losing embeddings."""
        logger.info("Migrating search index database to schema v%s...", SCHEMA_VERSION)
        backup_path = create_sqlite_backup(self.db_path, reason="pre_migration")
        if backup_path is None:
            logger.warning("Pre-migration backup could not be created; proceeding carefully.")

        active_folder_keys: set[str] | None = None
        if self._initial_active_folders is not None:
            active_folder_keys = {
                normalize_abs_key(p) for p in self._initial_active_folders if p and str(p).strip()
            }

        now_iso = datetime.now(timezone.utc).isoformat()
        old_rows = conn.execute(
            """
            SELECT id, rel_path, kind, pin_id, size, mtime, json_mtime,
                   title, description, alt_text, board, uploader, pin_url,
                   search_text, metadata_status, embedding, status, error_message, indexed_at
            FROM items
            ORDER BY id ASC
            """
        ).fetchall()

        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS schema_meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS embeddings (
                content_hash TEXT NOT NULL,
                model_version TEXT NOT NULL,
                kind TEXT NOT NULL,
                embedding BLOB NOT NULL,
                created_at TEXT NOT NULL,
                PRIMARY KEY (content_hash, model_version)
            )
            """
        )
        conn.execute("DROP TABLE IF EXISTS items_v2")
        conn.execute(
            """
            CREATE TABLE items_v2 (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                abs_key TEXT UNIQUE NOT NULL,
                abs_path TEXT NOT NULL,
                folder_path TEXT NOT NULL,
                folder_key TEXT NOT NULL,
                rel_path TEXT NOT NULL,
                kind TEXT NOT NULL,
                pin_id TEXT NOT NULL DEFAULT '',
                size INTEGER NOT NULL,
                mtime REAL NOT NULL,
                json_mtime REAL,
                content_hash TEXT,
                model_version TEXT,
                active INTEGER NOT NULL DEFAULT 1,
                title TEXT NOT NULL DEFAULT '',
                description TEXT NOT NULL DEFAULT '',
                alt_text TEXT NOT NULL DEFAULT '',
                board TEXT NOT NULL DEFAULT '',
                uploader TEXT NOT NULL DEFAULT '',
                pin_url TEXT NOT NULL DEFAULT '',
                search_text TEXT NOT NULL DEFAULT '',
                metadata_status TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL,
                error_message TEXT NOT NULL DEFAULT '',
                indexed_at TEXT NOT NULL
            )
            """
        )

        migrated_embeddings = 0
        hashed_files = 0
        legacy_embeddings = 0
        emb_batch: list[tuple[str, str, str, bytes, str]] = []
        item_batch: list[tuple] = []
        seen_abs_keys: set[str] = set()

        for r in old_rows:
            folder_path, rel_path, abs_path_str = self._resolve_legacy_path(str(r["rel_path"]))
            folder_key = normalize_abs_key(folder_path) if folder_path else ""
            abs_key = normalize_abs_key(abs_path_str)
            if abs_key in seen_abs_keys:
                continue
            seen_abs_keys.add(abs_key)

            blob: bytes | None = r["embedding"]
            size = int(r["size"])
            mtime = float(r["mtime"])
            kind = str(r["kind"])
            content_hash: str | None = None
            model_ver: str | None = None

            if blob is not None and len(blob) > 0:
                abs_p = Path(abs_path_str)
                try:
                    if abs_p.is_file() and abs_p.stat().st_size == size:
                        content_hash = compute_file_sha256(abs_p)
                        hashed_files += 1
                except OSError:
                    content_hash = None

                if content_hash is None:
                    # Keep embedding cached safely even if the original file is currently gone/moved
                    emb_digest = hashlib.sha256(blob).hexdigest()
                    content_hash = f"emb:{emb_digest}"
                    legacy_embeddings += 1

                model_ver = self.model_version
                emb_batch.append((content_hash, model_ver, kind, bytes(blob), now_iso))
                migrated_embeddings += 1

            is_active = 1
            if active_folder_keys is not None:
                is_active = 1 if (folder_key and folder_key in active_folder_keys) else 0

            item_batch.append(
                (
                    int(r["id"]),
                    abs_key,
                    abs_path_str,
                    folder_path,
                    folder_key,
                    rel_path,
                    kind,
                    str(r["pin_id"]),
                    size,
                    mtime,
                    (None if r["json_mtime"] is None else float(r["json_mtime"])),
                    content_hash,
                    model_ver,
                    is_active,
                    str(r["title"]),
                    str(r["description"]),
                    str(r["alt_text"]),
                    str(r["board"]),
                    str(r["uploader"]),
                    str(r["pin_url"]),
                    str(r["search_text"]),
                    str(r["metadata_status"]),
                    str(r["status"]),
                    str(r["error_message"]),
                    str(r["indexed_at"]),
                )
            )

        if emb_batch:
            conn.executemany(
                """
                INSERT OR IGNORE INTO embeddings (content_hash, model_version, kind, embedding, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                emb_batch,
            )

        if item_batch:
            conn.executemany(
                """
                INSERT INTO items_v2 (
                    id, abs_key, abs_path, folder_path, folder_key, rel_path,
                    kind, pin_id, size, mtime, json_mtime, content_hash, model_version, active,
                    title, description, alt_text, board, uploader, pin_url, search_text, metadata_status,
                    status, error_message, indexed_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                item_batch,
            )

        conn.execute("DROP TRIGGER IF EXISTS items_ai")
        conn.execute("DROP TRIGGER IF EXISTS items_ad")
        conn.execute("DROP TRIGGER IF EXISTS items_au")
        conn.execute("DROP TABLE IF EXISTS items_fts")
        conn.execute("DROP TABLE items")
        conn.execute("ALTER TABLE items_v2 RENAME TO items")

        conn.execute("CREATE INDEX IF NOT EXISTS idx_items_status ON items(status)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_items_pin_id ON items(pin_id)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_items_active ON items(active)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_items_folder_key ON items(folder_key)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_items_content_hash ON items(content_hash)")

        conn.execute(
            """
            CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
                title,
                description,
                alt_text,
                board,
                search_text,
                content='items',
                content_rowid='id',
                tokenize='unicode61 remove_diacritics 2'
            )
            """
        )
        conn.execute(
            """
            CREATE TRIGGER IF NOT EXISTS items_ai AFTER INSERT ON items BEGIN
                INSERT INTO items_fts(rowid, title, description, alt_text, board, search_text)
                VALUES (new.id, new.title, new.description, new.alt_text, new.board, new.search_text);
            END
            """
        )
        conn.execute(
            """
            CREATE TRIGGER IF NOT EXISTS items_ad AFTER DELETE ON items BEGIN
                INSERT INTO items_fts(items_fts, rowid, title, description, alt_text, board, search_text)
                VALUES ('delete', old.id, old.title, old.description, old.alt_text, old.board, old.search_text);
            END
            """
        )
        conn.execute(
            """
            CREATE TRIGGER IF NOT EXISTS items_au AFTER UPDATE OF title, description, alt_text, board, search_text ON items BEGIN
                INSERT INTO items_fts(items_fts, rowid, title, description, alt_text, board, search_text)
                VALUES ('delete', old.id, old.title, old.description, old.alt_text, old.board, old.search_text);
                INSERT INTO items_fts(rowid, title, description, alt_text, board, search_text)
                VALUES (new.id, new.title, new.description, new.alt_text, new.board, new.search_text);
            END
            """
        )
        conn.execute("INSERT INTO items_fts(items_fts) VALUES('rebuild')")
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS visual_term_hits (
                term TEXT PRIMARY KEY,
                count INTEGER NOT NULL,
                updated_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS visual_term_hits_v2 (
                folder_sig TEXT NOT NULL,
                term TEXT NOT NULL,
                count INTEGER NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (folder_sig, term)
            )
            """
        )
        conn.execute(
            "INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', ?)",
            (SCHEMA_VERSION,),
        )
        conn.commit()
        logger.info(
            "Schema migration complete: %d rows, %d embeddings cached (%d hashed from disk, %d preserved offline).",
            len(item_batch),
            migrated_embeddings,
            hashed_files,
            legacy_embeddings,
        )

    def _init_or_migrate_schema(self) -> None:
        with self._write_lock:
            conn = self._get_conn()
            if self._table_exists(conn, "items"):
                cols = self._get_items_columns(conn)
                if "abs_key" not in cols or "content_hash" not in cols or "active" not in cols:
                    self._migrate_v1_to_v2(conn)
            conn.executescript(SCHEMA_V2_SQL)
            conn.execute(
                "INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', ?)",
                (SCHEMA_VERSION,),
            )
            conn.commit()
            self._backfill_missing_path_text(conn)

    def _backfill_missing_path_text(self, conn: sqlite3.Connection) -> int:
        """Populate item_path_text additively for any existing item rows missing an entry."""
        rows = conn.execute(
            """
            SELECT i.id, i.folder_path, i.rel_path
            FROM items i
            LEFT JOIN item_path_text p ON p.item_id = i.id
            WHERE p.item_id IS NULL
            """
        ).fetchall()
        if not rows:
            return 0
        payload = [
            (int(r["id"]), extract_path_search_text(str(r["folder_path"]), str(r["rel_path"])))
            for r in rows
        ]
        conn.executemany(
            "INSERT OR REPLACE INTO item_path_text (item_id, path_text) VALUES (?, ?)",
            payload,
        )
        conn.commit()
        logger.info("Populated searchable filename/folder text for %d items.", len(payload))
        return len(payload)

    def close(self) -> None:
        conn: sqlite3.Connection | None = getattr(self._local, "conn", None)
        if conn is not None:
            conn.close()
            self._local.conn = None

    def reset(self) -> None:
        """Drop and recreate all tables (used by --rebuild)."""
        with self._write_lock:
            conn = self._get_conn()
            conn.executescript(
                """
                DROP TRIGGER IF EXISTS item_path_text_ai;
                DROP TRIGGER IF EXISTS item_path_text_ad;
                DROP TRIGGER IF EXISTS item_path_text_au;
                DROP TABLE IF EXISTS path_fts;
                DROP TABLE IF EXISTS item_path_text;
                DROP TABLE IF EXISTS auto_tags;
                DROP TABLE IF EXISTS auto_tag_checked;
                DROP TRIGGER IF EXISTS items_ai;
                DROP TRIGGER IF EXISTS items_ad;
                DROP TRIGGER IF EXISTS items_au;
                DROP TABLE IF EXISTS items_fts;
                DROP TABLE IF EXISTS items;
                DROP TABLE IF EXISTS embeddings;
                DROP TABLE IF EXISTS visual_term_hits_v2;
                """
            )
            conn.executescript(SCHEMA_V2_SQL)
            conn.execute(
                "INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', ?)",
                (SCHEMA_VERSION,),
            )
            conn.commit()
        self.refresh_vectors()
        self.bump_sync_version()

    def get_all_existing(self) -> dict[str, ExistingRecord]:
        conn = self._get_conn()
        rows = conn.execute(
            """
            SELECT i.id, i.abs_key, i.abs_path, i.folder_path, i.folder_key, i.rel_path,
                   i.size, i.mtime, i.json_mtime, i.content_hash, i.model_version, i.active, i.status,
                   CASE WHEN e.embedding IS NOT NULL THEN 1 ELSE 0 END AS has_emb
            FROM items i
            LEFT JOIN embeddings e
              ON e.content_hash = i.content_hash AND e.model_version = i.model_version
            """
        ).fetchall()
        return {
            str(r["abs_key"]): ExistingRecord(
                id=int(r["id"]),
                abs_key=str(r["abs_key"]),
                abs_path=str(r["abs_path"]),
                folder_path=str(r["folder_path"]),
                folder_key=str(r["folder_key"]),
                rel_path=str(r["rel_path"]),
                size=int(r["size"]),
                mtime=float(r["mtime"]),
                json_mtime=(None if r["json_mtime"] is None else float(r["json_mtime"])),
                content_hash=(None if r["content_hash"] is None else str(r["content_hash"])),
                model_version=(None if r["model_version"] is None else str(r["model_version"])),
                active=bool(r["active"]),
                status=str(r["status"]),
                has_embedding=bool(r["has_emb"]),
            )
            for r in rows
        }

    def get_cached_hashes(self, model_version: str | None = None) -> set[str]:
        """Return all content hashes cached in embeddings for the given model version."""
        mv = model_version or self.model_version
        conn = self._get_conn()
        rows = conn.execute(
            "SELECT content_hash FROM embeddings WHERE model_version = ?",
            (mv,),
        ).fetchall()
        return {str(r["content_hash"]) for r in rows}

    def has_embedding(self, content_hash: str, model_version: str | None = None) -> bool:
        if not content_hash:
            return False
        mv = model_version or self.model_version
        conn = self._get_conn()
        row = conn.execute(
            "SELECT 1 FROM embeddings WHERE content_hash = ? AND model_version = ? LIMIT 1",
            (content_hash, mv),
        ).fetchone()
        return row is not None

    def count_indexed(self) -> int:
        conn = self._get_conn()
        row = conn.execute(
            """
            SELECT COUNT(*) AS c
            FROM items i
            JOIN embeddings e
              ON e.content_hash = i.content_hash AND e.model_version = i.model_version
            WHERE i.status = 'indexed' AND i.active = 1 AND i.model_version = ?
            """,
            (self.model_version,),
        ).fetchone()
        return int(row["c"]) if row else 0

    def get_cache_stamp(self, folder_sig: str = "") -> tuple[str, int, float, float, int, int]:
        """Return folder/index/tag stamp for reliable cache invalidation."""
        conn = self._get_conn()
        row = conn.execute(
            """
            SELECT COUNT(*) AS c,
                   COALESCE(MAX(mtime), 0.0) AS max_m,
                   COALESCE(MAX(json_mtime), 0.0) AS max_jm,
                   COALESCE(MAX(id), 0) AS max_id
            FROM items
            WHERE status = 'indexed' AND active = 1
            """
        ).fetchone()
        tag_row = conn.execute(
            """
            SELECT COUNT(*) AS tc
            FROM auto_tags t
            JOIN items i
              ON i.content_hash = t.content_hash AND i.model_version = t.model_version
            WHERE i.status = 'indexed' AND i.active = 1 AND i.model_version = ?
            """,
            (self.model_version,),
        ).fetchone()
        tc = int(tag_row["tc"]) if tag_row else 0
        if not row:
            return (folder_sig, 0, 0.0, 0.0, 0, tc)
        return (folder_sig, int(row["c"]), float(row["max_m"]), float(row["max_jm"]), int(row["max_id"]), tc)

    def get_per_folder_db_counts(self) -> dict[str, dict[str, int]]:
        """Return {folder_key: {indexed, failed, total_db}} for active items."""
        conn = self._get_conn()
        rows = conn.execute(
            """
            SELECT i.folder_key,
                   COUNT(*) AS total_db,
                   SUM(CASE WHEN i.status = 'indexed' AND e.embedding IS NOT NULL AND i.model_version = ? THEN 1 ELSE 0 END) AS indexed_cnt,
                   SUM(CASE WHEN i.status = 'error' THEN 1 ELSE 0 END) AS failed_cnt
            FROM items i
            LEFT JOIN embeddings e
              ON e.content_hash = i.content_hash AND e.model_version = i.model_version
            WHERE i.active = 1
            GROUP BY i.folder_key
            """,
            (self.model_version,),
        ).fetchall()
        return {
            str(r["folder_key"]): {
                "total_db": int(r["total_db"] or 0),
                "indexed": int(r["indexed_cnt"] or 0),
                "failed": int(r["failed_cnt"] or 0),
            }
            for r in rows
        }

    def deactivate_by_abs_keys(self, abs_keys: Iterable[str]) -> int:
        """Mark removed/out-of-library items inactive without deleting cached embeddings."""
        keys = list(abs_keys)
        if not keys:
            return 0
        with self._write_lock:
            conn = self._get_conn()
            conn.executemany(
                "UPDATE items SET active = 0 WHERE abs_key = ? AND active != 0",
                [(k,) for k in keys],
            )
            conn.commit()
        return len(keys)

    def deactivate_outside_folders(self, active_folders: Iterable[str]) -> int:
        """Mark any item outside `active_folders` inactive without deleting cached embeddings."""
        allowed = {normalize_abs_key(p) for p in active_folders if p and str(p).strip()}
        with self._write_lock:
            conn = self._get_conn()
            if not allowed:
                cur = conn.execute("UPDATE items SET active = 0 WHERE active != 0")
                changed = cur.rowcount if cur.rowcount and cur.rowcount > 0 else 0
                conn.commit()
                return changed
            placeholders = ",".join("?" for _ in allowed)
            cur = conn.execute(
                f"UPDATE items SET active = 0 WHERE active != 0 AND folder_key NOT IN ({placeholders})",
                tuple(allowed),
            )
            changed = cur.rowcount if cur.rowcount and cur.rowcount > 0 else 0
            conn.commit()
            return changed

    def activate_by_abs_keys(self, abs_keys: Iterable[str]) -> int:
        keys = list(abs_keys)
        if not keys:
            return 0
        with self._write_lock:
            conn = self._get_conn()
            conn.executemany(
                "UPDATE items SET active = 1 WHERE abs_key = ? AND active != 1",
                [(k,) for k in keys],
            )
            conn.commit()
        return len(keys)

    def upsert_embeddings_batch(self, entries: Iterable[tuple[str, str, str, np.ndarray]]) -> None:
        """Insert embeddings keyed by (content_hash, model_version)."""
        now_iso = datetime.now(timezone.utc).isoformat()
        payload = [
            (str(content_hash), str(model_ver), str(kind), emb.astype(np.float32).tobytes(), now_iso)
            for content_hash, model_ver, kind, emb in entries
            if content_hash and emb is not None
        ]
        if not payload:
            return
        with self._write_lock:
            conn = self._get_conn()
            conn.executemany(
                """
                INSERT OR REPLACE INTO embeddings (content_hash, model_version, kind, embedding, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                payload,
            )
            conn.commit()

    def upsert_items_batch(self, rows: Iterable[dict]) -> None:
        """Insert or update a batch of item rows (and any newly computed embeddings) in one transaction."""
        now_iso = datetime.now(timezone.utc).isoformat()
        emb_payload = []
        item_payload = []
        for r in rows:
            emb: np.ndarray | None = r.get("embedding")
            content_hash: str | None = r.get("content_hash")
            model_ver: str | None = r.get("model_version") or (self.model_version if content_hash else None)
            if emb is not None and content_hash and model_ver:
                emb_payload.append(
                    (content_hash, model_ver, r["kind"], emb.astype(np.float32).tobytes(), now_iso)
                )

            abs_path = str(r["abs_path"])
            abs_key = str(r.get("abs_key") or normalize_abs_key(abs_path))
            folder_path = str(r.get("folder_path", ""))
            folder_key = str(r.get("folder_key") or (normalize_abs_key(folder_path) if folder_path else ""))
            item_payload.append(
                (
                    abs_key,
                    abs_path,
                    folder_path,
                    folder_key,
                    normalize_rel_path(str(r["rel_path"])),
                    r["kind"],
                    r.get("pin_id", ""),
                    int(r["size"]),
                    float(r["mtime"]),
                    r.get("json_mtime"),
                    content_hash,
                    model_ver,
                    1 if r.get("active", True) else 0,
                    normalize_text(r.get("title", "")),
                    normalize_text(r.get("description", "")),
                    normalize_text(r.get("alt_text", "")),
                    normalize_text(r.get("board", "")),
                    normalize_text(r.get("uploader", "")),
                    r.get("pin_url", "") or "",
                    normalize_text(r.get("search_text", "")),
                    r.get("metadata_status", "") or "",
                    r["status"],
                    r.get("error_message", "") or "",
                    now_iso,
                )
            )
        if not item_payload:
            return

        sql = """
        INSERT INTO items (
            abs_key, abs_path, folder_path, folder_key, rel_path,
            kind, pin_id, size, mtime, json_mtime, content_hash, model_version, active,
            title, description, alt_text, board, uploader, pin_url, search_text, metadata_status,
            status, error_message, indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(abs_key) DO UPDATE SET
            abs_path = excluded.abs_path,
            folder_path = excluded.folder_path,
            folder_key = excluded.folder_key,
            rel_path = excluded.rel_path,
            kind = excluded.kind,
            pin_id = excluded.pin_id,
            size = excluded.size,
            mtime = excluded.mtime,
            json_mtime = excluded.json_mtime,
            content_hash = excluded.content_hash,
            model_version = excluded.model_version,
            active = excluded.active,
            title = excluded.title,
            description = excluded.description,
            alt_text = excluded.alt_text,
            board = excluded.board,
            uploader = excluded.uploader,
            pin_url = excluded.pin_url,
            search_text = excluded.search_text,
            metadata_status = excluded.metadata_status,
            status = excluded.status,
            error_message = excluded.error_message,
            indexed_at = excluded.indexed_at
        """
        with self._write_lock:
            conn = self._get_conn()
            if emb_payload:
                conn.executemany(
                    """
                    INSERT OR REPLACE INTO embeddings (content_hash, model_version, kind, embedding, created_at)
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    emb_payload,
                )
            conn.executemany(sql, item_payload)
            # Keep item_path_text / path_fts in sync for every upserted item
            abs_keys = [row[0] for row in item_payload]
            path_rows: list[tuple[int, str]] = []
            for start in range(0, len(abs_keys), 200):
                chunk_keys = abs_keys[start : start + 200]
                placeholders = ",".join("?" for _ in chunk_keys)
                fetched = conn.execute(
                    f"SELECT id, folder_path, rel_path FROM items WHERE abs_key IN ({placeholders})",
                    tuple(chunk_keys),
                ).fetchall()
                for fr in fetched:
                    path_rows.append(
                        (
                            int(fr["id"]),
                            extract_path_search_text(str(fr["folder_path"]), str(fr["rel_path"])),
                        )
                    )
            if path_rows:
                conn.executemany(
                    """
                    INSERT INTO item_path_text (item_id, path_text)
                    VALUES (?, ?)
                    ON CONFLICT(item_id) DO UPDATE SET path_text = excluded.path_text
                    """,
                    path_rows,
                )
            conn.commit()

    def update_text_batch(self, rows: Iterable[dict]) -> None:
        """Update only JSON/text fields and json_mtime without touching embeddings."""
        payload = [
            (
                r.get("pin_id", ""),
                r.get("json_mtime"),
                normalize_text(r.get("title", "")),
                normalize_text(r.get("description", "")),
                normalize_text(r.get("alt_text", "")),
                normalize_text(r.get("board", "")),
                normalize_text(r.get("uploader", "")),
                r.get("pin_url", "") or "",
                normalize_text(r.get("search_text", "")),
                r.get("metadata_status", "") or "",
                1 if r.get("active", True) else 0,
                str(r["abs_key"]),
            )
            for r in rows
        ]
        if not payload:
            return

        sql = """
        UPDATE items SET
            pin_id = ?,
            json_mtime = ?,
            title = ?,
            description = ?,
            alt_text = ?,
            board = ?,
            uploader = ?,
            pin_url = ?,
            search_text = ?,
            metadata_status = ?,
            active = ?
        WHERE abs_key = ?
        """
        with self._write_lock:
            conn = self._get_conn()
            conn.executemany(sql, payload)
            conn.commit()

    def _build_related_index(
        self,
        ids_list: list[int],
        all_rows: list[sqlite3.Row],
    ) -> RelatedIndex:
        """Build lightweight IDF & inverted posting index for instant /related queries."""
        row_by_id = {item_id: idx for idx, item_id in enumerate(ids_list)}
        all_meta_by_id: dict[int, ItemMeta] = {}
        all_meta_by_rel_path: dict[str, ItemMeta] = {}
        all_meta_by_folder_rel: dict[tuple[str, str], ItemMeta] = {}
        tokens_by_id: dict[int, frozenset[str]] = {}
        raw_sources_by_id: dict[int, frozenset[str]] = {}
        df: dict[str, int] = defaultdict(int)
        source_df: dict[str, int] = defaultdict(int)
        postings_mut: dict[str, list[int]] = defaultdict(list)

        for r in all_rows:
            item_id = int(r["id"])
            rel_path = str(r["rel_path"])
            folder_path = str(r["folder_path"])
            folder_key = str(r["folder_key"])
            abs_path = str(r["abs_path"])
            meta = ItemMeta(
                id=item_id,
                rel_path=rel_path,
                file_name=os.path.basename(rel_path),
                kind=str(r["kind"]),
                pin_id=str(r["pin_id"]),
                title=str(r["title"]),
                description=str(r["description"]),
                alt_text=str(r["alt_text"]),
                board=str(r["board"]),
                search_text=str(r["search_text"]),
                folder_path=folder_path,
                abs_path=abs_path,
                folder_key=folder_key,
                content_hash=str(r["content_hash"] or ""),
                path_text=str(r["path_text"] or ""),
            )
            all_meta_by_id[item_id] = meta
            all_meta_by_rel_path.setdefault(rel_path, meta)
            all_meta_by_folder_rel[(folder_key, rel_path.lower())] = meta

            tokens = extract_related_tokens(
                meta.title, meta.description, meta.alt_text, meta.board, meta.search_text
            )
            if tokens:
                tokens_by_id[item_id] = tokens
                for tok in tokens:
                    df[tok] += 1
                    postings_mut[tok].append(item_id)

            src_keys = extract_source_keys(meta.search_text, meta.board)
            if src_keys:
                raw_sources_by_id[item_id] = src_keys
                for key in src_keys:
                    source_df[key] += 1

        total_docs = max(1, len(all_rows))
        max_token_df = max(2, int(total_docs * 0.5))
        idf: dict[str, float] = {}
        for tok, freq in df.items():
            if freq > max_token_df:
                continue
            idf[tok] = max(0.0, math.log((total_docs + 1.0) / (freq + 1.0)))

        token_idf_sum_by_id: dict[int, float] = {}
        kept_tokens_by_id: dict[int, frozenset[str]] = {}
        for item_id, tokens in tokens_by_id.items():
            kept = frozenset(t for t in tokens if t in idf and idf[t] > 0.0)
            if kept:
                kept_tokens_by_id[item_id] = kept
                token_idf_sum_by_id[item_id] = sum(idf[t] for t in kept)

        max_source_df = max(2, int(total_docs * 0.15))
        source_keys_by_id: dict[int, frozenset[str]] = {}
        source_postings_mut: dict[str, list[int]] = defaultdict(list)
        for item_id, keys in raw_sources_by_id.items():
            kept = frozenset(k for k in keys if source_df.get(k, 0) <= max_source_df)
            if kept:
                source_keys_by_id[item_id] = kept
                for k in kept:
                    source_postings_mut[k].append(item_id)

        return RelatedIndex(
            row_by_id=row_by_id,
            all_meta_by_id=all_meta_by_id,
            all_meta_by_rel_path=all_meta_by_rel_path,
            all_meta_by_folder_rel=all_meta_by_folder_rel,
            idf=idf,
            tokens_by_id=kept_tokens_by_id,
            token_idf_sum_by_id=token_idf_sum_by_id,
            postings={k: tuple(v) for k, v in postings_mut.items() if k in idf},
            source_keys_by_id=source_keys_by_id,
            source_postings={k: tuple(v) for k, v in source_postings_mut.items()},
        )

    def refresh_vectors(self) -> None:
        """Reload ONLY active indexed embeddings and metadata into the in-memory numpy matrix."""
        conn = self._get_conn()
        all_rows = conn.execute(
            """
            SELECT i.id, i.abs_path, i.folder_path, i.folder_key, i.rel_path,
                   i.kind, i.pin_id, i.title, i.description, i.alt_text, i.board, i.search_text,
                   i.content_hash, i.status, e.embedding, COALESCE(p.path_text, '') AS path_text
            FROM items i
            LEFT JOIN embeddings e
              ON e.content_hash = i.content_hash AND e.model_version = i.model_version
             AND i.model_version = ?
            LEFT JOIN item_path_text p ON p.item_id = i.id
            WHERE i.active = 1
            ORDER BY i.id ASC
            """,
            (self.model_version,),
        ).fetchall()

        ids_list: list[int] = []
        blobs: list[bytes] = []
        expected_blob_len: int | None = None
        uniform_blobs = True
        meta_by_id: dict[int, ItemMeta] = {}

        for r in all_rows:
            if str(r["status"]) != "indexed" or r["embedding"] is None:
                continue
            blob = r["embedding"]
            blen = len(blob)
            if blen == 0 or (blen % 4) != 0:
                continue
            if expected_blob_len is None:
                expected_blob_len = blen
            elif blen != expected_blob_len:
                uniform_blobs = False
            item_id = int(r["id"])
            rel_path = str(r["rel_path"])
            ids_list.append(item_id)
            blobs.append(blob)
            meta_by_id[item_id] = ItemMeta(
                id=item_id,
                rel_path=rel_path,
                file_name=os.path.basename(rel_path),
                kind=str(r["kind"]),
                pin_id=str(r["pin_id"]),
                title=str(r["title"]),
                description=str(r["description"]),
                alt_text=str(r["alt_text"]),
                board=str(r["board"]),
                search_text=str(r["search_text"]),
                folder_path=str(r["folder_path"]),
                abs_path=str(r["abs_path"]),
                folder_key=str(r["folder_key"]),
                content_hash=str(r["content_hash"] or ""),
                path_text=str(r["path_text"] or ""),
            )

        related_index = self._build_related_index(ids_list, all_rows)

        if not blobs:
            snap = VectorSnapshot(
                ids=np.empty((0,), dtype=np.int64),
                matrix=np.empty((0, 0), dtype=np.float32),
                meta_by_id={},
                related=related_index,
            )
        else:
            if uniform_blobs and expected_blob_len is not None:
                dim = expected_blob_len // 4
                raw_buf = b"".join(blobs)
                matrix = np.frombuffer(raw_buf, dtype=np.float32).reshape(len(blobs), dim)
                if not matrix.flags.c_contiguous:
                    matrix = np.ascontiguousarray(matrix)
            else:
                vecs = [np.frombuffer(b, dtype=np.float32) for b in blobs]
                matrix = np.ascontiguousarray(np.vstack(vecs).astype(np.float32, copy=False))
            snap = VectorSnapshot(
                ids=np.asarray(ids_list, dtype=np.int64),
                matrix=matrix,
                meta_by_id=meta_by_id,
                related=related_index,
            )

        with self._vec_lock:
            self._snapshot = snap

    def get_vector_snapshot(self) -> VectorSnapshot:
        with self._vec_lock:
            return self._snapshot

    def search_fts(self, fts_query: str) -> list[FtsHit]:
        """Run FTS5 search over ACTIVE indexed items and return BM25 scores."""
        if not fts_query:
            return []
        conn = self._get_conn()
        rows = conn.execute(
            """
            SELECT i.id,
                   bm25(items_fts, 4.0, 2.0, 2.0, 1.5, 1.0) AS score,
                   i.title,
                   i.description,
                   i.alt_text,
                   i.board,
                   i.search_text
            FROM items_fts
            JOIN items i ON i.id = items_fts.rowid
            WHERE items_fts MATCH ? AND i.status = 'indexed' AND i.active = 1
            """,
            (fts_query,),
        ).fetchall()
        return [
            FtsHit(
                id=int(r["id"]),
                bm25=float(r["score"]),
                title=str(r["title"]),
                description=str(r["description"]),
                alt_text=str(r["alt_text"]),
                board=str(r["board"]),
                search_text=str(r["search_text"]),
            )
            for r in rows
        ]

    def search_path_fts(self, fts_query: str) -> list[tuple[int, float, str]]:
        """Run FTS5 search over ACTIVE indexed filename/folder-name text."""
        if not fts_query:
            return []
        conn = self._get_conn()
        rows = conn.execute(
            """
            SELECT i.id,
                   bm25(path_fts) AS score,
                   p.path_text
            FROM path_fts
            JOIN item_path_text p ON p.item_id = path_fts.rowid
            JOIN items i ON i.id = p.item_id
            WHERE path_fts MATCH ? AND i.status = 'indexed' AND i.active = 1
            """,
            (fts_query,),
        ).fetchall()
        return [(int(r["id"]), float(r["score"]), str(r["path_text"] or "")) for r in rows]

    def get_untagged_embeddings(self, model_version: str | None = None) -> list[tuple[str, bytes]]:
        """Return (content_hash, embedding_blob) for cached embeddings not yet checked for auto-tags."""
        mv = model_version or self.model_version
        conn = self._get_conn()
        rows = conn.execute(
            """
            SELECT e.content_hash, e.embedding
            FROM embeddings e
            LEFT JOIN auto_tag_checked c
              ON c.content_hash = e.content_hash AND c.model_version = e.model_version
            WHERE e.model_version = ? AND c.content_hash IS NULL
            """,
            (mv,),
        ).fetchall()
        return [(str(r["content_hash"]), bytes(r["embedding"])) for r in rows if r["embedding"] is not None]

    def upsert_auto_tags_batch(
        self,
        entries: Iterable[tuple[str, str, str, float]],
        mark_checked: Iterable[tuple[str, str]] = (),
    ) -> None:
        """Persist auto-tag rows and mark checked content hashes in one transaction."""
        now_iso = datetime.now(timezone.utc).isoformat()
        tag_payload = [
            (str(ch), str(mv), str(tag), float(score), now_iso)
            for ch, mv, tag, score in entries
            if ch and mv and tag
        ]
        chk_payload = [
            (str(ch), str(mv), now_iso)
            for ch, mv in mark_checked
            if ch and mv
        ]
        if not tag_payload and not chk_payload:
            return
        with self._write_lock:
            conn = self._get_conn()
            if tag_payload:
                conn.executemany(
                    """
                    INSERT INTO auto_tags (content_hash, model_version, tag, score, created_at)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(content_hash, model_version, tag) DO UPDATE SET
                        score = excluded.score,
                        created_at = excluded.created_at
                    """,
                    tag_payload,
                )
            if chk_payload:
                conn.executemany(
                    """
                    INSERT OR IGNORE INTO auto_tag_checked (content_hash, model_version, checked_at)
                    VALUES (?, ?, ?)
                    """,
                    chk_payload,
                )
            conn.commit()

    def search_auto_tags(self, tokens: tuple[str, ...], phrase: str = "") -> dict[int, float]:
        """Search auto_tags for ACTIVE indexed items matching query tokens/phrase.

        Returns {item_id: best_normalized_score in (0, 1]}.
        """
        clean_tokens = [t.strip().lower() for t in tokens if t and len(t.strip()) >= 2]
        clean_phrase = " ".join(phrase.strip().lower().split()) if phrase else ""
        if not clean_tokens and not clean_phrase:
            return {}

        conn = self._get_conn()
        # Fetch active items' matching tags using indexed LIKE/exact predicates
        clauses: list[str] = []
        params: list[object] = [self.model_version]
        if clean_phrase:
            clauses.append("t.tag = ?")
            params.append(clean_phrase)
            clauses.append("t.tag LIKE ?")
            params.append(f"%{clean_phrase}%")
        for tok in clean_tokens[:6]:
            clauses.append("t.tag = ?")
            params.append(tok)
            clauses.append("t.tag LIKE ?")
            params.append(f"{tok}%")
            clauses.append("t.tag LIKE ?")
            params.append(f"% {tok}%")
        if not clauses:
            return {}

        sql = f"""
            SELECT i.id, t.tag, t.score
            FROM auto_tags t
            JOIN items i
              ON i.content_hash = t.content_hash AND i.model_version = t.model_version
            WHERE i.status = 'indexed' AND i.active = 1 AND i.model_version = ?
              AND ({' OR '.join(clauses)})
        """
        rows = conn.execute(sql, tuple(params)).fetchall()
        if not rows:
            return {}

        token_set = set(clean_tokens)
        best_by_id: dict[int, float] = {}
        matched_tokens_by_id: dict[int, set[str]] = defaultdict(set)
        exact_hit_by_id: set[int] = set()
        raw_max_by_id: dict[int, float] = {}

        for r in rows:
            item_id = int(r["id"])
            tag = str(r["tag"]).lower()
            raw_s = float(r["score"])
            if raw_s > raw_max_by_id.get(item_id, 0.0):
                raw_max_by_id[item_id] = raw_s
            if clean_phrase and tag == clean_phrase:
                exact_hit_by_id.add(item_id)
            tag_words = tag.split()
            for tok in token_set:
                if tok == tag or any(w == tok or w.startswith(tok) for w in tag_words):
                    matched_tokens_by_id[item_id].add(tok)

        total_toks = max(1, len(token_set))
        for item_id, matched in matched_tokens_by_id.items():
            # Require ALL meaningful tokens of a multi-word query to be covered by the item's tags
            # so "black hoodie" doesn't match a tag that only says "black saree".
            if total_toks > 1 and len(matched) < total_toks and item_id not in exact_hit_by_id:
                continue
            coverage = len(matched) / total_toks
            raw_s = raw_max_by_id.get(item_id, 0.27)
            conf_norm = max(0.0, min(1.0, (raw_s - 0.24) / 0.10))
            exact_bonus = 0.20 if item_id in exact_hit_by_id else 0.0
            score = min(1.0, 0.45 * coverage + 0.35 * conf_norm + exact_bonus)
            if score > best_by_id.get(item_id, 0.0):
                best_by_id[item_id] = score
        return best_by_id

    def get_active_auto_tag_counts(self) -> dict[str, int]:
        """Return {tag: active_item_count} scoped strictly to ACTIVE indexed items."""
        conn = self._get_conn()
        rows = conn.execute(
            """
            SELECT t.tag, COUNT(DISTINCT i.id) AS c
            FROM auto_tags t
            JOIN items i
              ON i.content_hash = t.content_hash AND i.model_version = t.model_version
            WHERE i.status = 'indexed' AND i.active = 1 AND i.model_version = ?
            GROUP BY t.tag
            """,
            (self.model_version,),
        ).fetchall()
        return {str(r["tag"]): int(r["c"]) for r in rows}

    def get_all_text_rows(self) -> list[tuple[str, str, str, str, str]]:
        """Return raw text metadata columns for all ACTIVE indexed items (no embeddings)."""
        conn = self._get_conn()
        rows = conn.execute(
            """
            SELECT title, description, alt_text, board, search_text
            FROM items
            WHERE status = 'indexed' AND active = 1
            """
        ).fetchall()
        return [
            (
                str(r["title"]),
                str(r["description"]),
                str(r["alt_text"]),
                str(r["board"]),
                str(r["search_text"]),
            )
            for r in rows
        ]

    def get_visual_term_hits(self, folder_sig: str) -> dict[str, int]:
        """Return stored hit counts for curated visual terms for the given folder signature."""
        conn = self._get_conn()
        rows = conn.execute(
            "SELECT term, count FROM visual_term_hits_v2 WHERE folder_sig = ?",
            (folder_sig,),
        ).fetchall()
        return {str(r["term"]): int(r["count"]) for r in rows}

    def upsert_visual_term_hits(self, folder_sig: str, entries: Iterable[tuple[str, int]]) -> None:
        """Store hit counts for visual terms scoped to the active folder signature."""
        now_iso = datetime.now(timezone.utc).isoformat()
        payload = [(str(folder_sig), str(term), int(count), now_iso) for term, count in entries]
        if not payload:
            return
        with self._write_lock:
            conn = self._get_conn()
            conn.executemany(
                """
                INSERT INTO visual_term_hits_v2 (folder_sig, term, count, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(folder_sig, term) DO UPDATE SET
                    count = excluded.count,
                    updated_at = excluded.updated_at
                """,
                payload,
            )
            conn.commit()
