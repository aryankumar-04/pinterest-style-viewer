# Mosaic Search Helper (`search-helper`)

Offline hybrid (text + visual CLIP) search helper bundled inside the **Mosaic** viewer project (`search-helper/`).

Normally you don't need to launch this separately — running `npm run dev` (or `start.bat`) in the viewer root starts both the helper and the viewer automatically. You can still run it standalone from inside `search-helper/` with `python run.py` or `start.bat`.

## Features
- **Hybrid Search**: Combines SQLite FTS5 full-text search (accent-insensitive, case-insensitive, prefix matching, quoted phrases) with CLIP ViT-B/32 visual embeddings.
- **100% Offline After Setup**: Downloads `clip-ViT-B-32` once into `models/clip-ViT-B-32/`, then loads strictly offline (`HF_HUB_OFFLINE=1`, `local_files_only=True`).
- **Incremental Scanning**: Tracks `(rel_path, size, mtime, json_mtime)` and commits every 50 items.
  - New media -> embed + insert
  - Changed media -> re-embed
  - New or edited JSON -> updates text & FTS5 only (no re-embedding)
  - Deleted media -> removes row
  - Unchanged -> skipped
- **Laptop-Friendly**: Uses half of logical CPU cores (`cpu_threads: "auto"`), `BELOW_NORMAL` process priority, small batches (`8`), and sampled video frames (`3` frames at 20%, 50%, 80%).
- **Strict Read-Only Media Access**: Never writes, renames, moves, or deletes anything inside your media folders, and never serves raw media files over HTTP.

> **Note on Searching for People by Name**
> CLIP ViT-B/32 is weak at recognizing specific individuals by face alone. Queries with people's names rely primarily on the pin's JSON text metadata (`title`, `description`, `alt_text`, `board`, `search_text`).

## Setup

### Quick Start (With Viewer)
From the repository root, run:
```powershell
npm run dev
```
or double-click the viewer's `start.bat`. On first launch it automatically creates `search-helper\.venv`, installs `requirements.txt`, and starts the helper on `http://127.0.0.1:8765`.

### Standalone Start
Double-click `search-helper\start.bat` (or run `python run.py` inside `search-helper\`). On first launch it will:
1. Create `.venv`
2. Install PyTorch (CPU) and pinned dependencies from `requirements.txt`
3. Start the FastAPI server on `http://127.0.0.1:8765`

### Manual Setup
```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install torch --index-url https://download.pytorch.org/whl/cpu
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

## Run Modes
```powershell
# Start server + automatic background incremental scan
.\.venv\Scripts\python.exe run.py

# Index 20 sample files into index_test.db and run sample searches
.\.venv\Scripts\python.exe run.py --test 20

# Index the full library first, then keep the server running
.\.venv\Scripts\python.exe run.py --index

# Rebuild index.db from scratch (prompts for confirmation)
.\.venv\Scripts\python.exe run.py --rebuild
```

## Configuration (`config.json`)
| Key | Default | Description |
| --- | --- | --- |
| `media_folders` | `[]` | Read-only folders fallback (folders are normally managed from Mosaic and read from `%APPDATA%\Mosaic\state.json`) |
| `host` | `"127.0.0.1"` | Bind host (loopback only) |
| `port` | `8765` | HTTP port |
| `cpu_threads` | `"auto"` | `"auto"` = half of logical CPU cores (e.g., 4 on an 8-core CPU), or integer |
| `batch_size` | `8` | CLIP image batch size |
| `video_frames` | `3` | Frames sampled per video (~20%, 50%, 80%) |
| `clip_min_similarity` | `0.265` | Minimum CLIP cosine similarity for visual matches |
| `clip_relative_cutoff` | `0.05` | Drop visual-only matches below `(top_sim - cutoff)` |
| `text_weight` | `0.65` | Weight for FTS5 text score in final ranking |
| `clip_weight` | `0.35` | Weight for normalized CLIP score in final ranking |
| `visual_terms_path` | `../src/data/visual_terms.json` | Path to the curated visual terms JSON shared with the viewer |
| `common_english_path` | `../src/data/common_english.json` | Path to the shared general English word list JSON used by spellcheck |

## API Contract (for the Viewer Frontend)
CORS allows `http://localhost:*` and `http://127.0.0.1:*` only.

- **`GET /health`**
  ```json
  {
    "ok": true,
    "version": "0.1.0",
    "model_loaded": true,
    "items": 2401,
    "indexing": false
  }
  ```

- **`GET /suggest?q=<prefix>&limit=10`**
  - `q`: up to `100` characters, `limit`: `1..20` (default `10`).
  - Returns plain suggestion strings only (never file paths), ordered by: library prefix matches, library word-start matches, visual term matches (only terms confirmed to have `> 0` hits in `visual_term_hits`), and fuzzy fallback matches when fewer than 3 prefix/word-start rows are found.
  ```json
  {
    "query": "su",
    "suggestions": [
      { "text": "sunset beach", "type": "library", "count": 42 },
      { "text": "white dress", "type": "visual", "count": 19 },
      { "text": "sunset", "type": "fuzzy", "count": 42 }
    ]
  }
  ```
  `type` is `"library"`, `"visual"`, or `"fuzzy"`.

- **`GET /search?q=<query>&limit=60&offset=0&correct=1`**
  - `limit`: `1..200` (default `60`), `offset`: `>= 0` (default `0`), `correct`: `1` (default) or `0` to skip auto-correction.
  - Returns paths relative to the media folder only (`rel_path`).
  ```json
  {
    "query": "white dress",
    "total": 12,
    "results": [
      {
        "rel_path": "123456.jpg",
        "file_name": "123456.jpg",
        "kind": "image",
        "pin_id": "123456",
        "title": "Summer White Dress",
        "score": 0.6842,
        "match": "both"
      }
    ],
    "original_query": "white dress",
    "corrected_query": null,
    "correction_applied": false,
    "did_you_mean": null
  }
  ```
  `match` is `"text"`, `"visual"`, or `"both"`. Returns `results: []` when nothing passes thresholds.
  - If `correct=1`, the original query has **no text matches**, and spelling correction produces a candidate with hits, the helper runs the corrected query and sets `correction_applied: true`, `corrected_query`, and `did_you_mean`.
  - If `correct=0` (or neither query has hits), original results are returned with `correction_applied: false` and `did_you_mean` populated when a valid correction exists.

## Visual Terms & Spelling Rules
- **Curated visual terms**: Stored once in `src/data/visual_terms.json` (~484 terms: colors, color + clothing combos, clothing, cars, scenes, poses, aesthetics). The helper reads it from `visual_terms_path` in `config.json` (with a small built-in fallback list) and probes hit counts in the background at low priority, saving them in the additive `visual_term_hits` table (never altering `items`). Only terms with `count > 0` are suggested.
- **Spelling correction**: Pure-Python SymSpell delete index (`app/spellcheck.py`) mirrored identically in TypeScript (`src/utils/spelling.ts`), backed by the shared `src/data/common_english.json` word list and tested by the shared `src/data/spelling_test_cases.json` fixture (`pytest tests/test_spelling.py` and `node scripts/test-spelling.mjs`):
  - Only unquoted alphabetic words of 4+ letters are corrected; quoted phrases, numbers, and known words (library, visual, or general English) are never changed.
  - Max edit distance: `1` for 4–6 letter words, `2` for 7+ letter words; adjacent swaps count as `1` (OSA distance); candidates must keep the **same first letter**.
  - Only searchable library/visual words are proposed as corrections (general English words protect ordinary words from wrong fixes without causing unrelated dictionary replacements). Tie-break: smallest edit distance, then library > visual, then highest count.
  - Also supports one missing space (`"whitedress"` -> `"white dress"`) and one extra space (`"sun set"` -> `"sunset"`) when both/joined words are known library/visual terms.

- **`GET /related?rel_path=<path>&limit=40&offset=0&kind=all|image|video`**
  - Returns related items for an indexed `rel_path` using the in-memory CLIP embedding matrix (cosine similarity, calibrated for image-to-image range `0.55..0.95`) combined with IDF-weighted rare-word overlap across `title`, `description`, `alt_text`, `board`, and `search_text` (plus a small bonus for shared non-generic source segments).
  - Current weights: `0.65` visual + `0.35` text, `0.10` source bonus.
  - Excludes the item itself, deduplicates results, uses a stable `(-score, rel_path)` ordering for offset pagination, and never invokes the CLIP model or blocks on indexing.
  - If an item exists in the index without an embedding (e.g. `status = 'error'`), falls back to text-only matching.
  - Rejects unknown or arbitrary paths with HTTP `404`.
  ```json
  {
    "rel_path": "123456.jpg",
    "total": 2442,
    "results": [
      {
        "rel_path": "654321.jpg",
        "file_name": "654321.jpg",
        "kind": "image",
        "pin_id": "654321",
        "title": "Related Pin",
        "score": 0.7209,
        "match": "both"
      }
    ]
  }
  ```

- **`POST /scan`** — Starts an incremental scan in the background and returns immediately:
  ```json
  {
    "started": true,
    "status": {
      "phase": "scanning",
      "done": 0,
      "total": 0,
      "errors": 0,
      "files_per_sec": 0.0,
      "eta_seconds": null
    }
  }
  ```

- **`GET /status`** — Returns live indexing progress:
  ```json
  {
    "phase": "indexing",
    "done": 150,
    "total": 2401,
    "errors": 1,
    "files_per_sec": 12.4,
    "eta_seconds": 181.5
  }
  ```
  `phase` is one of `idle`, `scanning`, `loading_model`, `indexing`, `paused`, `error`.

- **`POST /pause`** / **`POST /resume`** — Pause or resume active indexing.

## Why `.gitignore` Excludes Runtime Files
- `index.db`, `index_test.db`, `*.db-wal`, `*.db-shm`: Machine-specific SQLite databases containing binary embeddings.
- `models/`: ~600 MB downloaded CLIP weights; fetched once on setup, not committed to Git.
- `.venv/`: Local Python virtual environment.
- `__pycache__/`, `*.pyc`, `.pytest_cache/`: Python bytecode and test caches.
- `logs/`, `*.log`: Runtime logs.
- `test_data/`: Temporary copied media folders used for isolated write/edit tests.
