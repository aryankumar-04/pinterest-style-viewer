"""Pure-Python SymSpell-style spelling corrector with exact parity to the viewer TS module."""

from __future__ import annotations

import json
import re
from collections import defaultdict
from pathlib import Path
from typing import Iterable

from app.text_index import fold_for_match

# Priority tiers: library words always outrank visual terms, which outrank general English words.
TIER_GENERAL = 0
TIER_VISUAL = 1
TIER_LIBRARY = 2

_ALPHA_RE = re.compile(r"^[a-z]+$")
_SEGMENT_RE = re.compile(r'"[^"]*"|[^\s"]+')
_TOKEN_EDGE_RE = re.compile(r"^([^A-Za-z0-9À-ÖØ-öø-ÿ]*)([A-Za-z0-9À-ÖØ-öø-ÿ]+)([^A-Za-z0-9À-ÖØ-öø-ÿ]*)$")

_MAX_INDEXED_DELETE_LEN = 24


def max_edit_distance_for(word: str) -> int:
    """1 edit for 4-6 letter words, 2 edits for 7+ letter words, 0 otherwise."""
    n = len(word)
    if n < 4:
        return 0
    if n <= 6:
        return 1
    return 2


def osa_distance(a: str, b: str, max_dist: int) -> int:
    """Optimal String Alignment distance (adjacent swap counts as 1), bounded by max_dist."""
    if a == b:
        return 0
    la = len(a)
    lb = len(b)
    if abs(la - lb) > max_dist:
        return max_dist + 1
    if la == 0:
        return lb
    if lb == 0:
        return la

    # Rolling 3 rows for low memory allocation
    prev2 = [0] * (lb + 1)
    prev1 = list(range(lb + 1))
    curr = [0] * (lb + 1)

    for i in range(1, la + 1):
        curr[0] = i
        row_min = i
        ca = a[i - 1]
        for j in range(1, lb + 1):
            cb = b[j - 1]
            cost = 0 if ca == cb else 1
            val = min(
                prev1[j] + 1,       # deletion
                curr[j - 1] + 1,    # insertion
                prev1[j - 1] + cost,  # substitution
            )
            if i > 1 and j > 1 and ca == b[j - 2] and a[i - 2] == cb:
                swap_val = prev2[j - 2] + 1
                if swap_val < val:
                    val = swap_val
            curr[j] = val
            if val < row_min:
                row_min = val
        if row_min > max_dist:
            return max_dist + 1
        prev2, prev1, curr = prev1, curr, prev2

    return prev1[lb]


def _generate_deletes(tail: str, max_dist: int) -> set[str]:
    """Generate all strings obtained by deleting 1..max_dist chars from tail."""
    deletes: set[str] = set()
    if max_dist <= 0 or not tail:
        return deletes
    frontier = {tail}
    for _ in range(max_dist):
        next_frontier: set[str] = set()
        for item in frontier:
            if len(item) <= 1:
                continue
            for idx in range(len(item)):
                deleted = item[:idx] + item[idx + 1 :]
                if deleted not in deletes:
                    deletes.add(deleted)
                    next_frontier.add(deleted)
        frontier = next_frontier
        if not frontier:
            break
    return deletes


def load_common_english_words(path: Path | None) -> list[str]:
    """Load the shared general English word list JSON (empty list if unavailable)."""
    if path is None or not path.exists():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        words = data.get("words") if isinstance(data, dict) else data
        if not isinstance(words, list):
            return []
        return [
            w
            for w in (fold_for_match(str(x)) for x in words)
            if len(w) >= 4 and _ALPHA_RE.match(w)
        ]
    except Exception:
        return []


class SpellChecker:
    """Lightweight SymSpell delete-index spellchecker with first-letter preservation."""

    def __init__(
        self,
        library_counts: dict[str, int],
        visual_words: Iterable[str] = (),
        general_words: Iterable[str] = (),
    ) -> None:
        # vocab[word] = (tier, count)
        self.vocab: dict[str, tuple[int, int]] = {}
        # Deletes indexed by first letter -> deleted suffix -> list of candidate words
        self._deletes: dict[str, dict[str, list[str]]] = defaultdict(lambda: defaultdict(list))

        for raw in general_words:
            w = fold_for_match(raw)
            if len(w) >= 2 and _ALPHA_RE.match(w):
                self._add_vocab_entry(w, TIER_GENERAL, 1)

        for raw in visual_words:
            w = fold_for_match(raw)
            if len(w) >= 2 and _ALPHA_RE.match(w):
                self._add_vocab_entry(w, TIER_VISUAL, 1)

        for raw, count in library_counts.items():
            w = fold_for_match(raw)
            if len(w) >= 2 and _ALPHA_RE.match(w):
                self._add_vocab_entry(w, TIER_LIBRARY, max(1, int(count)))

        # Build delete index only for words with length >= 4 (keeping first letter fixed).
        for word in self.vocab.keys():
            n = len(word)
            if n < 4 or n > _MAX_INDEXED_DELETE_LEN:
                continue
            first = word[0]
            tail = word[1:]
            max_d = max_edit_distance_for(word)
            bucket = self._deletes[first]
            # Include exact tail itself so deleting from query matches shorter/equal candidates
            bucket[tail].append(word)
            for deleted in _generate_deletes(tail, max_d):
                bucket[deleted].append(word)

    def _add_vocab_entry(self, word: str, tier: int, count: int) -> None:
        prev = self.vocab.get(word)
        if prev is None:
            self.vocab[word] = (tier, count)
            return
        prev_tier, prev_count = prev
        if tier > prev_tier:
            self.vocab[word] = (tier, count)
        elif tier == prev_tier and count > prev_count:
            self.vocab[word] = (tier, count)

    def _collect_candidates(self, word: str, max_dist: int, min_tier: int = TIER_GENERAL) -> list[tuple[int, int, int, str]]:
        """Return candidate tuples (dist, -tier, -count, cand) sorted best-first."""
        first = word[0]
        bucket = self._deletes.get(first)
        if not bucket:
            return []

        tail = word[1:]
        probe_keys = {tail}
        if max_dist > 0:
            probe_keys.update(_generate_deletes(tail, max_dist))

        seen: set[str] = set()
        scored: list[tuple[int, int, int, str]] = []
        wlen = len(word)

        for key in probe_keys:
            cand_list = bucket.get(key)
            if not cand_list:
                continue
            for cand in cand_list:
                if cand in seen or cand == word:
                    continue
                seen.add(cand)
                if abs(len(cand) - wlen) > max_dist:
                    continue
                tier, count = self.vocab[cand]
                if tier < min_tier:
                    continue
                dist = osa_distance(word, cand, max_dist)
                if dist <= max_dist:
                    scored.append((dist, -tier, -count, cand))

        scored.sort()
        return scored

    def correct_word(self, raw_word: str) -> str | None:
        """Return best spelling correction for a single word, or None if unchanged."""
        word = fold_for_match(raw_word)
        if len(word) < 4 or not _ALPHA_RE.match(word):
            return None
        if word in self.vocab:
            return None

        max_dist = max_edit_distance_for(word)
        # Only propose candidates that are searchable in the library or visual terms.
        # General English words remain in self.vocab so ordinary words are never "fixed"
        # into unrelated library words, without causing false fixes like "brad" -> "bead".
        candidates = self._collect_candidates(word, max_dist, min_tier=TIER_VISUAL)
        if candidates:
            return candidates[0][3]

        return self.split_word(word)

    def split_word(self, word: str) -> str | None:
        """Fix one missing space (e.g. 'whitedress' -> 'white dress') when safe."""
        n = len(word)
        if n < 6 or not _ALPHA_RE.match(word) or word in self.vocab:
            return None

        best: tuple[int, int, str, str] | None = None
        for i in range(3, n - 2):
            left = word[:i]
            right = word[i:]
            l_info = self.vocab.get(left)
            r_info = self.vocab.get(right)
            if l_info is None or r_info is None:
                continue
            l_tier, l_count = l_info
            r_tier, r_count = r_info
            # Require both halves to be searchable library/visual words
            if l_tier < TIER_VISUAL or r_tier < TIER_VISUAL:
                continue
            rank = (-(l_tier + r_tier), -(l_count + r_count), left, right)
            if best is None or rank < best:
                best = rank

        if best is None:
            return None
        return f"{best[2]} {best[3]}"

    def suggest_fuzzy(self, raw_word: str, limit: int = 5) -> list[tuple[str, int]]:
        """Return fuzzy vocabulary matches (library/visual only) for autocomplete fill."""
        word = fold_for_match(raw_word)
        if len(word) < 4 or not _ALPHA_RE.match(word):
            return []
        max_dist = max_edit_distance_for(word)
        candidates = self._collect_candidates(word, max_dist, min_tier=TIER_VISUAL)
        out: list[tuple[str, int]] = []
        for _dist, _neg_tier, neg_count, cand in candidates[: max(1, limit)]:
            out.append((cand, -neg_count))
        return out

    def correct_query(self, raw_query: str) -> str | None:
        """Correct each eligible word in a query while preserving quoted phrases and numbers.

        Returns the corrected query string if any change was made, otherwise None.
        """
        if not raw_query or not raw_query.strip():
            return None

        segments = _SEGMENT_RE.findall(raw_query.strip())
        if not segments:
            return None

        # Step 1: check extra-space joins for adjacent unquoted alpha words (e.g. "sun set" -> "sunset")
        merged_segments: list[str] = []
        changed = False
        i = 0
        while i < len(segments):
            seg = segments[i]
            if (
                i + 1 < len(segments)
                and not seg.startswith('"')
                and not segments[i + 1].startswith('"')
            ):
                m1 = _TOKEN_EDGE_RE.match(seg)
                m2 = _TOKEN_EDGE_RE.match(segments[i + 1])
                if m1 and m2 and not m1.group(3) and not m2.group(1):
                    w1 = fold_for_match(m1.group(2))
                    w2 = fold_for_match(m2.group(2))
                    if _ALPHA_RE.match(w1) and _ALPHA_RE.match(w2):
                        joined = w1 + w2
                        j_info = self.vocab.get(joined)
                        w1_known = w1 in self.vocab
                        w2_known = w2 in self.vocab
                        if (
                            j_info is not None
                            and j_info[0] >= TIER_VISUAL
                            and (not w1_known or not w2_known)
                        ):
                            merged_segments.append(f"{m1.group(1)}{joined}{m2.group(3)}")
                            changed = True
                            i += 2
                            continue
            merged_segments.append(seg)
            i += 1

        # Step 2: correct each eligible unquoted word independently
        out_segments: list[str] = []
        for seg in merged_segments:
            if seg.startswith('"') and seg.endswith('"') and len(seg) >= 2:
                out_segments.append(seg)
                continue
            m = _TOKEN_EDGE_RE.match(seg)
            if not m:
                out_segments.append(seg)
                continue
            prefix, core, suffix = m.group(1), m.group(2), m.group(3)
            folded = fold_for_match(core)
            if len(folded) < 4 or not _ALPHA_RE.match(folded):
                out_segments.append(seg)
                continue
            fixed = self.correct_word(folded)
            if fixed is not None and fixed != folded:
                out_segments.append(f"{prefix}{fixed}{suffix}")
                changed = True
            else:
                out_segments.append(seg)

        if not changed:
            return None
        return " ".join(out_segments)
