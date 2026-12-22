"""Offline automatic visual tagging using already-stored CLIP embeddings.

Reuses the existing CLIP ViT-B/32 model and curated visual_terms.json vocabulary
(plus essential common terms) with zero network access and zero image re-embedding.
"""

from __future__ import annotations

import hashlib
import json
import logging
import threading
from pathlib import Path
from typing import TYPE_CHECKING, Iterable

import numpy as np

from app.config import AppConfig
from app.embedder import EmbedderProtocol, l2_normalize
from app.text_index import canonicalize_synonyms, fold_for_match

if TYPE_CHECKING:
    from app.db import Database

logger = logging.getLogger(__name__)

# Guaranteed common visual concepts included alongside visual_terms.json
CORE_AUTO_TAG_TERMS: tuple[str, ...] = (
    "boy",
    "man",
    "girl",
    "woman",
    "young man",
    "young woman",
    "t-shirt",
    "tshirt",
    "hoodie",
    "black hoodie",
    "white hoodie",
    "grey hoodie",
    "saree",
    "car",
)


def load_auto_tag_vocab(visual_terms_path: Path | None) -> list[str]:
    """Load deduplicated lowercase tag vocabulary from visual_terms.json + core terms."""
    raw_terms: list[str] = []
    if visual_terms_path is not None and visual_terms_path.exists():
        try:
            data = json.loads(visual_terms_path.read_text(encoding="utf-8"))
            if isinstance(data, list):
                raw_terms.extend(str(x) for x in data if isinstance(x, str))
        except Exception as exc:
            logger.warning("Could not read visual terms for auto-tagging (%s): %s", visual_terms_path, exc)
    raw_terms.extend(CORE_AUTO_TAG_TERMS)

    out: list[str] = []
    seen: set[str] = set()
    for term in raw_terms:
        norm = " ".join(fold_for_match(term).split())
        if not norm or len(norm) > 48:
            continue
        # Deduplicate exact and synonym-folded spellings ("t-shirt" & "tshirt" -> keep canonical "tshirt")
        canon = canonicalize_synonyms(norm)
        if canon in seen:
            continue
        seen.add(canon)
        out.append(canon)
    return out


class AutoTagger:
    """Computes and persists confident offline CLIP tags keyed by (content_hash, model_version)."""

    def __init__(self, cfg: AppConfig, embedder: EmbedderProtocol | None) -> None:
        self.cfg = cfg
        self.embedder = embedder
        self._lock = threading.RLock()
        self._terms: list[str] = load_auto_tag_vocab(cfg.visual_terms_path)
        self._tag_matrix: np.ndarray | None = None
        self._cache_path = self._build_cache_path()

    def _build_cache_path(self) -> Path:
        digest = hashlib.sha256("|".join(self._terms).encode("utf-8")).hexdigest()[:12]
        safe_model = "".join(c if c.isalnum() or c in "-_" else "_" for c in self.cfg.model_version)
        return self.cfg.db_path.parent / "cache" / f"autotag_vocab_{safe_model}_{digest}.npz"

    @property
    def is_ready(self) -> bool:
        with self._lock:
            return self._tag_matrix is not None and len(self._terms) > 0

    def ensure_vocab_embeddings(self) -> bool:
        """Load cached tag embeddings from disk or compute once using the loaded CLIP model."""
        with self._lock:
            if self._tag_matrix is not None and len(self._terms) > 0:
                return True
            if not self._terms:
                return False

            # 1. Try disk cache first (instant startup)
            if self._cache_path.exists():
                try:
                    data = np.load(str(self._cache_path), allow_pickle=False)
                    mat = np.asarray(data["embeddings"], dtype=np.float32)
                    if mat.ndim == 2 and mat.shape[0] == len(self._terms) and mat.shape[1] > 0:
                        self._tag_matrix = l2_normalize(mat)
                        logger.info("Loaded cached auto-tag vocabulary (%d terms)", len(self._terms))
                        return True
                except Exception as exc:
                    logger.debug("Ignoring stale auto-tag vocab cache: %s", exc)

            # 2. Compute once offline using the already loaded CLIP text encoder
            if self.embedder is None or not getattr(self.embedder, "is_loaded", False):
                return False
            encode_batch = getattr(self.embedder, "encode_texts_batch", None)
            if not callable(encode_batch):
                return False

            prompts = [f"a photo of a {term}" for term in self._terms]
            try:
                mat = np.asarray(encode_batch(prompts, batch_size=64), dtype=np.float32)
                if mat.ndim != 2 or mat.shape[0] != len(self._terms):
                    return False
                mat = l2_normalize(mat)
                self._tag_matrix = mat
                try:
                    self._cache_path.parent.mkdir(parents=True, exist_ok=True)
                    tmp_path = self._cache_path.with_suffix(".tmp.npz")
                    np.savez(str(tmp_path), embeddings=mat)
                    tmp_path.replace(self._cache_path)
                except Exception as save_exc:
                    logger.debug("Could not persist auto-tag vocab cache: %s", save_exc)
                logger.info("Computed auto-tag vocabulary embeddings (%d terms)", len(self._terms))
                return True
            except Exception as exc:
                logger.warning("Failed to compute auto-tag vocabulary embeddings: %s", exc)
                return False

    def compute_tags_for_vectors(
        self,
        content_hashes: list[str],
        vectors: np.ndarray,
    ) -> list[tuple[str, str, str, float]]:
        """Return (content_hash, model_version, tag, score) rows for confident tags."""
        if not content_hashes or vectors.size == 0:
            return []
        if not self.ensure_vocab_embeddings():
            return []

        with self._lock:
            tag_mat = self._tag_matrix
            terms = self._terms
        if tag_mat is None or tag_mat.shape[0] == 0:
            return []

        arr = np.asarray(vectors, dtype=np.float32)
        if arr.ndim == 1:
            arr = arr.reshape(1, -1)
        if arr.shape[1] != tag_mat.shape[1]:
            return []

        arr = l2_normalize(arr)
        sims = arr @ tag_mat.T  # (N, V)
        min_score = float(self.cfg.auto_tag_min_score)
        max_tags = max(1, int(self.cfg.auto_tag_max_per_item))
        model_ver = self.cfg.model_version

        rows: list[tuple[str, str, str, float]] = []
        for idx, chash in enumerate(content_hashes):
            if not chash:
                continue
            row = sims[idx]
            above = np.flatnonzero(row >= min_score)
            if above.size == 0:
                continue
            if above.size > max_tags:
                top_local = np.argpartition(-row[above], max_tags)[:max_tags]
                chosen = above[top_local]
                chosen = chosen[np.argsort(-row[chosen])]
            else:
                chosen = above[np.argsort(-row[above])]
            for col in chosen:
                rows.append((chash, model_ver, terms[int(col)], float(round(float(row[int(col)]), 4))))
        return rows

    def tag_batch(
        self,
        db: Database,
        entries: Iterable[tuple[str, np.ndarray]],
    ) -> int:
        """Compute and persist auto-tags for a batch of (content_hash, embedding) pairs."""
        hashes: list[str] = []
        vecs: list[np.ndarray] = []
        seen: set[str] = set()
        for chash, vec in entries:
            if not chash or vec is None or chash in seen:
                continue
            seen.add(chash)
            hashes.append(chash)
            vecs.append(np.asarray(vec, dtype=np.float32))
        if not hashes:
            return 0
        if not self.ensure_vocab_embeddings():
            return 0
        matrix = np.vstack(vecs).astype(np.float32, copy=False)
        rows = self.compute_tags_for_vectors(hashes, matrix)
        # Always mark checked hashes so items with 0 confident tags aren't re-evaluated repeatedly
        checked = [(h, self.cfg.model_version) for h in hashes]
        db.upsert_auto_tags_batch(rows, mark_checked=checked)
        return len(rows)

    def backfill_missing_tags(self, db: Database, batch_size: int = 256) -> int:
        """Tag any already-embedded items missing from auto_tags (no re-embedding, offline)."""
        if not self.ensure_vocab_embeddings():
            return 0
        missing = db.get_untagged_embeddings(self.cfg.model_version)
        if not missing:
            return 0

        total_tags = 0
        for start in range(0, len(missing), batch_size):
            chunk = missing[start : start + batch_size]
            hashes = [h for h, _ in chunk]
            vecs = [np.frombuffer(blob, dtype=np.float32) for _, blob in chunk]
            if not vecs:
                continue
            try:
                matrix = np.vstack(vecs).astype(np.float32, copy=False)
            except ValueError:
                continue
            rows = self.compute_tags_for_vectors(hashes, matrix)
            checked = [(h, self.cfg.model_version) for h in hashes]
            db.upsert_auto_tags_batch(rows, mark_checked=checked)
            total_tags += len(rows)

        logger.info(
            "Auto-tagged %d existing embeddings with %d confident tags (threshold=%.3f)",
            len(missing),
            total_tags,
            self.cfg.auto_tag_min_score,
        )
        return total_tags
