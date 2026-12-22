"""Text normalization, FTS5 query building, and text match scoring."""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass

# Common English stopwords omitted from unquoted FTS5 queries so phrases like
# "girl in red dress" don't match every caption containing "in" or "on".
STOPWORDS = frozenset(
    {
        "a",
        "an",
        "and",
        "are",
        "as",
        "at",
        "be",
        "by",
        "for",
        "from",
        "has",
        "in",
        "is",
        "it",
        "of",
        "on",
        "or",
        "that",
        "the",
        "to",
        "was",
        "were",
        "with",
    }
)

_QUOTED_RE = re.compile(r'"([^"]+)"')
_WORD_RE = re.compile(r"[0-9A-Za-zÀ-ÖØ-öø-ÿ\u0100-\u024F\u0400-\u04FF\u0900-\u097F_]+")
_SPLIT_PUNCT_RE = re.compile(r"[_\-./\\()\[\]{},;:!?\s]+")
_CAMEL_1_RE = re.compile(r"([a-z0-9])([A-Z])")
_CAMEL_2_RE = re.compile(r"([A-Z]+)([A-Z][a-z])")
_TSHIRT_RE = re.compile(r"\bt[\s\-]*shirts?\b", re.IGNORECASE)
_KEYBOARD_WALKS = ("asdf", "sdfg", "dfgh", "fghj", "ghjk", "hjkl", "qwer", "wert", "erty", "rtyu", "tyui", "yuio", "uiop", "zxcv", "xcvb", "cvbn", "vbnm")
_CONSONANT_RUN_RE = re.compile(r"[bcdfghjklmnpqrstvwxz]{5,}")
_VOWELS = frozenset("aeiouy")


def canonicalize_synonyms(text: str | None) -> str:
    """Normalize equivalent compound spellings so 'tshirt', 't-shirt', 't shirt' match identically."""
    if not text:
        return ""
    def _rep(match: re.Match[str]) -> str:
        raw = match.group(0).lower()
        return "tshirts" if raw.endswith("s") else "tshirt"
    return _TSHIRT_RE.sub(_rep, str(text))


def split_identifier_tokens(text: str | None) -> list[str]:
    """Split text on spaces, '_', '-', punctuation, and camelCase; drop pure-digit tokens."""
    if not text:
        return []
    # Split camelCase before folding case
    norm = normalize_text(text)
    spaced = _CAMEL_2_RE.sub(r"\1 \2", _CAMEL_1_RE.sub(r"\1 \2", norm))
    spaced = canonicalize_synonyms(spaced)
    parts = _SPLIT_PUNCT_RE.split(spaced)
    out: list[str] = []
    for part in parts:
        if not part:
            continue
        folded = fold_for_match(part)
        for tok in _WORD_RE.findall(folded):
            for sub in tok.split("_"):
                if not sub or sub.isdigit():
                    continue
                if len(sub) >= 2:
                    out.append(sub)
    return out


def extract_path_search_text(folder_path: str | None, rel_path: str | None) -> str:
    """Build searchable filename + folder-name text (excluding extension and pure-digit pin IDs)."""
    segments: list[str] = []
    if folder_path:
        clean_folder = str(folder_path).replace("\\", "/").rstrip("/")
        root_name = clean_folder.rsplit("/", 1)[-1]
        if root_name and not root_name.isdigit():
            segments.append(root_name)
    if rel_path:
        clean_rel = str(rel_path).replace("\\", "/").lstrip("./")
        if "/" in clean_rel:
            parent_dir, file_name = clean_rel.rsplit("/", 1)
            for part in parent_dir.split("/"):
                if part and not part.isdigit():
                    segments.append(part)
        else:
            file_name = clean_rel
        if "." in file_name:
            stem = file_name.rsplit(".", 1)[0]
        else:
            stem = file_name
        if stem and not stem.isdigit():
            segments.append(stem)

    if not segments:
        return ""
    tokens = split_identifier_tokens(" ".join(segments))
    # Preserve order while deduplicating exact repeats so FTS stays concise
    return " ".join(dict.fromkeys(tokens))


def looks_like_gibberish(query: str | None, known_vocab: dict | None = None) -> bool:
    """Return True if a query looks like keyboard-mash / random nonsense rather than a real word."""
    if not query:
        return False
    tokens = [t for t in _extract_tokens(canonicalize_synonyms(query)) if t not in STOPWORDS]
    if not tokens:
        return False
    for tok in tokens:
        if len(tok) < 5:
            continue
        if known_vocab and tok in known_vocab:
            continue
        # Mixed letters + long digit sequence (e.g., xkcd998877)
        if any(ch.isalpha() for ch in tok) and sum(ch.isdigit() for ch in tok) >= 4:
            return True
        if not tok.isascii() or not tok.isalpha():
            continue
        if any(walk in tok for walk in _KEYBOARD_WALKS):
            return True
        if _CONSONANT_RUN_RE.search(tok):
            return True
        vowel_count = sum(1 for ch in tok if ch in _VOWELS)
        if (vowel_count / len(tok)) < 0.2:
            return True
    return False


@dataclass(frozen=True)
class ParsedQuery:
    raw: str
    cleaned_plain: str
    phrases: tuple[str, ...]
    terms: tuple[str, ...]
    all_tokens: tuple[str, ...]
    fts_query: str


def normalize_text(text: str | None) -> str:
    """NFKC-normalize text (turns fullwidth ASCII into standard ASCII) and strip edges."""
    if not text:
        return ""
    return unicodedata.normalize("NFKC", str(text)).strip()


def fold_for_match(text: str | None) -> str:
    """Lowercase and strip diacritics for Python-side bonus comparisons."""
    norm = normalize_text(text).lower()
    decomposed = unicodedata.normalize("NFKD", norm)
    return "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")


# Additional low-signal words ignored when computing item-to-item related text overlap.
RELATED_STOPWORDS = STOPWORDS | frozenset(
    {
        "about",
        "after",
        "all",
        "also",
        "and",
        "any",
        "because",
        "been",
        "before",
        "being",
        "between",
        "both",
        "but",
        "can",
        "com",
        "could",
        "credit",
        "credits",
        "did",
        "does",
        "doing",
        "done",
        "each",
        "even",
        "every",
        "get",
        "getting",
        "got",
        "had",
        "have",
        "having",
        "her",
        "here",
        "hers",
        "him",
        "his",
        "how",
        "http",
        "https",
        "image",
        "images",
        "into",
        "its",
        "just",
        "like",
        "may",
        "more",
        "most",
        "new",
        "not",
        "now",
        "off",
        "one",
        "only",
        "other",
        "our",
        "out",
        "over",
        "own",
        "photo",
        "photos",
        "pic",
        "pics",
        "pin",
        "pins",
        "pinterest",
        "quick",
        "save",
        "saved",
        "saves",
        "see",
        "she",
        "should",
        "some",
        "such",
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
        "under",
        "very",
        "via",
        "video",
        "videos",
        "want",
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
        "yours",
    }
)


def extract_related_tokens(
    title: str,
    description: str,
    alt_text: str,
    board: str,
    search_text: str,
) -> frozenset[str]:
    """Return meaningful 3+ char lowercase ASCII-folded tokens for related-item matching."""
    combined = " ".join(p for p in (title, description, alt_text, board, search_text) if p)
    if not combined:
        return frozenset()
    tokens = _extract_tokens(combined)
    return frozenset(
        t for t in tokens if len(t) >= 3 and t not in RELATED_STOPWORDS and not t.isdigit()
    )


def extract_source_keys(search_text: str, board: str = "") -> frozenset[str]:
    """Extract normalized non-boilerplate source/search segments split on '|'."""
    if not search_text:
        return frozenset()
    board_folded = " ".join(_extract_tokens(board)) if board else ""
    keys: set[str] = set()
    for part in str(search_text).split("|"):
        norm = " ".join(_extract_tokens(part))
        if not norm or len(norm) < 3:
            continue
        if norm in {"saved pins", "quick saves", "pin", "pins"} or norm == board_folded:
            continue
        keys.add(norm)
    return frozenset(keys)


def _extract_tokens(text: str) -> list[str]:
    return [t for t in _WORD_RE.findall(fold_for_match(text)) if t]


def parse_query(raw_query: str | None) -> ParsedQuery:
    """Parse raw user query into quoted phrases, prefix terms, and safe FTS5 query."""
    raw = normalize_text(raw_query)
    if not raw:
        return ParsedQuery(
            raw="",
            cleaned_plain="",
            phrases=(),
            terms=(),
            all_tokens=(),
            fts_query="",
        )

    canon_raw = canonicalize_synonyms(raw)

    phrases: list[str] = []
    for m in _QUOTED_RE.finditer(canon_raw):
        phrase_tokens = _extract_tokens(m.group(1))
        if phrase_tokens:
            phrases.append(" ".join(phrase_tokens))

    remainder = _QUOTED_RE.sub(" ", canon_raw)
    raw_terms = _extract_tokens(remainder)

    # Drop stopwords only if at least one meaningful term or phrase remains
    filtered_terms = [t for t in raw_terms if t not in STOPWORDS]
    if not filtered_terms and not phrases:
        filtered_terms = raw_terms

    # Deduplicate while preserving order
    terms = tuple(dict.fromkeys(filtered_terms))
    phrases_t = tuple(dict.fromkeys(phrases))

    all_tokens_list: list[str] = []
    for p in phrases_t:
        all_tokens_list.extend(p.split())
    all_tokens_list.extend(terms)
    all_tokens = tuple(dict.fromkeys(all_tokens_list))

    # Build FTS5 MATCH expression safely (all tokens quoted so FTS operators cannot trigger syntax errors)
    fts_parts: list[str] = []
    for p in phrases_t:
        fts_parts.append(f'"{p}"')
    for t in terms:
        if len(t) >= 2:
            fts_parts.append(f'"{t}"*')
        else:
            fts_parts.append(f'"{t}"')

    # Use OR between parts so hybrid queries like "Golden Valley white dress"
    # still retrieve text hits on "Golden Valley" while "all words match" boosts full matches.
    # If there is only a single quoted phrase, it naturally requires that exact phrase.
    fts_query = " OR ".join(fts_parts)

    # Plain string for CLIP encoding (canonicalized so tshirt/t-shirt/t shirt embed identically)
    cleaned_plain = " ".join(canon_raw.replace('"', " ").split())

    return ParsedQuery(
        raw=raw,
        cleaned_plain=cleaned_plain,
        phrases=phrases_t,
        terms=terms,
        all_tokens=all_tokens,
        fts_query=fts_query,
    )


def score_text_match(
    parsed: ParsedQuery,
    bm25_raw: float,
    fields_text: tuple[str, ...],
) -> float:
    """Compute a normalized text relevance score in (0, 1] for an FTS5 hit.

    SQLite FTS5 bm25() returns negative numbers where more negative = better match.
    We combine BM25 strength, token coverage (with prefix support), all-words bonus,
    and exact-phrase bonus.
    """
    if not parsed.fts_query:
        return 0.0

    combined = " ".join(fold_for_match(canonicalize_synonyms(f)) for f in fields_text if f)
    if not combined:
        return 0.0

    # BM25 magnitude: typically ~0.5 to ~15.0; map smoothly into [0.15, 0.50]
    bm25_mag = max(0.0, -float(bm25_raw))
    bm25_part = 0.15 + 0.35 * (bm25_mag / (bm25_mag + 3.0))

    # Token coverage (prefix match on word boundaries in folded text)
    words_in_doc = set(_WORD_RE.findall(combined))
    total_tokens = len(parsed.all_tokens)
    matched_tokens = 0
    for tok in parsed.all_tokens:
        if len(tok) >= 2:
            if any(w.startswith(tok) for w in words_in_doc):
                matched_tokens += 1
        elif tok in words_in_doc:
            matched_tokens += 1

    coverage = (matched_tokens / total_tokens) if total_tokens > 0 else 0.0
    coverage_part = 0.25 * coverage

    # All-words bonus
    all_words_bonus = 0.15 if (total_tokens > 1 and matched_tokens == total_tokens) else 0.0

    # Exact phrase bonus (either explicit quoted phrase or full multi-word query)
    phrase_bonus = 0.0
    if parsed.phrases:
        if all(p in combined for p in parsed.phrases):
            phrase_bonus = 0.20
    elif total_tokens > 1:
        plain_folded = " ".join(_extract_tokens(parsed.cleaned_plain))
        if plain_folded and plain_folded in combined:
            phrase_bonus = 0.15

    # Exact title match bonus (if title matches the query closely)
    title_folded = fold_for_match(canonicalize_synonyms(fields_text[0])) if fields_text else ""
    if title_folded and parsed.cleaned_plain and fold_for_match(parsed.cleaned_plain) in title_folded:
        phrase_bonus = max(phrase_bonus, 0.20)

    return min(1.0, round(bm25_part + coverage_part + all_words_bonus + phrase_bonus, 6))
