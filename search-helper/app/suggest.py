"""In-memory suggestion vocabulary, visual-term hit tracking, and fuzzy autocomplete."""

from __future__ import annotations

import bisect
import json
import logging
import os
import re
import threading
import time
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from app.config import AppConfig
from app.db import Database, build_folder_signature
from app.embedder import EmbedderProtocol
from app.spellcheck import SpellChecker, load_common_english_words
from app.text_index import STOPWORDS, fold_for_match

logger = logging.getLogger(__name__)
VOCAB_CACHE_VERSION = 2

# Fallback list used only if visual_terms.json cannot be read.
BUILTIN_VISUAL_TERMS_FALLBACK: tuple[str, ...] = (
    "red",
    "blue",
    "green",
    "black",
    "white",
    "pink",
    "yellow",
    "white dress",
    "red saree",
    "black suit",
    "blue shirt",
    "saree",
    "lehenga",
    "dress",
    "jeans",
    "jacket",
    "bikini",
    "bmw",
    "audi",
    "mercedes",
    "porsche",
    "ferrari",
    "lamborghini",
    "tesla",
    "mustang",
    "range rover",
    "beach",
    "sunset",
    "mountain",
    "red carpet",
    "mirror selfie",
    "pool",
    "studio",
    "night",
)

# Stopwords for phrase boundary trimming (cannot start or end a candidate phrase).
PHRASE_STOPWORDS = STOPWORDS | frozenset(
    {
        "about",
        "after",
        "all",
        "also",
        "any",
        "are",
        "been",
        "before",
        "being",
        "but",
        "can",
        "com",
        "could",
        "did",
        "does",
        "for",
        "from",
        "get",
        "got",
        "had",
        "have",
        "her",
        "here",
        "him",
        "his",
        "how",
        "http",
        "https",
        "into",
        "its",
        "just",
        "like",
        "more",
        "most",
        "my",
        "not",
        "now",
        "off",
        "our",
        "out",
        "over",
        "pin",
        "pins",
        "pinterest",
        "quick",
        "read",
        "save",
        "saved",
        "saves",
        "see",
        "she",
        "some",
        "than",
        "their",
        "them",
        "then",
        "there",
        "these",
        "they",
        "this",
        "those",
        "through",
        "too",
        "very",
        "via",
        "vs",
        "was",
        "were",
        "what",
        "when",
        "where",
        "which",
        "while",
        "who",
        "why",
        "will",
        "would",
        "www",
        "you",
        "your",
    }
)

BOILERPLATE_SEGMENTS = frozenset(
    {"saved pins", "quick saves", "pin", "pins", "pinterest", "read more", "daily mail online"}
)

_TOKEN_RE = re.compile(r"[0-9A-Za-zÀ-ÖØ-öø-ÿ\u0100-\u024F\u0400-\u04FF\u0900-\u097F']+")
_URL_RE = re.compile(r"https?://\S+|www\.\S+", re.IGNORECASE)
_HANDLE_RE = re.compile(r"@\w+")
_ALPHA_NUM_RE = re.compile(r"[A-Za-zÀ-ÖØ-öø-ÿ\u0100-\u024F\u0400-\u04FF\u0900-\u097F]+")
_PURE_DIGIT_RE = re.compile(r"^\d+$")
_NAME_BOOST_FACTOR = 2.0


def load_visual_terms(path: Path | None) -> list[str]:
    """Load curated visual terms from JSON, falling back to a small built-in list."""
    if path is not None and path.exists():
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(raw, list):
                cleaned: list[str] = []
                seen: set[str] = set()
                for entry in raw:
                    if not isinstance(entry, str):
                        continue
                    norm = " ".join(entry.strip().split())
                    key = fold_for_match(norm)
                    if key and key not in seen and len(norm) <= 60:
                        seen.add(key)
                        cleaned.append(norm)
                if cleaned:
                    return cleaned
        except Exception as exc:
            logger.warning("Failed to load visual terms from %s: %s", path, exc)
    return list(BUILTIN_VISUAL_TERMS_FALLBACK)


def _is_title_word(raw_tok: str) -> bool:
    """True if token looks like a capitalized proper-noun word (e.g. 'Elena', 'Vance')."""
    if len(raw_tok) < 2:
        return False
    if not raw_tok[0].isalpha() or not raw_tok[0].isupper():
        return False
    if raw_tok.isupper() and len(raw_tok) > 2:
        # All-caps shouting like 'HQ' or 'PHOTO' is not treated as Title Case
        return False
    return raw_tok[1:].islower()


def _clean_text_for_phrases(text: str) -> str:
    if not text:
        return ""
    cleaned = _URL_RE.sub(" ", text)
    cleaned = _HANDLE_RE.sub(" ", cleaned)
    return " ".join(cleaned.replace("\n", " ").replace("\r", " ").split())


def _is_valid_phrase_tokens(folded_tokens: list[str]) -> bool:
    if not folded_tokens:
        return False
    if len(folded_tokens) > 5:
        return False
    if folded_tokens[0] in PHRASE_STOPWORDS or folded_tokens[-1] in PHRASE_STOPWORDS:
        return False
    if all(_PURE_DIGIT_RE.match(t) for t in folded_tokens):
        return False
    # Single-char tokens (except nothing really useful) add noise
    if len(folded_tokens) == 1 and len(folded_tokens[0]) < 2:
        return False
    # Drop phrases that start or end with a dangling single letter (e.g. "artist s" from "Artist's")
    if len(folded_tokens[0]) < 2 or len(folded_tokens[-1]) < 2:
        return False
    joined = " ".join(folded_tokens)
    if joined in BOILERPLATE_SEGMENTS:
        return False
    if len(joined) < 2 or len(joined) > 64:
        return False
    return True


def _extract_raw_tokens(text: str) -> list[str]:
    out: list[str] = []
    for tok in _TOKEN_RE.findall(text):
        stripped = tok.strip("'")
        if stripped:
            out.append(stripped)
    return out


@dataclass(frozen=True)
class VocabEntry:
    text: str          # Display text (lowercase/clean)
    folded: str        # Accent-folded lowercase key
    words: tuple[str, ...]
    count: int         # Number of indexed items containing this phrase
    name_like: bool
    rank_score: float  # count boosted if name-like


@dataclass(frozen=True)
class VocabSnapshot:
    entries: tuple[VocabEntry, ...] = ()
    sorted_folded: tuple[str, ...] = ()
    sorted_indices: tuple[int, ...] = ()
    sorted_words: tuple[str, ...] = ()
    word_to_indices: dict[str, tuple[int, ...]] = field(default_factory=dict)
    visual_entries: tuple[VocabEntry, ...] = ()
    visual_sorted_folded: tuple[str, ...] = ()
    visual_sorted_indices: tuple[int, ...] = ()
    visual_sorted_words: tuple[str, ...] = ()
    visual_word_to_indices: dict[str, tuple[int, ...]] = field(default_factory=dict)
    spellchecker: SpellChecker = field(
        default_factory=lambda: SpellChecker({}, (), ())
    )


def _build_entry_indices(
    entries: list[VocabEntry],
) -> tuple[tuple[VocabEntry, ...], tuple[str, ...], tuple[int, ...], tuple[str, ...], dict[str, tuple[int, ...]]]:
    entries_t = tuple(entries)
    pairs = sorted(((e.folded, idx) for idx, e in enumerate(entries_t)), key=lambda x: x[0])
    sorted_folded = tuple(p[0] for p in pairs)
    sorted_indices = tuple(p[1] for p in pairs)

    word_map_mut: dict[str, list[int]] = defaultdict(list)
    for idx, entry in enumerate(entries_t):
        for w in dict.fromkeys(entry.words):
            if len(w) >= 2:
                word_map_mut[w].append(idx)

    # Keep posting lists capped to top-ranked entries per word for guaranteed <30ms lookup
    word_to_indices: dict[str, tuple[int, ...]] = {}
    for w, idx_list in word_map_mut.items():
        if len(idx_list) > 80:
            idx_list.sort(key=lambda i: (-entries_t[i].rank_score, len(entries_t[i].folded), entries_t[i].folded))
            idx_list = idx_list[:80]
        word_to_indices[w] = tuple(idx_list)

    sorted_words = tuple(sorted(word_to_indices.keys()))
    return entries_t, sorted_folded, sorted_indices, sorted_words, word_to_indices


def build_vocab_snapshot(
    rows: list[tuple[str, str, str, str, str]],
    visual_terms: list[str],
    visual_hits: dict[str, int],
    common_english: list[str],
) -> VocabSnapshot:
    """Build immutable vocabulary + word-start index + spellchecker from DB text rows."""
    phrase_counts: dict[str, int] = defaultdict(int)
    phrase_name_hits: dict[str, int] = defaultdict(int)
    word_doc_counts: dict[str, int] = defaultdict(int)

    for title, description, alt_text, board, search_text in rows:
        item_phrases: set[str] = set()
        item_name_phrases: set[str] = set()
        item_words: set[str] = set()

        # 1. Board name (whole phrase if <= 5 words)
        if board:
            clean_board = _clean_text_for_phrases(board)
            raw_toks = _extract_raw_tokens(clean_board)
            folded_toks = [fold_for_match(t) for t in raw_toks]
            if folded_toks:
                for ft in folded_toks:
                    if len(ft) >= 2 and not _PURE_DIGIT_RE.match(ft):
                        item_words.add(ft)
                if len(folded_toks) <= 5 and _is_valid_phrase_tokens(folded_toks):
                    key = " ".join(folded_toks)
                    item_phrases.add(key)

        # 2. Source / search_text segments split on '|' (whole segment if <= 5 words)
        if search_text:
            for seg in str(search_text).split("|"):
                clean_seg = _clean_text_for_phrases(seg)
                raw_toks = _extract_raw_tokens(clean_seg)
                folded_toks = [fold_for_match(t) for t in raw_toks]
                if not folded_toks:
                    continue
                for ft in folded_toks:
                    if len(ft) >= 2 and not _PURE_DIGIT_RE.match(ft):
                        item_words.add(ft)
                if len(folded_toks) <= 5 and _is_valid_phrase_tokens(folded_toks):
                    key = " ".join(folded_toks)
                    item_phrases.add(key)
                    if len(raw_toks) >= 2 and all(_is_title_word(t) for t in raw_toks[:2]):
                        item_name_phrases.add(key)

        # 3. 1-to-3 word phrases from title, description, alt_text
        for field_text in (title, description, alt_text):
            if not field_text:
                continue
            clean_field = _clean_text_for_phrases(field_text)
            if not clean_field:
                continue
            raw_toks = _extract_raw_tokens(clean_field)
            if not raw_toks:
                continue
            folded_toks = [fold_for_match(t) for t in raw_toks]
            for ft in folded_toks:
                if len(ft) >= 2 and not _PURE_DIGIT_RE.match(ft):
                    item_words.add(ft)

            is_long_sentence = len(raw_toks) > 8 or len(clean_field) > 60
            n_toks = len(raw_toks)

            for length in (1, 2, 3):
                if length > n_toks:
                    break
                for start in range(n_toks - length + 1):
                    sub_raw = raw_toks[start : start + length]
                    sub_folded = folded_toks[start : start + length]
                    is_name_like = (
                        length >= 2 and all(_is_title_word(t) for t in sub_raw)
                    )
                    # Skip generic phrases from long sentence titles unless they look like proper names
                    if is_long_sentence and not is_name_like:
                        continue
                    if not _is_valid_phrase_tokens(sub_folded):
                        continue
                    key = " ".join(sub_folded)
                    item_phrases.add(key)
                    if is_name_like:
                        item_name_phrases.add(key)

        for phrase in item_phrases:
            phrase_counts[phrase] += 1
        for phrase in item_name_phrases:
            phrase_name_hits[phrase] += 1
        for w in item_words:
            for part in _ALPHA_NUM_RE.findall(w):
                if len(part) >= 2:
                    word_doc_counts[part.lower()] += 1

    lib_entries: list[VocabEntry] = []
    for key, count in phrase_counts.items():
        name_like = phrase_name_hits.get(key, 0) > 0
        # Slight boost for name-like phrases
        rank_score = float(count) * (_NAME_BOOST_FACTOR if name_like else 1.0)
        lib_entries.append(
            VocabEntry(
                text=key,
                folded=key,
                words=tuple(key.split()),
                count=count,
                name_like=name_like,
                rank_score=rank_score,
            )
        )

    # Visual term entries (only those confirmed to have hits > 0 in the library)
    visual_words_set: set[str] = set()
    visual_entries: list[VocabEntry] = []
    lib_folded_set = set(phrase_counts.keys())
    for term in visual_terms:
        folded = " ".join(fold_for_match(t) for t in _extract_raw_tokens(term))
        if not folded:
            continue
        for tok in folded.split():
            if len(tok) >= 2 and tok.isalpha():
                visual_words_set.add(tok)
        hits = visual_hits.get(folded, visual_hits.get(term, 0))
        if hits > 0 and folded not in lib_folded_set:
            visual_entries.append(
                VocabEntry(
                    text=term.lower(),
                    folded=folded,
                    words=tuple(folded.split()),
                    count=int(hits),
                    name_like=False,
                    rank_score=float(hits),
                )
            )

    (
        entries_t,
        sorted_folded,
        sorted_indices,
        sorted_words,
        word_to_indices,
    ) = _build_entry_indices(lib_entries)

    (
        vis_entries_t,
        vis_sorted_folded,
        vis_sorted_indices,
        vis_sorted_words,
        vis_word_to_indices,
    ) = _build_entry_indices(visual_entries)

    spellchecker = SpellChecker(
        library_counts=dict(word_doc_counts),
        visual_words=visual_words_set,
        general_words=common_english,
    )

    return VocabSnapshot(
        entries=entries_t,
        sorted_folded=sorted_folded,
        sorted_indices=sorted_indices,
        sorted_words=sorted_words,
        word_to_indices=word_to_indices,
        visual_entries=vis_entries_t,
        visual_sorted_folded=vis_sorted_folded,
        visual_sorted_indices=vis_sorted_indices,
        visual_sorted_words=vis_sorted_words,
        visual_word_to_indices=vis_word_to_indices,
        spellchecker=spellchecker,
    )


def _match_prefix_and_word_start(
    query_folded: str,
    entries: tuple[VocabEntry, ...],
    sorted_folded: tuple[str, ...],
    sorted_indices: tuple[int, ...],
    sorted_words: tuple[str, ...],
    word_to_indices: dict[str, tuple[int, ...]],
    source_type: str,
    exclude: set[str],
    limit: int,
) -> list[dict[str, Any]]:
    """Fast binary-search prefix match (tier 0) + word-start match (tier 1)."""
    if not query_folded or not entries:
        return []

    best_tier: dict[int, int] = {}

    # 1. Whole-phrase prefix match via binary search
    lo = bisect.bisect_left(sorted_folded, query_folded)
    scanned = 0
    while lo < len(sorted_folded) and scanned < 500:
        cand_folded = sorted_folded[lo]
        if not cand_folded.startswith(query_folded):
            break
        idx = sorted_indices[lo]
        best_tier[idx] = 0
        lo += 1
        scanned += 1

    # 2. Word-start match (e.g. "val" matches "golden valley")
    if " " not in query_folded:
        wlo = bisect.bisect_left(sorted_words, query_folded)
        wscanned = 0
        while wlo < len(sorted_words) and wscanned < 120:
            w = sorted_words[wlo]
            if not w.startswith(query_folded):
                break
            for idx in word_to_indices.get(w, ()):
                if idx not in best_tier:
                    best_tier[idx] = 1
            wlo += 1
            wscanned += 1
    else:
        # Multi-word query: check phrases containing all words as prefix/exact starting at any word boundary
        q_words = query_folded.split()
        first_w = q_words[0]
        wlo = bisect.bisect_left(sorted_words, first_w)
        wscanned = 0
        while wlo < len(sorted_words) and wscanned < 60:
            w = sorted_words[wlo]
            if not w.startswith(first_w):
                break
            for idx in word_to_indices.get(w, ()):
                if idx in best_tier:
                    continue
                entry = entries[idx]
                if f" {query_folded}" in f" {entry.folded}":
                    best_tier[idx] = 1
            wlo += 1
            wscanned += 1

    ranked: list[tuple[int, float, int, str, int]] = []
    for idx, tier in best_tier.items():
        entry = entries[idx]
        if entry.folded in exclude:
            continue
        ranked.append((tier, -entry.rank_score, len(entry.folded), entry.folded, entry.count))

    ranked.sort()
    out: list[dict[str, Any]] = []
    for _tier, _neg_score, _len, folded, count in ranked[:limit]:
        exclude.add(folded)
        out.append({"text": folded, "type": source_type, "count": int(count)})
    return out


class SuggestionManager:
    """Thread-safe manager for suggestion vocabulary, fuzzy fill, spellcheck, and visual term hits."""

    def __init__(self, cfg: AppConfig, db: Database, embedder: EmbedderProtocol | None) -> None:
        self.cfg = cfg
        self.db = db
        self.embedder = embedder

        self._lock = threading.RLock()
        self._snapshot = VocabSnapshot()
        self._visual_terms: list[str] = load_visual_terms(cfg.visual_terms_path)
        self._common_english: list[str] = load_common_english_words(cfg.common_english_path)
        self._visual_hits: dict[str, int] = {}

        self._stop_event = threading.Event()
        self._rebuild_timer: threading.Timer | None = None
        self._visual_thread: threading.Thread | None = None
        self._visual_run_gen = 0
        self._folder_sig = build_folder_signature(cfg.media_folders)
        self._cache_path = self.db.db_path.parent / "cache" / f"{self.db.db_path.stem}_vocab_cache.json"

        # Load cached folder-scoped visual_term_hits from DB (never triggers CLIP probes here)
        try:
            self._visual_hits = self.db.get_visual_term_hits(self._folder_sig)
        except Exception:
            self._visual_hits = {}

    def set_folders(self, media_folders: list[str]) -> None:
        """Switch suggestion & spellcheck state to a new active folder list."""
        next_sig = build_folder_signature(media_folders)
        with self._lock:
            changed = next_sig != self._folder_sig
            self._folder_sig = next_sig
            if changed:
                self._visual_run_gen += 1
        if changed:
            try:
                hits = self.db.get_visual_term_hits(next_sig)
            except Exception:
                hits = {}
            with self._lock:
                if self._folder_sig == next_sig:
                    self._visual_hits = hits
        self.schedule_rebuild(delay_seconds=0.1)

    @staticmethod
    def _file_mtime(path: Path | None) -> float:
        if path is None:
            return 0.0
        try:
            return float(path.stat().st_mtime)
        except OSError:
            return 0.0

    def _compute_cache_stamp(self, visual_hits: dict[str, int], folder_sig: str | None = None) -> dict[str, Any]:
        sig = folder_sig if folder_sig is not None else self._folder_sig
        _sig, db_count, db_max_mtime, db_max_json_mtime, db_max_id, auto_tag_count = self.db.get_cache_stamp(sig)
        return {
            "version": VOCAB_CACHE_VERSION,
            "folder_sig": sig,
            "db_count": db_count,
            "db_max_mtime": db_max_mtime,
            "db_max_json_mtime": db_max_json_mtime,
            "db_max_id": db_max_id,
            "auto_tag_count": auto_tag_count,
            "visual_terms_mtime": self._file_mtime(self.cfg.visual_terms_path),
            "common_english_mtime": self._file_mtime(self.cfg.common_english_path),
            "visual_hits_count": len(visual_hits),
            "visual_hits_sum": sum(visual_hits.values()),
        }

    def _serialize_snapshot(self, snap: VocabSnapshot, stamp: dict[str, Any]) -> dict[str, Any]:
        def _pack_entries(entries: tuple[VocabEntry, ...]) -> list[list[Any]]:
            return [
                [e.text, e.folded, list(e.words), e.count, e.name_like, e.rank_score]
                for e in entries
            ]

        sc = snap.spellchecker
        return {
            "stamp": stamp,
            "entries": _pack_entries(snap.entries),
            "sorted_folded": list(snap.sorted_folded),
            "sorted_indices": list(snap.sorted_indices),
            "sorted_words": list(snap.sorted_words),
            "word_to_indices": {k: list(v) for k, v in snap.word_to_indices.items()},
            "visual_entries": _pack_entries(snap.visual_entries),
            "visual_sorted_folded": list(snap.visual_sorted_folded),
            "visual_sorted_indices": list(snap.visual_sorted_indices),
            "visual_sorted_words": list(snap.visual_sorted_words),
            "visual_word_to_indices": {k: list(v) for k, v in snap.visual_word_to_indices.items()},
            "spell_vocab": {k: [v[0], v[1]] for k, v in sc.vocab.items()},
            "spell_deletes": {first: dict(bucket) for first, bucket in sc._deletes.items()},
        }

    def _deserialize_snapshot(self, payload: dict[str, Any]) -> VocabSnapshot:
        def _unpack_entries(raw_list: list[list[Any]]) -> tuple[VocabEntry, ...]:
            return tuple(
                VocabEntry(
                    text=str(r[0]),
                    folded=str(r[1]),
                    words=tuple(r[2]),
                    count=int(r[3]),
                    name_like=bool(r[4]),
                    rank_score=float(r[5]),
                )
                for r in raw_list
            )

        sc = SpellChecker({}, (), ())
        sc.vocab = {str(k): (int(v[0]), int(v[1])) for k, v in payload["spell_vocab"].items()}
        sc._deletes = defaultdict(
            lambda: defaultdict(list),
            {
                str(first): defaultdict(list, {str(dk): list(dv) for dk, dv in bucket.items()})
                for first, bucket in payload["spell_deletes"].items()
            },
        )

        return VocabSnapshot(
            entries=_unpack_entries(payload["entries"]),
            sorted_folded=tuple(payload["sorted_folded"]),
            sorted_indices=tuple(int(i) for i in payload["sorted_indices"]),
            sorted_words=tuple(payload["sorted_words"]),
            word_to_indices={str(k): tuple(int(i) for i in v) for k, v in payload["word_to_indices"].items()},
            visual_entries=_unpack_entries(payload["visual_entries"]),
            visual_sorted_folded=tuple(payload["visual_sorted_folded"]),
            visual_sorted_indices=tuple(int(i) for i in payload["visual_sorted_indices"]),
            visual_sorted_words=tuple(payload["visual_sorted_words"]),
            visual_word_to_indices={
                str(k): tuple(int(i) for i in v) for k, v in payload["visual_word_to_indices"].items()
            },
            spellchecker=sc,
        )

    def _save_cache(self, snap: VocabSnapshot, stamp: dict[str, Any]) -> None:
        try:
            self._cache_path.parent.mkdir(parents=True, exist_ok=True)
            tmp_path = self._cache_path.with_suffix(".tmp")
            payload = self._serialize_snapshot(snap, stamp)
            with tmp_path.open("w", encoding="utf-8") as f:
                json.dump(payload, f, separators=(",", ":"))
            os.replace(tmp_path, self._cache_path)
        except Exception as exc:
            logger.debug("Could not persist vocab cache: %s", exc)

    def load_cached_snapshot(self) -> bool:
        """Load persisted vocabulary + spelling index if stamp matches; returns True on hit."""
        if not self._cache_path.exists():
            return False
        try:
            with self._lock:
                visual_hits = dict(self._visual_hits)
                folder_sig = self._folder_sig
            expected_stamp = self._compute_cache_stamp(visual_hits, folder_sig)
            with self._cache_path.open("r", encoding="utf-8") as f:
                payload = json.load(f)
            if not isinstance(payload, dict) or payload.get("stamp") != expected_stamp:
                return False
            snap = self._deserialize_snapshot(payload)
            with self._lock:
                self._snapshot = snap
            logger.info(
                "Loaded cached suggestion vocab: %d library phrases, %d active visual terms, %d spell words",
                len(snap.entries),
                len(snap.visual_entries),
                len(snap.spellchecker.vocab),
            )
            return True
        except Exception as exc:
            logger.debug("Vocab cache load skipped: %s", exc)
            return False

    def get_snapshot(self) -> VocabSnapshot:
        with self._lock:
            return self._snapshot

    def get_spellchecker(self) -> SpellChecker:
        with self._lock:
            return self._snapshot.spellchecker

    def rebuild_now(self, persist: bool = True) -> None:
        """Rebuild vocabulary and spellchecker synchronously and swap atomically."""
        try:
            rows = self.db.get_all_text_rows()
        except Exception as exc:
            logger.warning("Failed to read rows for suggestion rebuild: %s", exc)
            return

        with self._lock:
            visual_terms = list(self._visual_terms)
            visual_hits = dict(self._visual_hits)
            common_english = list(self._common_english)
            folder_sig = self._folder_sig

        # Merge live auto-tag counts strictly from ACTIVE items so removed folders disappear immediately
        merged_visual_hits = dict(visual_hits)
        try:
            active_tag_counts = self.db.get_active_auto_tag_counts()
            for tag, count in active_tag_counts.items():
                if count > merged_visual_hits.get(tag, 0):
                    merged_visual_hits[tag] = count
        except Exception:
            pass

        stamp = self._compute_cache_stamp(visual_hits, folder_sig) if persist else None
        snap = build_vocab_snapshot(rows, visual_terms, merged_visual_hits, common_english)
        with self._lock:
            if self._folder_sig != folder_sig:
                return
            self._snapshot = snap
        if persist and stamp is not None:
            self._save_cache(snap, stamp)
        logger.info(
            "Suggestion vocab rebuilt: %d library phrases, %d active visual terms, %d spell words",
            len(snap.entries),
            len(snap.visual_entries),
            len(snap.spellchecker.vocab),
        )

    def schedule_rebuild(self, delay_seconds: float = 0.35) -> None:
        """Schedule a debounced background vocabulary rebuild (never blocks callers)."""
        with self._lock:
            if self._stop_event.is_set():
                return
            if self._rebuild_timer is not None:
                self._rebuild_timer.cancel()
            timer = threading.Timer(delay_seconds, self._run_debounced_rebuild)
            timer.daemon = True
            timer.name = "vocab-rebuild"
            self._rebuild_timer = timer
            timer.start()

    def _run_debounced_rebuild(self) -> None:
        if self._stop_event.is_set():
            return
        self.rebuild_now()

    def start_visual_hits_scan(
        self,
        is_indexer_busy: Any | None = None,
        only_missing: bool = True,
    ) -> None:
        """Run low-priority background visual-term hit check and store counts in visual_term_hits.

        When only_missing=True (startup default), skips terms already cached in visual_term_hits.
        """
        with self._lock:
            if self._stop_event.is_set():
                return
            if only_missing:
                terms = [
                    term
                    for term in self._visual_terms
                    if (" ".join(fold_for_match(t) for t in _extract_raw_tokens(term)))
                    and (" ".join(fold_for_match(t) for t in _extract_raw_tokens(term))) not in self._visual_hits
                ]
                if not terms:
                    logger.info("All %d visual terms already cached; skipping startup visual probe", len(self._visual_terms))
                    return
            else:
                terms = list(self._visual_terms)
            self._visual_run_gen += 1
            gen = self._visual_run_gen
            folder_sig = self._folder_sig

        t = threading.Thread(
            target=self._visual_hits_worker,
            args=(gen, folder_sig, terms, is_indexer_busy),
            daemon=True,
            name="visual-term-hits",
        )
        self._visual_thread = t
        t.start()

    def _visual_hits_worker(
        self,
        gen: int,
        folder_sig: str,
        terms: list[str],
        is_indexer_busy: Any | None,
    ) -> None:
        # Lazy import avoids circular dependency with app.search
        from app.search import run_search

        # Wait briefly for CLIP model and active scan to settle (low priority)
        waited = 0
        while not self._stop_event.is_set():
            with self._lock:
                if gen != self._visual_run_gen or folder_sig != self._folder_sig:
                    return
            busy = bool(is_indexer_busy()) if callable(is_indexer_busy) else False
            model_ready = self.embedder is not None and bool(self.embedder.is_loaded)
            if not busy and model_ready:
                break
            if waited >= 180:
                return
            time.sleep(1.0)
            waited += 1

        batch: list[tuple[str, int]] = []
        batch_size = 5
        rebuild_every = 25
        since_rebuild = 0
        for term in terms:
            if self._stop_event.is_set():
                return
            with self._lock:
                if gen != self._visual_run_gen or folder_sig != self._folder_sig:
                    return
            # Pause lightly if an indexing scan starts
            while callable(is_indexer_busy) and is_indexer_busy():
                if self._stop_event.is_set():
                    return
                with self._lock:
                    if gen != self._visual_run_gen or folder_sig != self._folder_sig:
                        return
                time.sleep(1.0)

            folded = " ".join(fold_for_match(t) for t in _extract_raw_tokens(term))
            if not folded:
                continue
            try:
                resp = run_search(
                    self.db,
                    self.embedder,
                    self.cfg,
                    term,
                    limit=1,
                    offset=0,
                    correct=False,
                )
                batch.append((folded, int(resp.total)))
            except Exception as exc:
                logger.debug("Visual hit probe failed for %r: %s", term, exc)

            if len(batch) >= batch_size:
                try:
                    with self._lock:
                        if gen != self._visual_run_gen or folder_sig != self._folder_sig:
                            return
                    self.db.upsert_visual_term_hits(folder_sig, batch)
                    with self._lock:
                        if gen == self._visual_run_gen and folder_sig == self._folder_sig:
                            for k, v in batch:
                                self._visual_hits[k] = v
                except Exception as exc:
                    logger.warning("Failed to persist visual_term_hits batch: %s", exc)
                since_rebuild += len(batch)
                batch.clear()
                if since_rebuild >= rebuild_every:
                    self.schedule_rebuild(delay_seconds=0.5)
                    since_rebuild = 0
                time.sleep(0.4)
            else:
                time.sleep(0.08)

        if batch and not self._stop_event.is_set():
            try:
                with self._lock:
                    if gen != self._visual_run_gen or folder_sig != self._folder_sig:
                        return
                self.db.upsert_visual_term_hits(folder_sig, batch)
                with self._lock:
                    if gen == self._visual_run_gen and folder_sig == self._folder_sig:
                        for k, v in batch:
                            self._visual_hits[k] = v
                self.schedule_rebuild(delay_seconds=0.25)
            except Exception as exc:
                logger.warning("Failed to persist final visual_term_hits batch: %s", exc)
        elif since_rebuild > 0 and not self._stop_event.is_set():
            self.schedule_rebuild(delay_seconds=0.25)

    def stop(self) -> None:
        self._stop_event.set()
        with self._lock:
            if self._rebuild_timer is not None:
                self._rebuild_timer.cancel()
                self._rebuild_timer = None

    def suggest(self, raw_query: str, limit: int = 10) -> list[dict[str, Any]]:
        """Return up to `limit` suggestions (library first, then visual, then fuzzy fill)."""
        clamped_limit = max(1, min(20, int(limit)))
        query_norm = " ".join(fold_for_match(t) for t in _extract_raw_tokens(raw_query))
        if not query_norm:
            return []

        snap = self.get_snapshot()
        exclude: set[str] = set()
        results: list[dict[str, Any]] = []

        # 1. Library matches (prefix first, then word-start)
        lib_matches = _match_prefix_and_word_start(
            query_norm,
            snap.entries,
            snap.sorted_folded,
            snap.sorted_indices,
            snap.sorted_words,
            snap.word_to_indices,
            "library",
            exclude,
            clamped_limit,
        )
        results.extend(lib_matches)

        # 2. Visual term matches (ranked below library phrases for the same prefix)
        if len(results) < clamped_limit and snap.visual_entries:
            vis_matches = _match_prefix_and_word_start(
                query_norm,
                snap.visual_entries,
                snap.visual_sorted_folded,
                snap.visual_sorted_indices,
                snap.visual_sorted_words,
                snap.visual_word_to_indices,
                "visual",
                exclude,
                clamped_limit - len(results),
            )
            results.extend(vis_matches)

        # 3. Fuzzy fill if prefix/word-start returned fewer than 3 suggestions
        if len(results) < 3:
            tokens = query_norm.split()
            probe_word = tokens[-1]
            if len(probe_word) >= 4:
                fuzzy_words = snap.spellchecker.suggest_fuzzy(probe_word, limit=6)
                prefix_head = " ".join(tokens[:-1])
                for cand_word, cand_count in fuzzy_words:
                    if len(results) >= clamped_limit:
                        break
                    # Prefer the highest-ranked library phrase starting with or containing the corrected word
                    best_phrase: str | None = None
                    best_count = cand_count
                    best_score = -1.0
                    phrase_query = f"{prefix_head} {cand_word}".strip() if prefix_head else cand_word

                    for idx in snap.word_to_indices.get(cand_word, ()):
                        entry = snap.entries[idx]
                        if entry.folded in exclude:
                            continue
                        if prefix_head and not entry.folded.startswith(phrase_query):
                            continue
                        score = entry.rank_score + (1000.0 if entry.folded.startswith(phrase_query) else 0.0)
                        if score > best_score:
                            best_score = score
                            best_phrase = entry.folded
                            best_count = entry.count

                    chosen = best_phrase or (phrase_query if not prefix_head else None)
                    if chosen and chosen not in exclude:
                        exclude.add(chosen)
                        results.append({"text": chosen, "type": "fuzzy", "count": int(best_count)})

        return results[:clamped_limit]
