"""Offline-capable CLIP ViT-B/32 embedder and video frame extractor."""

from __future__ import annotations

import logging
import os
import threading
import time
from pathlib import Path
from typing import TYPE_CHECKING, Protocol

import numpy as np
import psutil

from app.config import AppConfig

if TYPE_CHECKING:
    from PIL import Image

logger = logging.getLogger(__name__)

MODEL_NAME = "clip-ViT-B-32"


class EmbedderProtocol(Protocol):
    """Minimal embedder interface (allows fake embedders in fast unit tests)."""

    @property
    def is_loaded(self) -> bool: ...

    def encode_images(self, images: list[Image.Image], batch_size: int = 8) -> np.ndarray: ...

    def encode_video(self, path: Path, num_frames: int = 3) -> np.ndarray: ...

    def encode_text_query(self, query: str) -> np.ndarray: ...


def l2_normalize(vectors: np.ndarray) -> np.ndarray:
    """L2-normalize a 1D or 2D float32 numpy array safely."""
    arr = np.asarray(vectors, dtype=np.float32)
    if arr.ndim == 1:
        norm = float(np.linalg.norm(arr))
        return arr / max(norm, 1e-12)
    norms = np.linalg.norm(arr, axis=1, keepdims=True)
    return arr / np.maximum(norms, 1e-12)


def set_gentle_process_priority() -> None:
    """Lower process priority so indexing stays gentle on the laptop."""
    try:
        proc = psutil.Process(os.getpid())
        if os.name == "nt":
            proc.nice(psutil.BELOW_NORMAL_PRIORITY_CLASS)
        else:
            proc.nice(10)
    except Exception as exc:
        logger.debug("Could not lower process priority: %s", exc)


def load_rgb_image(path: Path) -> Image.Image:
    """Open an image file, apply EXIF orientation, and convert to an in-memory RGB PIL Image."""
    from PIL import Image, ImageOps

    with Image.open(path) as img:
        transposed = ImageOps.exif_transpose(img)
        rgb = transposed.convert("RGB")
        rgb.load()
        return rgb


def extract_video_frames(path: Path, num_frames: int = 3) -> list[Image.Image]:
    """Sample frames evenly (~20%, 50%, 80% for 3 frames) from a video using OpenCV."""
    import cv2
    from PIL import Image

    cap = cv2.VideoCapture(str(path))
    if not cap.isOpened():
        cap.release()
        raise ValueError(f"Could not open video: {path.name}")

    frames: list[Image.Image] = []
    try:
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        if num_frames <= 1:
            fractions = [0.5]
        elif num_frames == 3:
            fractions = [0.2, 0.5, 0.8]
        else:
            fractions = [0.2 + 0.6 * i / (num_frames - 1) for i in range(num_frames)]

        if total_frames > 0:
            for frac in fractions:
                target_idx = min(max(0, int(total_frames * frac)), total_frames - 1)
                cap.set(cv2.CAP_PROP_POS_FRAMES, target_idx)
                ok, bgr = cap.read()
                if ok and bgr is not None and bgr.size > 0:
                    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
                    frames.append(Image.fromarray(rgb))

        # Fallback: sequential read if container lacked frame count metadata or seeks failed
        if not frames:
            cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
            read_samples: list[Image.Image] = []
            for idx in range(60):
                ok, bgr = cap.read()
                if not ok or bgr is None or bgr.size == 0:
                    break
                if idx % 15 == 0:
                    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
                    read_samples.append(Image.fromarray(rgb))
                if len(read_samples) >= num_frames:
                    break
            frames = read_samples
    finally:
        cap.release()

    if not frames:
        raise ValueError(f"No readable frames in video: {path.name}")
    return frames


class ClipEmbedder:
    """Thread-safe CLIP ViT-B/32 embedder with strict offline loading once cached."""

    def __init__(self, cfg: AppConfig) -> None:
        self.cfg = cfg
        self._model = None
        self._lock = threading.RLock()
        self._search_waiters_lock = threading.Lock()
        self._search_waiters = 0

    def _yield_to_search(self) -> None:
        """Let queued search queries acquire the model lock ahead of background indexing."""
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            with self._search_waiters_lock:
                if self._search_waiters <= 0:
                    return
            time.sleep(0.015)

    @property
    def is_loaded(self) -> bool:
        return self._model is not None

    @staticmethod
    def _is_cached_locally(model_dir: Path) -> bool:
        return (model_dir / "modules.json").exists()

    def load(self) -> None:
        """Load CLIP from models/ offline if present; otherwise download once and save."""
        with self._lock:
            if self._model is not None:
                return

            import torch

            threads = self.cfg.resolved_cpu_threads()
            torch.set_num_threads(threads)
            try:
                torch.set_num_interop_threads(min(2, threads))
            except RuntimeError:
                pass

            set_gentle_process_priority()

            model_dir = self.cfg.model_local_dir
            if self._is_cached_locally(model_dir):
                # Strict offline mode: make zero network calls
                os.environ["HF_HUB_OFFLINE"] = "1"
                os.environ["TRANSFORMERS_OFFLINE"] = "1"
                from sentence_transformers import SentenceTransformer

                logger.info("Loading CLIP model offline from %s (threads=%d)", model_dir, threads)
                self._model = SentenceTransformer(
                    str(model_dir),
                    device="cpu",
                    local_files_only=True,
                )
                return

            # Not cached yet: download once and save into models/clip-ViT-B-32
            logger.info("Model not found in %s; downloading %s once...", model_dir, MODEL_NAME)
            model_dir.parent.mkdir(parents=True, exist_ok=True)
            try:
                from sentence_transformers import SentenceTransformer

                model = SentenceTransformer(MODEL_NAME, device="cpu")
                model.save(str(model_dir))
                # Re-enable offline flags for the rest of the process lifetime
                os.environ["HF_HUB_OFFLINE"] = "1"
                os.environ["TRANSFORMERS_OFFLINE"] = "1"
                self._model = model
                logger.info("Saved CLIP model to %s", model_dir)
            except Exception as exc:
                raise RuntimeError(
                    f"CLIP model '{MODEL_NAME}' is not cached in '{model_dir}', "
                    f"and downloading it failed (check your internet connection): {exc}"
                ) from exc

    def _ensure_loaded(self):
        if self._model is None:
            self.load()
        return self._model

    def encode_images(self, images: list[Image.Image], batch_size: int = 8) -> np.ndarray:
        if not images:
            return np.empty((0, 512), dtype=np.float32)
        model = self._ensure_loaded()
        self._yield_to_search()
        with self._lock:
            vecs = model.encode(
                images,
                batch_size=batch_size,
                convert_to_numpy=True,
                normalize_embeddings=True,
                show_progress_bar=False,
            )
        return l2_normalize(vecs)

    def encode_video(self, path: Path, num_frames: int = 3) -> np.ndarray:
        frames = extract_video_frames(path, num_frames=num_frames)
        self._yield_to_search()
        frame_vecs = self.encode_images(frames, batch_size=len(frames))
        avg = np.mean(frame_vecs, axis=0)
        return l2_normalize(avg)

    def encode_texts_batch(self, texts: list[str], batch_size: int = 64) -> np.ndarray:
        """Encode a list of text prompts into L2-normalized float32 embeddings."""
        if not texts:
            return np.empty((0, 512), dtype=np.float32)
        model = self._ensure_loaded()
        with self._lock:
            vecs = model.encode(
                texts,
                batch_size=max(1, batch_size),
                convert_to_numpy=True,
                normalize_embeddings=True,
                show_progress_bar=False,
            )
        return l2_normalize(vecs)

    def encode_text_query(self, query: str) -> np.ndarray:
        model = self._ensure_loaded()
        cleaned = " ".join(str(query).strip().split())
        word_count = len(cleaned.split())
        if word_count <= 3:
            prompts = [
                cleaned,
                f"a photo of a {cleaned}",
                f"a picture of a {cleaned}",
                f"a photo of {cleaned}",
            ]
        else:
            prompts = [
                cleaned,
                f"a photo of {cleaned}",
                f"a picture of {cleaned}",
            ]
        with self._search_waiters_lock:
            self._search_waiters += 1
        try:
            with self._lock:
                vecs = model.encode(
                    prompts,
                    batch_size=len(prompts),
                    convert_to_numpy=True,
                    normalize_embeddings=True,
                    show_progress_bar=False,
                )
        finally:
            with self._search_waiters_lock:
                self._search_waiters = max(0, self._search_waiters - 1)
        avg = np.mean(np.asarray(vecs, dtype=np.float32), axis=0)
        return l2_normalize(avg)
