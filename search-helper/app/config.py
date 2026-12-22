"""Configuration loading and path resolution for Pinterest_Search."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

BASE_DIR = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG_PATH = BASE_DIR / "config.json"
DEFAULT_MODEL_VERSION = "clip-ViT-B-32"


def get_mosaic_state_path() -> Path:
    """Resolve Mosaic's shared state.json path (matches server/store.mjs)."""
    data_dir = os.environ.get("MOSAIC_DATA_DIR")
    if data_dir and data_dir.strip():
        return Path(data_dir.strip()) / "state.json"
    app_data = os.environ.get("APPDATA")
    if app_data and app_data.strip():
        return Path(app_data.strip()) / "Mosaic" / "state.json"
    return Path.home() / "AppData" / "Roaming" / "Mosaic" / "state.json"


def normalize_folder_str(raw: str | Path) -> str:
    """Normalize a disk folder path consistently across Windows and POSIX."""
    resolved = str(Path(raw).expanduser().resolve())
    if len(resolved) > 3:
        resolved = resolved.rstrip("\\/")
    return resolved


def load_folders_from_mosaic_state(state_path: Path | None = None) -> list[str] | None:
    """Read the authoritative folder list from Mosaic's state.json.

    Returns None if state.json does not exist or cannot be parsed.
    Returns a list (possibly empty) if state.json exists and is valid.
    """
    target = state_path or get_mosaic_state_path()
    if not target.exists():
        return None
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    raw_folders = data.get("folders")
    if not isinstance(raw_folders, list):
        return None
    out: list[str] = []
    seen: set[str] = set()
    for entry in raw_folders:
        raw_path = (
            entry
            if isinstance(entry, str)
            else entry.get("path")
            if isinstance(entry, dict)
            else None
        )
        if not isinstance(raw_path, str) or not raw_path.strip():
            continue
        cleaned = normalize_folder_str(raw_path.strip())
        key = cleaned.lower() if os.name == "nt" else cleaned
        if key in seen:
            continue
        seen.add(key)
        out.append(cleaned)
    return out


@dataclass
class AppConfig:
    media_folders: list[str] = field(default_factory=list)
    host: str = "127.0.0.1"
    port: int = 8765
    cpu_threads: int | str = "auto"
    batch_size: int = 8
    video_frames: int = 3
    clip_min_similarity: float = 0.262
    clip_unknown_min_similarity: float = 0.30
    clip_relative_cutoff: float = 0.05
    auto_tag_min_score: float = 0.268
    auto_tag_max_per_item: int = 8
    related_sim_floor: float = 0.40
    related_fallback_floor: float = 0.20
    text_weight: float = 0.65
    clip_weight: float = 0.35

    # Runtime paths (always inside BASE_DIR)
    base_dir: Path = BASE_DIR
    db_path: Path = field(default_factory=lambda: BASE_DIR / "index.db")
    models_dir: Path = field(default_factory=lambda: BASE_DIR / "models")
    logs_dir: Path = field(default_factory=lambda: BASE_DIR / "logs")
    visual_terms_path: Path = field(default_factory=lambda: BASE_DIR.parent / "src" / "data" / "visual_terms.json")
    common_english_path: Path = field(default_factory=lambda: BASE_DIR.parent / "src" / "data" / "common_english.json")
    mosaic_state_path: Path = field(default_factory=get_mosaic_state_path)
    legacy_media_folders: list[str] = field(default_factory=list)
    model_version: str = DEFAULT_MODEL_VERSION
    commit_interval: int = 12
    log_interval: int = 25
    sync_debounce_seconds: float = 0.8
    fallback_poll_seconds: float = 30.0
    file_ready_wait_seconds: float = 0.35
    file_ready_retries: int = 4

    def resolved_cpu_threads(self) -> int:
        """Return thread count; 'auto' uses half of logical CPU cores."""
        total_cores = os.cpu_count() or 4
        if isinstance(self.cpu_threads, str) and self.cpu_threads.strip().lower() == "auto":
            return max(1, total_cores // 2)
        try:
            n = int(self.cpu_threads)
            return max(1, min(n, total_cores))
        except (TypeError, ValueError):
            return max(1, total_cores // 2)

    @property
    def model_local_dir(self) -> Path:
        return self.models_dir / "clip-ViT-B-32"


def _resolve_path(raw: str | Path, base_dir: Path) -> Path:
    """Resolve a path relative to base_dir (the config file's folder), never cwd."""
    p = Path(raw).expanduser()
    if p.is_absolute():
        return p.resolve()
    return (base_dir / p).resolve()


def load_config(
    config_path: Path | None = None,
    db_path: Path | None = None,
    media_folders: list[str] | None = None,
) -> AppConfig:
    """Load config.json if present and resolve all paths relative to config's folder."""
    path = Path(config_path).resolve() if config_path is not None else DEFAULT_CONFIG_PATH.resolve()
    config_base_dir = path.parent
    raw: dict[str, Any] = {}
    if path.exists():
        with path.open("r", encoding="utf-8") as f:
            data = json.load(f)
            if isinstance(data, dict):
                raw = data

    raw_media = raw["media_folders"] if isinstance(raw.get("media_folders"), list) else []
    legacy_media = [normalize_folder_str(_resolve_path(entry, config_base_dir)) for entry in raw_media if entry]
    mosaic_state_path = get_mosaic_state_path()
    state_folders = load_folders_from_mosaic_state(mosaic_state_path)
    resolved_media = state_folders if state_folders is not None else list(legacy_media)

    resolved_models = (
        _resolve_path(raw["models_dir"], config_base_dir)
        if raw.get("models_dir")
        else (config_base_dir / "models").resolve()
    )
    resolved_logs = (
        _resolve_path(raw["logs_dir"], config_base_dir)
        if raw.get("logs_dir")
        else (config_base_dir / "logs").resolve()
    )
    resolved_db = (
        _resolve_path(db_path, config_base_dir)
        if db_path is not None
        else _resolve_path(raw["db_path"], config_base_dir)
        if raw.get("db_path")
        else (config_base_dir / "index.db").resolve()
    )
    resolved_visual_terms = (
        _resolve_path(raw["visual_terms_path"], config_base_dir)
        if raw.get("visual_terms_path")
        else (config_base_dir.parent / "src" / "data" / "visual_terms.json").resolve()
    )
    resolved_common_english = (
        _resolve_path(raw["common_english_path"], config_base_dir)
        if raw.get("common_english_path")
        else (config_base_dir.parent / "src" / "data" / "common_english.json").resolve()
    )

    cfg = AppConfig(
        media_folders=resolved_media,
        host=str(raw.get("host", "127.0.0.1")),
        port=int(raw.get("port", 8765)),
        cpu_threads=raw.get("cpu_threads", "auto"),
        batch_size=max(1, int(raw.get("batch_size", 8))),
        video_frames=max(1, int(raw.get("video_frames", 3))),
        clip_min_similarity=float(raw.get("clip_min_similarity", 0.262)),
        clip_unknown_min_similarity=float(raw.get("clip_unknown_min_similarity", 0.30)),
        clip_relative_cutoff=float(raw.get("clip_relative_cutoff", 0.05)),
        auto_tag_min_score=float(raw.get("auto_tag_min_score", 0.268)),
        auto_tag_max_per_item=max(1, int(raw.get("auto_tag_max_per_item", 8))),
        related_sim_floor=float(raw.get("related_sim_floor", 0.40)),
        related_fallback_floor=float(raw.get("related_fallback_floor", 0.20)),
        text_weight=float(raw.get("text_weight", 0.65)),
        clip_weight=float(raw.get("clip_weight", 0.35)),
        base_dir=config_base_dir,
        db_path=resolved_db,
        models_dir=resolved_models,
        logs_dir=resolved_logs,
        visual_terms_path=resolved_visual_terms,
        common_english_path=resolved_common_english,
        mosaic_state_path=mosaic_state_path,
        legacy_media_folders=legacy_media,
        model_version=str(raw.get("model_version", DEFAULT_MODEL_VERSION)),
    )

    if media_folders is not None:
        cfg.media_folders = [normalize_folder_str(_resolve_path(entry, config_base_dir)) for entry in media_folders if entry]

    return cfg
