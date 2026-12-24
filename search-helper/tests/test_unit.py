"""Fast unit and integration tests using a deterministic FakeEmbedder (no network or CLIP download)."""

from __future__ import annotations

import json
import os
import time
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.config import AppConfig
from app.db import Database
from app.embedder import l2_normalize
from app.indexer import Indexer
from app.scanner import read_json_metadata, scan_media_folders
from app.search import ItemNotFoundError, run_related, run_search
from app.server import create_app
from app.text_index import fold_for_match, normalize_text, parse_query, score_text_match


class FakeEmbedder:
    """Deterministic lightweight embedder for fast unit tests."""

    def __init__(self, dim: int = 16) -> None:
        self.dim = dim
        self.is_loaded = True
        self.image_calls = 0
        self.video_calls = 0

    def _vec_for_keyword(self, label: str) -> np.ndarray:
        vec = np.zeros(self.dim, dtype=np.float32)
        low = label.lower()
        if "car" in low:
            vec[0] = 1.0
        elif "dress" in low or "white" in low:
            vec[1] = 1.0
        elif "sunset" in low:
            vec[2] = 1.0
        else:
            # Put unrelated/nonsense queries on orthogonal tail dimensions with low base
            h = sum(ord(c) for c in low) % (self.dim - 4)
            vec[4 + h] = 1.0
        return l2_normalize(vec)

    def encode_images(self, images: list[Image.Image], batch_size: int = 8) -> np.ndarray:
        self.image_calls += len(images)
        out = []
        for img in images:
            # Use average RGB channel brightness to map synthetic test images deterministically
            arr = np.asarray(img, dtype=np.float32)
            mean_rgb = arr.mean(axis=(0, 1))
            vec = np.zeros(self.dim, dtype=np.float32)
            if mean_rgb[0] > 200 and mean_rgb[1] < 80:  # red -> car
                vec[0] = 1.0
            elif mean_rgb.mean() > 235:  # white -> white dress
                vec[1] = 1.0
            else:
                vec[3] = 1.0
            out.append(l2_normalize(vec))
        return np.vstack(out).astype(np.float32)

    def encode_video(self, path: Path, num_frames: int = 3) -> np.ndarray:
        self.video_calls += 1
        vec = np.zeros(self.dim, dtype=np.float32)
        vec[2] = 1.0
        return l2_normalize(vec)

    def encode_text_query(self, query: str) -> np.ndarray:
        return self._vec_for_keyword(query)


def _make_image(path: Path, rgb: tuple[int, int, int]) -> None:
    img = Image.new("RGB", (32, 32), color=rgb)
    img.save(path)


def test_progress_for_already_indexed_folder(tmp_path: Path, monkeypatch):
    media_dir = tmp_path / "media"
    media_dir.mkdir()
    _make_image(media_dir / "one.jpg", (255, 0, 0))
    cfg = AppConfig(media_folders=[str(media_dir)], db_path=tmp_path / "progress.db",
                    file_ready_wait_seconds=0.01)
    db = Database(cfg.db_path)
    indexer = Indexer(cfg, db, FakeEmbedder())
    monkeypatch.setattr(indexer, "request_sync", lambda immediate=False: None)
    try:
        indexer.run_incremental_scan(allow_bar=False)
        assert not indexer.get_status()["bar_active"]
        assert not indexer.get_status()["bar_complete"]
        indexer.start_background_scan()
        assert indexer.get_status()["bar_active"]
        indexer.run_incremental_scan()
        status = indexer.get_status()
        assert status["bar_complete"]
        assert status["bar_done"] == status["bar_total"] == 1
    finally:
        db.close()


def test_text_normalization_and_query_parsing():
    assert normalize_text("  ＳＵＮＳＥＴ  ") == "SUNSET"
    assert fold_for_match("José Café") == "jose cafe"

    q1 = parse_query('"Red Carpet" arrivals in 2024')
    assert q1.phrases == ("red carpet",)
    assert "arrivals" in q1.terms
    assert "in" not in q1.terms  # stopword dropped
    assert '"red carpet"' in q1.fts_query
    assert '"arrivals"*' in q1.fts_query

    # Unsafe FTS5 characters/operators must be safely quoted
    q2 = parse_query('NOT (foo:bar) "unclosed')
    assert q2.fts_query != ""
    assert "unclosed" in q2.all_tokens


def test_text_scoring_bonuses():
    parsed = parse_query("Marina Keller")
    fields_full = ("Marina Keller", "", "", "Quick saves", "")
    fields_partial = ("Marina Brooks", "", "", "Quick saves", "")
    fields_phrase = ("Studio Marina Keller Look", "", "", "", "")

    s_full = score_text_match(parsed, -2.5, fields_full)
    s_partial = score_text_match(parsed, -2.5, fields_partial)
    s_phrase = score_text_match(parsed, -2.5, fields_phrase)

    assert 0.0 < s_partial < s_full <= 1.0
    assert s_phrase >= s_full


def test_scanner_multifile_fallback_and_bad_json(tmp_path: Path):
    _make_image(tmp_path / "100_1.jpg", (255, 255, 255))
    _make_image(tmp_path / "100_2.jpg", (255, 255, 255))
    _make_image(tmp_path / "200.jpg", (255, 0, 0))

    (tmp_path / "100.json").write_text(json.dumps({"id": "100", "title": "Base Pin"}), encoding="utf-8")
    (tmp_path / "100_2.json").write_text(json.dumps({"id": "100", "title": "Slide Two"}), encoding="utf-8")
    (tmp_path / "200.json").write_text("{broken json", encoding="utf-8")

    scanned = {sf.rel_path: sf for sf in scan_media_folders([str(tmp_path)])}
    assert scanned["100_1.jpg"].json_path == tmp_path / "100.json"
    assert scanned["100_2.jpg"].json_path == tmp_path / "100_2.json"

    m1, e1 = read_json_metadata(scanned["100_1.jpg"].json_path, "100")
    assert e1 is None and m1 is not None and m1.title == "Base Pin"

    m2, e2 = read_json_metadata(scanned["200.jpg"].json_path, "200")
    assert m2 is None and e2 is not None


def test_incremental_scan_and_hybrid_search(tmp_path: Path):
    media_dir = tmp_path / "media"
    media_dir.mkdir()
    db_path = tmp_path / "test.db"

    _make_image(media_dir / "111.jpg", (255, 0, 0))  # red -> fake car vector
    _make_image(media_dir / "222.jpg", (255, 255, 255))  # white -> fake white dress vector
    _make_image(media_dir / "333.jpg", (10, 100, 50))  # green -> unrelated visual
    (media_dir / "333.json").write_text(
        json.dumps({"id": "333", "title": "Julian Brooks Portrait", "board": "Portraits"}),
        encoding="utf-8",
    )
    (media_dir / "bad.jpg").write_bytes(b"not-a-valid-image")

    cfg = AppConfig(
        media_folders=[str(media_dir)],
        db_path=db_path,
        commit_interval=2,
        clip_min_similarity=0.5,
        clip_relative_cutoff=0.15,
        text_weight=0.65,
        clip_weight=0.35,
    )
    db = Database(db_path)
    embedder = FakeEmbedder()
    indexer = Indexer(cfg, db, embedder)

    # First scan: 3 valid + 1 corrupt
    c1 = indexer.run_incremental_scan()
    assert c1["new"] == 3
    assert c1["errors"] == 1
    assert embedder.image_calls == 3

    # Second scan: 0 changes (corrupt file is skipped because mtime didn't change)
    c2 = indexer.run_incremental_scan()
    assert c2 == {
        "new": 0, "changed": 0, "reused": 0, "reactivated": 0,
        "text_only": 0, "removed": 0, "skipped": 4, "errors": 0,
    }
    assert embedder.image_calls == 3

    # Add JSON for 222.jpg -> text-only update, must NOT re-embed!
    (media_dir / "222.json").write_text(
        json.dumps({"id": "222", "title": "White Dress Look"}),
        encoding="utf-8",
    )
    c3 = indexer.run_incremental_scan()
    assert c3["text_only"] == 1
    assert c3["new"] == 0 and c3["changed"] == 0
    assert embedder.image_calls == 3  # no new embedding call

    # Prefix search: "broo" matches "Brooks"
    res_broo = run_search(db, embedder, cfg, "broo")
    assert res_broo.total == 1
    assert res_broo.results[0]["rel_path"] == "333.jpg"
    assert res_broo.results[0]["match"] == "text"

    # Visual-only search: "car" matches 111.jpg visually
    res_car = run_search(db, embedder, cfg, "car")
    assert res_car.total == 1
    assert res_car.results[0]["rel_path"] == "111.jpg"
    assert res_car.results[0]["match"] == "visual"

    # Hybrid ("both") search: "white dress" matches 222.jpg via text + visual
    res_dress = run_search(db, embedder, cfg, "white dress")
    assert res_dress.total == 1
    assert res_dress.results[0]["rel_path"] == "222.jpg"
    assert res_dress.results[0]["match"] == "both"

    # Nonsense query returns empty list
    res_none = run_search(db, embedder, cfg, "zxqvblargf")
    assert res_none.total == 0
    assert res_none.results == []

    # Delete 111.jpg -> removed on next scan
    (media_dir / "111.jpg").unlink()
    c4 = indexer.run_incremental_scan()
    assert c4["removed"] == 1
    assert run_search(db, embedder, cfg, "car").total == 0

    db.close()


def test_api_endpoints_and_cors(tmp_path: Path):
    media_dir = tmp_path / "media"
    media_dir.mkdir()
    _make_image(media_dir / "10.jpg", (255, 0, 0))
    (media_dir / "10.json").write_text(json.dumps({"id": "10", "title": "Red Car"}), encoding="utf-8")

    cfg = AppConfig(media_folders=[str(media_dir)], db_path=tmp_path / "api.db", clip_min_similarity=0.5)
    db = Database(cfg.db_path)
    embedder = FakeEmbedder()
    app = create_app(cfg, db=db, embedder=embedder, auto_scan=False)

    with TestClient(app) as client:
        app.state.indexer.run_incremental_scan()

        h = client.get("/health", headers={"Origin": "http://localhost:5173"})
        assert h.status_code == 200
        assert h.headers.get("access-control-allow-origin") == "http://localhost:5173"
        data = h.json()
        assert data["ok"] is True
        assert data["items"] == 1
        assert data["model_loaded"] is True

        # Disallowed origin should not get ACAO header
        bad_cors = client.get("/health", headers={"Origin": "http://example.com"})
        assert "access-control-allow-origin" not in bad_cors.headers

        s = client.get("/search", params={"q": "car", "limit": 10, "offset": 0})
        assert s.status_code == 200
        s_json = s.json()
        assert s_json["total"] == 1
        assert s_json["results"][0]["match"] == "both"
        assert s_json["results"][0]["rel_path"] == "10.jpg"

        st = client.get("/status")
        assert st.status_code == 200
        assert "phase" in st.json()

        p = client.post("/pause")
        assert p.status_code == 200 and p.json()["ok"] is True
        r = client.post("/resume")
        assert r.status_code == 200 and r.json()["ok"] is True


def test_related_endpoint_ranking_filters_and_errors(tmp_path: Path):
    media_dir = tmp_path / "media"
    media_dir.mkdir()
    # Two red images sharing a rare name, one white image with same rare word, three unrelated images
    _make_image(media_dir / "a.jpg", (255, 0, 0))
    _make_image(media_dir / "b.jpg", (255, 0, 0))
    _make_image(media_dir / "c.jpg", (255, 255, 255))
    _make_image(media_dir / "d.jpg", (255, 255, 255))
    _make_image(media_dir / "e.jpg", (10, 100, 50))
    _make_image(media_dir / "f.jpg", (10, 50, 100))
    (media_dir / "bad.jpg").write_bytes(b"corrupt")

    (media_dir / "a.json").write_text(
        json.dumps({"id": "1", "title": "Clara Holloway", "board": "Quick saves", "search_text": "Clara Holloway | Quick saves"}),
        encoding="utf-8",
    )
    (media_dir / "b.json").write_text(
        json.dumps({"id": "2", "title": "Clara Holloway", "board": "Quick saves", "search_text": "Clara Holloway | Quick saves"}),
        encoding="utf-8",
    )
    (media_dir / "c.json").write_text(
        json.dumps({"id": "3", "title": "Beach Sunset", "board": "Quick saves", "search_text": "Quick saves"}),
        encoding="utf-8",
    )
    (media_dir / "d.json").write_text(
        json.dumps({"id": "4", "title": "Random Photo", "board": "Quick saves", "search_text": "Quick saves"}),
        encoding="utf-8",
    )
    (media_dir / "e.json").write_text(
        json.dumps({"id": "6", "title": "Mountain Trail", "board": "Quick saves", "search_text": "Quick saves"}),
        encoding="utf-8",
    )
    (media_dir / "f.json").write_text(
        json.dumps({"id": "7", "title": "City Lights", "board": "Quick saves", "search_text": "Quick saves"}),
        encoding="utf-8",
    )
    (media_dir / "bad.json").write_text(
        json.dumps({"id": "5", "title": "Clara Portrait", "board": "Quick saves"}),
        encoding="utf-8",
    )

    cfg = AppConfig(media_folders=[str(media_dir)], db_path=tmp_path / "rel.db")
    db = Database(cfg.db_path)
    embedder = FakeEmbedder()
    app = create_app(cfg, db=db, embedder=embedder, auto_scan=False)

    with TestClient(app) as client:
        app.state.indexer.run_incremental_scan()

        # Unknown path rejected with 404
        missing = client.get("/related", params={"rel_path": "../secret.jpg"})
        assert missing.status_code == 404

        # Related for a.jpg excludes self and ranks b.jpg (both visual + text) first
        resp = client.get("/related", params={"rel_path": "a.jpg", "limit": 2, "offset": 0})
        assert resp.status_code == 200
        body = resp.json()
        assert body["rel_path"] == "a.jpg"
        assert body["total"] == 1
        paths_p1 = [r["rel_path"] for r in body["results"]]
        assert "a.jpg" not in paths_p1
        assert paths_p1[0] == "b.jpg"
        assert body["results"][0]["match"] == "both"

        # Second page has no duplicates
        resp2 = client.get("/related", params={"rel_path": "a.jpg", "limit": 2, "offset": 2})
        assert resp2.status_code == 200
        paths_p2 = [r["rel_path"] for r in resp2.json()["results"]]
        assert set(paths_p1).isdisjoint(paths_p2)

        # kind=video returns 0 items cleanly
        vid = client.get("/related", params={"rel_path": "a.jpg", "kind": "video"})
        assert vid.status_code == 200
        assert vid.json()["total"] == 0
        assert vid.json()["results"] == []

        # Item with status='error' and no embedding falls back to text-only
        bad_empty = client.get("/related", params={"rel_path": "bad.jpg"})
        assert bad_empty.status_code == 200
        assert bad_empty.json()["total"] == 0

        # If an unembedded item has text metadata, it returns text-only matches
        db._get_conn().execute(
            "UPDATE items SET title = 'Clara Portrait' WHERE rel_path = 'bad.jpg'"
        )
        db._get_conn().commit()
        db.refresh_vectors()
        bad_resp = client.get("/related", params={"rel_path": "bad.jpg"})
        assert bad_resp.status_code == 200
        bad_body = bad_resp.json()
        assert bad_body["total"] == 2
        assert all(r["match"] == "text" for r in bad_body["results"])

        # Direct run_related raises ItemNotFoundError on unknown path
        with pytest.raises(ItemNotFoundError):
            run_related(db, "does-not-exist.jpg")
