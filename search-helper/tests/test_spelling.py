"""Shared spelling test cases + /suggest & /search correction API tests."""

from __future__ import annotations

import json
from pathlib import Path

from fastapi.testclient import TestClient
from PIL import Image

from app.config import AppConfig
from app.db import Database, build_folder_signature
from app.server import create_app
from app.spellcheck import SpellChecker, load_common_english_words
from app.suggest import SuggestionManager
from test_unit import FakeEmbedder

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
TEST_CASES_PATH = REPO_ROOT / "src" / "data" / "spelling_test_cases.json"
COMMON_ENGLISH_PATH = REPO_ROOT / "src" / "data" / "common_english.json"


def _load_shared_fixture() -> tuple[SpellChecker, list[dict]]:
    data = json.loads(TEST_CASES_PATH.read_text(encoding="utf-8"))
    general = load_common_english_words(COMMON_ENGLISH_PATH)
    checker = SpellChecker(
        library_counts=data["library_counts"],
        visual_words=data["visual_words"],
        general_words=general,
    )
    return checker, data["cases"]


def test_shared_spelling_cases():
    checker, cases = _load_shared_fixture()
    for case in cases:
        actual = checker.correct_query(case["input"])
        assert actual == case["expected"], (
            f"Case {case['name']!r}: input={case['input']!r} expected={case['expected']!r} got={actual!r}"
        )


def test_suggest_endpoint_and_search_correction(tmp_path: Path):
    media_dir = tmp_path / "media"
    media_dir.mkdir()

    def _img(name: str, rgb: tuple[int, int, int]) -> None:
        Image.new("RGB", (24, 24), color=rgb).save(media_dir / name)

    _img("1.jpg", (255, 255, 255))
    _img("2.jpg", (255, 0, 0))
    _img("3.jpg", (20, 40, 200))

    (media_dir / "1.json").write_text(
        json.dumps({"id": "1", "title": "Elena Vance", "board": "Favorites"}),
        encoding="utf-8",
    )
    (media_dir / "2.json").write_text(
        json.dumps({"id": "2", "title": "Tessa Brooks Red Scarf", "board": "Outfits"}),
        encoding="utf-8",
    )
    (media_dir / "3.json").write_text(
        json.dumps({"id": "3", "title": "A very long descriptive sentence about fashion photography in the city"}),
        encoding="utf-8",
    )

    cfg = AppConfig(media_folders=[str(media_dir)], db_path=tmp_path / "sug.db")
    db = Database(cfg.db_path)

    # Insert a cached visual term hit (additive table)
    db.upsert_visual_term_hits(build_folder_signature(cfg.media_folders), [("avalanche", 3), ("white dress", 5)])

    app = create_app(cfg, db=db, embedder=FakeEmbedder(), auto_scan=False)
    with TestClient(app) as client:
        app.state.indexer.run_incremental_scan()
        app.state.suggestions.rebuild_now()

        # Prefix match ranks first
        r = client.get("/suggest", params={"q": "el", "limit": 10})
        assert r.status_code == 200
        body = r.json()
        assert body["query"] == "el"
        texts = [item["text"] for item in body["suggestions"]]
        assert "elena vance" in texts
        assert texts.index("elena vance") == 0

        # Word-start match: "bro" matches "tessa brooks"
        r_bro = client.get("/suggest", params={"q": "bro", "limit": 10})
        assert r_bro.status_code == 200
        bro_texts = [item["text"] for item in r_bro.json()["suggestions"]]
        assert any("brooks" in t for t in bro_texts)

        # Fuzzy fill when < 3 matches: "elnea" suggests "elena vance" marked fuzzy
        r_fuz = client.get("/suggest", params={"q": "elnea", "limit": 10})
        assert r_fuz.status_code == 200
        fuz = r_fuz.json()["suggestions"]
        assert any(item["type"] == "fuzzy" and "elena" in item["text"] for item in fuz)

        # Limit / max length validation
        assert client.get("/suggest", params={"q": "a", "limit": 25}).status_code == 422
        assert client.get("/suggest", params={"q": "a" * 101}).status_code == 422

        # Search auto-correction on typo "elnea"
        s_corr = client.get("/search", params={"q": "elnea", "correct": 1})
        assert s_corr.status_code == 200
        sc = s_corr.json()
        assert sc["original_query"] == "elnea"
        assert sc["corrected_query"] == "elena"
        assert sc["correction_applied"] is True
        assert sc["total"] == 1

        # Search with correct=0 skips auto-correction and returns did_you_mean
        s_raw = client.get("/search", params={"q": "elnea", "correct": 0})
        assert s_raw.status_code == 200
        sr = s_raw.json()
        assert sr["correction_applied"] is False
        assert sr["corrected_query"] is None
        assert sr["did_you_mean"] == "elena"
        assert sr["total"] == 0

        # Nonsense query stays unchanged with no correction
        s_none = client.get("/search", params={"q": "zxqvblargf"})
        assert s_none.status_code == 200
        sn = s_none.json()
        assert sn["correction_applied"] is False
        assert sn["did_you_mean"] is None
        assert sn["total"] == 0
