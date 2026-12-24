"""FastAPI application for Pinterest_Search (127.0.0.1 only)."""

from __future__ import annotations

import logging
import os
import threading
import time
from contextlib import asynccontextmanager
from typing import Any

from fastapi import Body, FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware

from app import __version__
from app.auto_tagger import AutoTagger
from app.config import AppConfig, load_folders_from_mosaic_state
from app.db import Database
from app.embedder import ClipEmbedder, EmbedderProtocol
from app.indexer import Indexer
from app.search import ItemNotFoundError, run_related, run_search
from app.suggest import SuggestionManager

logger = logging.getLogger(__name__)
_TIMING_ENABLED = os.environ.get("MOSAIC_TIMING") == "1"


def _log_timing(t0: float, label: str) -> None:
    if _TIMING_ENABLED:
        print(f"[helper-timing +{(time.perf_counter() - t0) * 1000:.0f}ms] {label}", flush=True)


def create_app(
    cfg: AppConfig,
    db: Database | None = None,
    embedder: EmbedderProtocol | None = None,
    auto_scan: bool = True,
) -> FastAPI:
    """Create the FastAPI app with CORS restricted to localhost / 127.0.0.1."""
    database = db or Database(
        cfg.db_path,
        model_version=cfg.model_version,
        legacy_media_folders=cfg.legacy_media_folders,
        active_folders=cfg.media_folders,
    )
    clip_embedder = embedder or ClipEmbedder(cfg)
    auto_tagger = AutoTagger(cfg, clip_embedder)
    suggestions = SuggestionManager(cfg, database, clip_embedder)

    def _on_text_changed(rescan_visual: bool) -> None:
        suggestions.schedule_rebuild(delay_seconds=0.35)
        if rescan_visual and auto_scan:
            suggestions.start_visual_hits_scan(
                is_indexer_busy=lambda: indexer.is_indexing,
                only_missing=False,
            )

    indexer = Indexer(cfg, database, clip_embedder, on_text_changed=_on_text_changed, auto_tagger=auto_tagger)
    server_t0 = time.perf_counter()

    def _startup_worker() -> None:
        try:
            loaded = suggestions.load_cached_snapshot()
            if loaded:
                _log_timing(server_t0, "vocab cache hit")
            else:
                suggestions.rebuild_now()
                _log_timing(server_t0, "vocab rebuilt & cached")
        except Exception as exc:
            logger.error("Initial suggestion vocabulary build failed: %s", exc)
        # Integrity check runs off the critical startup path.
        try:
            if auto_scan and database.existed_on_open and not database.health_warning:
                ok, detail = database.check_integrity()
                if not ok:
                    msg = f"index.db integrity check failed ({detail}) at {cfg.db_path}."
                    logger.error(msg)
                    database.health_warning = msg
                _log_timing(server_t0, f"db integrity check ok={ok}")
        except Exception as exc:
            logger.debug("Background DB integrity check failed: %s", exc)
        try:
            if not clip_embedder.is_loaded and hasattr(clip_embedder, "load"):
                clip_embedder.load()
                _log_timing(server_t0, "CLIP model loaded (visual_ready=True)")
                # Notify clients so any empty warm-up search cache is invalidated automatically
                database.bump_sync_version()
        except Exception as exc:
            logger.error("Failed to load CLIP model at startup: %s", exc)
        if auto_scan:
            try:
                latest_folders = load_folders_from_mosaic_state(cfg.mosaic_state_path)
                if latest_folders is not None:
                    indexer.set_folders(latest_folders, trigger_sync=False)
                    suggestions.set_folders(latest_folders)
            except Exception as exc:
                logger.warning("Could not refresh folders from state.json at startup: %s", exc)
            try:
                indexer.run_incremental_scan(allow_bar=False)
                _log_timing(server_t0, "startup incremental scan finished")
            except Exception as exc:
                logger.error("Startup background scan failed: %s", exc)
            try:
                # Offline auto-tag backfill from already-stored CLIP embeddings (no re-embedding)
                added_tags = auto_tagger.backfill_missing_tags(database)
                if added_tags > 0:
                    database.refresh_vectors()
                    database.bump_sync_version()
                    suggestions.rebuild_now()
                    _log_timing(server_t0, f"auto-tag backfill done ({added_tags} tags)")
            except Exception as exc:
                logger.error("Auto-tag backfill failed: %s", exc)
            try:
                indexer.start_worker()
            except Exception as exc:
                logger.error("Failed to start background sync worker: %s", exc)
            try:
                # Only probe visual terms whose results are not already cached in index.db.
                suggestions.start_visual_hits_scan(
                    is_indexer_busy=lambda: indexer.is_indexing,
                    only_missing=True,
                )
            except Exception as exc:
                logger.error("Failed to start visual term hits scan: %s", exc)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        _log_timing(server_t0, "HTTP server accepting requests")
        if auto_scan or not clip_embedder.is_loaded:
            t = threading.Thread(target=_startup_worker, daemon=True, name="startup-worker")
            t.start()
        else:
            # In test mode (auto_scan=False), build vocab promptly in case /suggest is called directly
            suggestions.rebuild_now(persist=False)
        try:
            yield
        finally:
            suggestions.stop()
            indexer.stop()
            database.close()

    app = FastAPI(
        title="Pinterest_Search API",
        version=__version__,
        lifespan=lifespan,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origin_regex=r"^http://(localhost|127\.0\.0\.1)(:\d+)?$",
        allow_credentials=False,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["*"],
    )

    app.state.cfg = cfg
    app.state.db = database
    app.state.embedder = clip_embedder
    app.state.indexer = indexer
    app.state.suggestions = suggestions
    app.state.auto_tagger = auto_tagger

    @app.get("/health")
    def health() -> dict[str, Any]:
        loaded = bool(clip_embedder.is_loaded)
        payload: dict[str, Any] = {
            "ok": True,
            "version": __version__,
            "model_loaded": loaded,
            "visual_ready": loaded,
            "items": database.count_indexed(),
            "indexing": indexer.is_indexing,
            "sync_version": database.sync_version,
            "folders": len(indexer.get_folders_snapshot()),
        }
        if database.health_warning:
            payload["db_warning"] = database.health_warning
        return payload

    @app.get("/suggest")
    def suggest(
        q: str = Query(default="", max_length=100),
        limit: int = Query(default=10, ge=1, le=20),
    ) -> dict[str, Any]:
        items = suggestions.suggest(q, limit=limit)
        return {
            "query": q,
            "suggestions": items,
        }

    @app.get("/search")
    def search(
        q: str = Query(default=""),
        limit: int = Query(default=60, ge=1, le=200),
        offset: int = Query(default=0, ge=0),
        kind: str | None = Query(default=None),
        folder_path: str | None = Query(default=None),
        correct: int = Query(default=1, ge=0, le=1),
    ) -> dict[str, Any]:
        resp = run_search(
            database,
            clip_embedder,
            cfg,
            q,
            limit=limit,
            offset=offset,
            kind=kind,
            folder_path=folder_path,
            correct=bool(correct),
            spellchecker=suggestions.get_spellchecker(),
        )
        return {
            "query": resp.query,
            "total": resp.total,
            "results": resp.results,
            "visual_ready": bool(clip_embedder.is_loaded),
            "original_query": resp.original_query,
            "corrected_query": resp.corrected_query,
            "correction_applied": resp.correction_applied,
            "did_you_mean": resp.did_you_mean,
        }

    @app.get("/related")
    def related(
        rel_path: str = Query(default=""),
        folder_path: str | None = Query(default=None),
        limit: int = Query(default=40, ge=1, le=200),
        offset: int = Query(default=0, ge=0),
        kind: str | None = Query(default=None),
    ) -> dict[str, Any]:
        try:
            resp = run_related(
                database,
                rel_path,
                limit=limit,
                offset=offset,
                kind=kind,
                folder_path=folder_path,
            )
        except ItemNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        return {
            "rel_path": resp.rel_path,
            "total": resp.total,
            "results": resp.results,
        }

    @app.post("/folders")
    def update_folders(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
        raw = payload.get("folders") if isinstance(payload, dict) else None
        if not isinstance(raw, list):
            raise HTTPException(status_code=400, detail="Expected 'folders' list")
        folder_list = [str(entry) for entry in raw if isinstance(entry, str) and entry.strip()]
        active = indexer.set_folders(folder_list)
        suggestions.set_folders(active)
        # Immediately rebuild in-memory suggestions so removed folders vanish right away
        try:
            suggestions.rebuild_now()
        except Exception as exc:
            logger.debug("Immediate suggestion rebuild after folder change failed: %s", exc)
        if auto_scan:
            suggestions.start_visual_hits_scan(
                is_indexer_busy=lambda: indexer.is_indexing,
                only_missing=True,
            )
        return {
            "ok": True,
            "folders": active,
            "items": database.count_indexed(),
            "sync_version": database.sync_version,
        }

    @app.post("/sync")
    def trigger_sync() -> dict[str, Any]:
        indexer.request_sync(immediate=False)
        return {"queued": True, "status": indexer.get_status()}

    @app.post("/scan")
    def trigger_scan() -> dict[str, Any]:
        started = indexer.start_background_scan()
        return {"started": started, "status": indexer.get_status()}

    @app.get("/status")
    def status() -> dict[str, Any]:
        return indexer.get_status()

    @app.post("/pause")
    def pause() -> dict[str, Any]:
        indexer.pause()
        return {"ok": True, "status": indexer.get_status()}

    @app.post("/resume")
    def resume() -> dict[str, Any]:
        indexer.resume()
        return {"ok": True, "status": indexer.get_status()}

    return app
