"""Hybrid text (FTS5) + visual (CLIP cosine) search engine."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import numpy as np

from app.config import AppConfig
from app.db import Database
from app.embedder import EmbedderProtocol
from app.scanner import normalize_abs_key
from app.text_index import looks_like_gibberish, parse_query, score_text_match


@dataclass(frozen=True)
class SearchResponse:
    query: str
    total: int
    results: list[dict[str, Any]]
    original_query: str = ""
    corrected_query: str | None = None
    correction_applied: bool = False
    did_you_mean: str | None = None


@dataclass(frozen=True)
class RelatedResponse:
    rel_path: str
    total: int
    results: list[dict[str, Any]]


class ItemNotFoundError(LookupError):
    """Raised when a requested rel_path is not present in the index."""


# Image-to-image CLIP cosine similarities run higher than text-to-image (~0.40–0.95),
# with a fallback floor so small diverse folders never return an empty related list.
RELATED_VISUAL_WEIGHT = 0.65
RELATED_TEXT_WEIGHT = 0.35
RELATED_SOURCE_BONUS = 0.10
RELATED_SIM_FLOOR = 0.40
RELATED_FALLBACK_FLOOR = 0.20
RELATED_FALLBACK_LIMIT = 12
RELATED_SIM_CEILING = 0.95


def _normalize_rel_path(raw: str) -> str:
    return raw.replace("\\", "/").lstrip("./").strip()


def _normalize_clip_similarity(sim: float, floor: float = 0.24, ceiling: float = 0.36) -> float:
    """Scale raw CLIP cosine similarity into [0, 1] on a stable calibrated range."""
    if sim <= floor:
        return 0.0
    if sim >= ceiling:
        return 1.0
    return (sim - floor) / (ceiling - floor)


def run_related(
    db: Database,
    rel_path: str,
    limit: int = 40,
    offset: int = 0,
    kind: str | None = None,
    folder_path: str | None = None,
    visual_weight: float = RELATED_VISUAL_WEIGHT,
    text_weight: float = RELATED_TEXT_WEIGHT,
    source_bonus: float = RELATED_SOURCE_BONUS,
    sim_floor: float = RELATED_SIM_FLOOR,
    sim_ceiling: float = RELATED_SIM_CEILING,
) -> RelatedResponse:
    """Find related items using in-memory CLIP cosine similarity + IDF text overlap.

    Never invokes the CLIP model and never blocks on background indexing.
    """
    raw_cleaned = _normalize_rel_path(rel_path)
    if not raw_cleaned:
        raise ItemNotFoundError("Missing rel_path")

    kind_filter = kind.strip().lower() if isinstance(kind, str) else None
    if kind_filter not in {"image", "video"}:
        kind_filter = None

    snapshot = db.get_vector_snapshot()
    rel_index = snapshot.related

    target_meta = None
    has_explicit_folder = bool(folder_path and folder_path.strip())
    if has_explicit_folder:
        fkey = normalize_abs_key(folder_path.strip())
        target_meta = rel_index.all_meta_by_folder_rel.get((fkey, raw_cleaned.lower()))
        if target_meta is None:
            raise ItemNotFoundError(f"Item not in index: {fkey}:{raw_cleaned}")
    else:
        target_meta = rel_index.all_meta_by_rel_path.get(raw_cleaned)
        if target_meta is None:
            # Case-insensitive fallback for Windows path casing differences.
            target_lower = raw_cleaned.lower()
            for existing_path, meta in rel_index.all_meta_by_rel_path.items():
                if existing_path.lower() == target_lower:
                    target_meta = meta
                    break
    if target_meta is None:
        raise ItemNotFoundError(f"Item not in index: {raw_cleaned}")

    target_id = target_meta.id
    target_row = rel_index.row_by_id.get(target_id)
    has_embedding = target_row is not None and snapshot.matrix.shape[0] > 0

    # 1. Sparse IDF-weighted text similarity via inverted postings
    text_scores: dict[int, float] = {}
    src_tokens = rel_index.tokens_by_id.get(target_id, frozenset())
    src_idf_sum = rel_index.token_idf_sum_by_id.get(target_id, 0.0)

    if src_tokens and src_idf_sum > 0.0:
        shared_idf_by_id: dict[int, float] = {}
        for tok in src_tokens:
            tok_idf = rel_index.idf.get(tok, 0.0)
            if tok_idf <= 0.0:
                continue
            for cand_id in rel_index.postings.get(tok, ()):
                if cand_id == target_id:
                    continue
                shared_idf_by_id[cand_id] = shared_idf_by_id.get(cand_id, 0.0) + tok_idf

        for cand_id, shared_idf in shared_idf_by_id.items():
            cand_idf_sum = rel_index.token_idf_sum_by_id.get(cand_id, 0.0)
            if cand_idf_sum <= 0.0:
                continue
            # Cap effective denominator so hashtag-heavy captions still reward shared
            # meaningful terms (e.g. "black saree" or an actress name) alongside short titles.
            eff_src = min(src_idf_sum, 22.0)
            eff_cand = min(cand_idf_sum, 22.0)
            coverage = min(1.0, shared_idf / eff_src)
            f1 = min(1.0, (2.0 * shared_idf) / (eff_src + eff_cand))
            score = min(1.0, 0.60 * coverage + 0.40 * f1)
            if score > 0.005:
                text_scores[cand_id] = score

    # Small bonus when items share a non-generic source/search segment
    src_keys = rel_index.source_keys_by_id.get(target_id, frozenset())
    if src_keys and source_bonus > 0.0:
        bonus_candidates: set[int] = set()
        for key in src_keys:
            for cand_id in rel_index.source_postings.get(key, ()):
                if cand_id != target_id:
                    bonus_candidates.add(cand_id)
        for cand_id in bonus_candidates:
            text_scores[cand_id] = min(1.0, text_scores.get(cand_id, 0.0) + source_bonus)

    has_src_text = bool(src_tokens or src_keys)

    # 2. Vector similarity using the in-memory matrix (instant dot product)
    sim_by_id: dict[int, float] = {}
    if has_embedding:
        assert target_row is not None
        q_vec = snapshot.matrix[target_row]
        sims = snapshot.matrix @ q_vec
        ids = snapshot.ids
        for idx in range(len(ids)):
            cand_id = int(ids[idx])
            if cand_id == target_id:
                continue
            sim_by_id[cand_id] = float(sims[idx])

    # 3. Combine scores (text-only if target has no embedding)
    candidate_ids = set(text_scores.keys())
    if has_embedding:
        candidate_ids.update(sim_by_id.keys())

    ranked: list[dict[str, Any]] = []
    seen_ids: set[int] = {target_id}

    for cand_id in candidate_ids:
        if cand_id in seen_ids:
            continue
        meta = snapshot.meta_by_id.get(cand_id) if has_embedding else rel_index.all_meta_by_id.get(cand_id)
        if meta is None:
            meta = rel_index.all_meta_by_id.get(cand_id)
        if meta is None:
            continue
        if kind_filter is not None and meta.kind != kind_filter:
            continue

        t_score = text_scores.get(cand_id, 0.0)
        raw_sim = sim_by_id.get(cand_id, 0.0) if has_embedding else 0.0
        vis_norm = _normalize_clip_similarity(raw_sim, floor=sim_floor, ceiling=sim_ceiling) if has_embedding else 0.0

        has_text = t_score > 0.0
        has_visual = has_embedding and raw_sim >= sim_floor

        if not has_embedding:
            if not has_text:
                continue
            final_score = t_score
        elif not has_src_text:
            if not has_visual:
                continue
            final_score = vis_norm
        else:
            if not has_text and not has_visual:
                continue
            final_score = visual_weight * vis_norm + text_weight * t_score

        if has_text and has_visual:
            match_type = "both"
        elif has_text:
            match_type = "text"
        else:
            match_type = "visual"

        seen_ids.add(cand_id)
        ranked.append(
            {
                "rel_path": meta.rel_path,
                "folder_path": meta.folder_path,
                "folder_key": meta.folder_key or normalize_abs_key(meta.folder_path),
                "file_name": meta.file_name,
                "kind": meta.kind,
                "pin_id": meta.pin_id,
                "title": meta.title,
                "score": round(float(final_score), 4),
                "match": match_type,
            }
        )

    # Fallback for small diverse folders: if nothing cleared sim_floor, return closest embedded items
    # above the lower sanity floor across ALL active added folders.
    if not ranked and has_embedding and sim_by_id:
        fallback_items: list[tuple[float, int, Any]] = []
        for cand_id, raw_sim in sim_by_id.items():
            if cand_id == target_id or raw_sim < RELATED_FALLBACK_FLOOR:
                continue
            meta = snapshot.meta_by_id.get(cand_id)
            if meta is None:
                continue
            if kind_filter is not None and meta.kind != kind_filter:
                continue
            fallback_items.append((raw_sim, cand_id, meta))
        fallback_items.sort(key=lambda x: (-x[0], x[2].folder_key or "", x[2].rel_path))
        for raw_sim, _cand_id, meta in fallback_items[: min(max(1, limit), RELATED_FALLBACK_LIMIT)]:
            vis_norm = _normalize_clip_similarity(raw_sim, floor=RELATED_FALLBACK_FLOOR, ceiling=sim_ceiling)
            ranked.append(
                {
                    "rel_path": meta.rel_path,
                    "folder_path": meta.folder_path,
                    "folder_key": meta.folder_key or normalize_abs_key(meta.folder_path),
                    "file_name": meta.file_name,
                    "kind": meta.kind,
                    "pin_id": meta.pin_id,
                    "title": meta.title,
                    "score": round(float(vis_norm), 4),
                    "match": "visual",
                }
            )

    ranked.sort(key=lambda r: (-r["score"], r.get("folder_key", ""), r["rel_path"]))
    total = len(ranked)
    page = ranked[max(0, offset) : max(0, offset) + max(1, limit)]
    return RelatedResponse(rel_path=target_meta.rel_path, total=total, results=page)


def _execute_search_once(
    db: Database,
    embedder: EmbedderProtocol | None,
    cfg: AppConfig,
    query: str,
    limit: int = 60,
    offset: int = 0,
    kind: str | None = None,
    folder_path: str | None = None,
    known_vocab: dict | None = None,
) -> tuple[str, int, int, list[dict[str, Any]]]:
    """Execute one hybrid search pass. Returns (raw_query, total, text_hit_count, page_results)."""
    parsed = parse_query(query)
    if not parsed.cleaned_plain:
        return "", 0, 0, []

    kind_filter = kind.strip().lower() if isinstance(kind, str) else None
    if kind_filter not in {"image", "video"}:
        kind_filter = None

    folder_key_filter = (
        normalize_abs_key(folder_path.strip())
        if isinstance(folder_path, str) and folder_path.strip()
        else None
    )

    # 1a. Real JSON metadata text search via FTS5 (highest text rank)
    text_scores: dict[int, float] = {}
    if parsed.fts_query:
        for hit in db.search_fts(parsed.fts_query):
            score = score_text_match(
                parsed,
                hit.bm25,
                (hit.title, hit.description, hit.alt_text, hit.board, hit.search_text),
            )
            if score > 0.0:
                text_scores[hit.id] = score

    # 1b. Filename & folder-name search via path_fts (ranked slightly below real JSON text)
    name_scores: dict[int, float] = {}
    if parsed.fts_query:
        for item_id, bm25_raw, path_text in db.search_path_fts(parsed.fts_query):
            p_score = score_text_match(parsed, bm25_raw, (path_text,))
            if p_score > 0.0:
                name_scores[item_id] = p_score

    # 1c. Offline auto-tag search (ranked below real JSON text and filename matches)
    tag_scores: dict[int, float] = {}
    if parsed.all_tokens:
        try:
            tag_scores = db.search_auto_tags(parsed.all_tokens, phrase=parsed.cleaned_plain)
        except Exception:
            tag_scores = {}

    # 2. Visual search via in-memory CLIP matrix
    snapshot = db.get_vector_snapshot()
    sim_by_id: dict[int, float] = {}
    top_sim = 0.0
    is_gibberish = (
        not text_scores
        and not name_scores
        and not tag_scores
        and looks_like_gibberish(parsed.cleaned_plain, known_vocab=known_vocab)
    )
    effective_clip_min = (
        max(cfg.clip_min_similarity, getattr(cfg, "clip_unknown_min_similarity", 0.30))
        if is_gibberish
        else cfg.clip_min_similarity
    )

    if embedder is not None and embedder.is_loaded and snapshot.matrix.shape[0] > 0:
        q_vec = embedder.encode_text_query(parsed.cleaned_plain)
        sims = snapshot.matrix @ q_vec
        if sims.size > 0:
            ids = snapshot.ids
            for idx in range(len(ids)):
                item_id = int(ids[idx])
                if folder_key_filter is not None:
                    meta = snapshot.meta_by_id.get(item_id)
                    if meta is None or (meta.folder_key or normalize_abs_key(meta.folder_path)) != folder_key_filter:
                        continue
                val = float(sims[idx])
                sim_by_id[item_id] = val
                if val > top_sim:
                    top_sim = val

    # 3. Combine & filter
    visual_cutoff = max(effective_clip_min, top_sim - cfg.clip_relative_cutoff)
    candidate_ids = set(text_scores.keys()) | set(name_scores.keys()) | set(tag_scores.keys())
    for item_id, sim in sim_by_id.items():
        if sim >= effective_clip_min and (
            item_id in text_scores or item_id in name_scores or item_id in tag_scores or sim >= visual_cutoff
        ):
            candidate_ids.add(item_id)

    ranked: list[dict[str, Any]] = []
    for item_id in candidate_ids:
        meta = snapshot.meta_by_id.get(item_id)
        if meta is None:
            continue
        if kind_filter is not None and meta.kind != kind_filter:
            continue
        if folder_key_filter is not None:
            if (meta.folder_key or normalize_abs_key(meta.folder_path)) != folder_key_filter:
                continue

        t_score = text_scores.get(item_id, 0.0)
        n_score = name_scores.get(item_id, 0.0)
        g_score = tag_scores.get(item_id, 0.0)
        sim = sim_by_id.get(item_id, 0.0)
        has_text = t_score > 0.0
        has_name = n_score > 0.0
        has_tag = g_score > 0.0
        has_visual = sim >= effective_clip_min

        if not has_text and not has_name and not has_tag and not has_visual:
            continue

        if has_text and has_visual:
            match_type = "both"
        elif has_text:
            match_type = "text"
        elif has_name:
            match_type = "name"
        elif has_tag:
            match_type = "tag"
        else:
            match_type = "visual"

        # Rank strictly: real JSON text > filename/folder > auto-tags > pure visual
        effective_text = max(
            t_score,
            0.78 * n_score if has_name else 0.0,
            0.50 * g_score if has_tag else 0.0,
        )
        clip_norm = _normalize_clip_similarity(sim)
        final_score = cfg.text_weight * effective_text + cfg.clip_weight * clip_norm

        ranked.append(
            {
                "rel_path": meta.rel_path,
                "folder_path": meta.folder_path,
                "folder_key": meta.folder_key or normalize_abs_key(meta.folder_path),
                "file_name": meta.file_name,
                "kind": meta.kind,
                "pin_id": meta.pin_id,
                "title": meta.title,
                "score": round(float(final_score), 4),
                "match": match_type,
            }
        )

    ranked.sort(key=lambda r: (-r["score"], r.get("folder_key", ""), r["rel_path"]))
    total = len(ranked)
    page = ranked[max(0, offset) : max(0, offset) + max(1, limit)]
    strong_text_hits = len(text_scores) + len(name_scores) + len(tag_scores)
    return parsed.raw, total, strong_text_hits, page


def run_search(
    db: Database,
    embedder: EmbedderProtocol | None,
    cfg: AppConfig,
    query: str,
    limit: int = 60,
    offset: int = 0,
    kind: str | None = None,
    folder_path: str | None = None,
    correct: bool = True,
    spellchecker: Any | None = None,
) -> SearchResponse:
    """Execute hybrid text + filename + auto-tag + CLIP search with optional spelling auto-correction."""
    known_vocab = getattr(spellchecker, "vocab", None) if spellchecker is not None else None
    raw_query, total, text_hit_count, page = _execute_search_once(
        db,
        embedder,
        cfg,
        query,
        limit=limit,
        offset=offset,
        kind=kind,
        folder_path=folder_path,
        known_vocab=known_vocab,
    )
    if not raw_query:
        return SearchResponse(
            query="",
            total=0,
            results=[],
            original_query="",
            corrected_query=None,
            correction_applied=False,
            did_you_mean=None,
        )

    # Do not auto-correct if the original query already has text matches.
    if text_hit_count > 0 or spellchecker is None:
        return SearchResponse(
            query=raw_query,
            total=total,
            results=page,
            original_query=raw_query,
            corrected_query=None,
            correction_applied=False,
            did_you_mean=None,
        )

    suggested = spellchecker.correct_query(raw_query)
    if not suggested or suggested.lower() == raw_query.lower():
        return SearchResponse(
            query=raw_query,
            total=total,
            results=page,
            original_query=raw_query,
            corrected_query=None,
            correction_applied=False,
            did_you_mean=None,
        )

    # If user explicitly asked for correct=0 ("Search instead"), keep original results
    # and still expose did_you_mean so they can switch if desired.
    if not correct:
        return SearchResponse(
            query=raw_query,
            total=total,
            results=page,
            original_query=raw_query,
            corrected_query=None,
            correction_applied=False,
            did_you_mean=suggested,
        )

    corr_raw, corr_total, _corr_text_hits, corr_page = _execute_search_once(
        db,
        embedder,
        cfg,
        suggested,
        limit=limit,
        offset=offset,
        kind=kind,
        folder_path=folder_path,
        known_vocab=known_vocab,
    )
    if corr_total > 0:
        return SearchResponse(
            query=corr_raw or suggested,
            total=corr_total,
            results=corr_page,
            original_query=raw_query,
            corrected_query=suggested,
            correction_applied=True,
            did_you_mean=suggested,
        )

    # Neither original nor corrected query produced results (or original only had empty results).
    return SearchResponse(
        query=raw_query,
        total=total,
        results=page,
        original_query=raw_query,
        corrected_query=None,
        correction_applied=False,
        did_you_mean=suggested,
    )
