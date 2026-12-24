<div align="center">

  <img src="./public/assets/design/logo.svg" alt="Mosaic Logo" width="96" height="96" />

  # Aryan Kumar Gupta | Mosaic

  **A fully offline, Pinterest-style local image gallery and masonry viewer.**

  [![React](https://img.shields.io/badge/React-19.0-61DAFB?style=for-the-badge&logo=react&logoColor=black)](https://react.dev/)
  [![Vite](https://img.shields.io/badge/Vite-6.1-646CFF?style=for-the-badge&logo=vite&logoColor=white)](https://vitejs.dev/)
  [![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
  [![Express](https://img.shields.io/badge/Express-5.1-000000?style=for-the-badge&logo=express&logoColor=white)](https://expressjs.com/)
  [![Sharp](https://img.shields.io/badge/Sharp-0.34-99CC00?style=for-the-badge&logo=sharp&logoColor=black)](https://sharp.pixelplumbing.com/)
  [![CSS Modules](https://img.shields.io/badge/CSS_Modules-Scoped-1572B6?style=for-the-badge&logo=css3&logoColor=white)](https://github.com/css-modules/css-modules)
  [![Node.js](https://img.shields.io/badge/Node.js-Local_Server-339933?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org/)
  [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge)](LICENSE)

  *Browse, search, like, and inspect large local image collections in a responsive masonry layout—with zero cloud uploads, accounts, or internet connection required.*

</div>

---

## 📖 Table of Contents

- [📸 Preview](#-preview)
- [✨ About The Project](#-about-the-project)
- [🚀 Key Features](#-key-features)
- [🔄 How It Works](#-how-it-works)
- [🔧 Tech Stack](#-tech-stack)
- [📂 Project Structure](#-project-structure)
- [🏁 Getting Started](#-getting-started)
- [🤝 Contributing](#-contributing)
- [📄 License](#-license)
- [📫 Contact & Connect](#-contact--connect)

---

## 📸 Preview

A quick look at Mosaic running locally across its gallery, expanded view, lightbox, liked collection, folder management, and settings screens.

<table align="center" width="100%">
  <tr>
    <td align="center" width="50%">
      <img src="public/screenshots/01_main_page.png" alt="Mosaic main masonry gallery in dark theme" width="100%">
      <br>
      <sub><b>Main Masonry Gallery (Dark Theme)</b> — Left navigation rail, search pill with media filter, and multi-column cards</sub>
    </td>
    <td align="center" width="50%">
      <img src="public/screenshots/02_inner_view.png" alt="Mosaic expanded view with surrounding masonry images" width="100%">
      <br>
      <sub><b>Expanded View</b> — Featured image card with toolbar and <i>View larger</i> alongside related items</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="public/screenshots/03_expanded_view.png" alt="Mosaic full-screen large image overlay with zoom controls" width="100%">
      <br>
      <sub><b>Large Image Overlay</b> — Full-screen blurred lightbox with Like, Copy file name, and zoom controls</sub>
    </td>
    <td align="center" width="50%">
      <img src="public/screenshots/04_search.png" alt="Mosaic search suggestions and filtered results" width="100%">
      <br>
      <sub><b>Search &amp; Suggestions</b> — Hybrid search bar with live suggestions and instant visual/text results</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="public/screenshots/05_liked.png" alt="Mosaic liked collection view" width="100%">
      <br>
      <sub><b>Liked Collection</b> — Dedicated Liked view with filtered search over saved favorites</sub>
    </td>
    <td align="center" width="50%">
      <img src="public/screenshots/06_folder.png" alt="Mosaic folders management view" width="100%">
      <br>
      <sub><b>Folders View</b> — Multi-folder library overview with cover previews, counts, and <i>+ Add folder</i></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="public/screenshots/07_settings.png" alt="Mosaic appearance and sorting settings" width="100%">
      <br>
      <sub><b>Settings — Appearance &amp; Sorting</b> — Choose Light, Dark, or System theme, sort order, and column size</sub>
    </td>
    <td align="center" width="50%">
      <img src="public/screenshots/08_settings.png" alt="Mosaic library folders and smart search settings" width="100%">
      <br>
      <sub><b>Settings — Library &amp; Search</b> — Manage folders, indexing status, rescan, and helper connection</sub>
    </td>
  </tr>
</table>

---

## ✨ About The Project

**Mosaic** is a local-first, Pinterest-style image gallery built for browsing large folders of wallpapers, design references, illustrations, and photography directly from your computer. Instead of uploading files to a cloud service or managing heavy media databases, Mosaic pairs a virtualized React masonry interface with a loopback-only Express and Sharp backend that reads your chosen folders in place.

### 🎯 For Users
- **No Uploads, No Accounts**: Point Mosaic at any local folder via the native Windows folder picker and browse immediately.
- **Smooth Performance on Large Libraries**: Server-side WebP thumbnails (`480px` wide) are generated on demand, cached on disk, and paired with a virtualized masonry grid.
- **Curated Local Browsing**: Filter by search query or folder, favorite images into a persistent **Liked** collection, sort by name/newest/random, and inspect details in an expanded view or zoomable full-screen lightbox.

### 💻 For Developers
- **Clean Local Architecture**: React 19 + TypeScript + CSS Modules frontend communicating over `/api/*` with an Express 5 + Sharp Node.js server bound strictly to `127.0.0.1`.
- **Resilient Local State**: Library folders, likes (with tombstones), and user preferences persist in `%APPDATA%\Mosaic\state.json` using atomic writes with `.bak` backups—keeping user data completely outside the repository.
- **Security-Conscious Loopback Design**: Enforces loopback IP, `Host`, and `Origin` allowlists alongside symlink-safe path resolution (`fs.realpath`) to prevent directory traversal.

---

## 🚀 Key Features

### 📁 Folder & Library
- **Multi-Folder Libraries**: Add multiple local directories via the native Windows Explorer folder dialog (`POST /api/folder/pick`), view folder cover previews in **Folders**, rescan on demand, or remove folders with confirmation prompts.
- **Recursive Scanning**: Walks subdirectories with symlink-cycle protection and natural numeric filename sorting (`Intl.Collator`).
- **Broad Format Support**: Indexes `.jpg`, `.jpeg`, `.png`, `.webp`, `.gif`, `.avif`, and `.bmp` images and `.mp4`, `.webm`, `.mov`, `.m4v`, and `.ogv` videos. Missing directories are flagged (`Folder not found`). Video playback depends on browser codec support.

### 🖼️ Browsing & Viewer
- **Virtualized Masonry Grid**: Window-scrolled masonry layout (`OVERSCAN_PX = 700` with `ResizeObserver`) and lazy thumbnail acquisition for low memory overhead.
- **Search & Folder Chips**: Sticky top search pill filters across image filenames and folder names, paired with clearable active-folder filter chips.
- **Expanded View**: Click any pin to open an embedded hero card alongside related images from the same root folder on desktop, or a dedicated hero stage above a *"More like this"* masonry grid on tablet and mobile (`Esc` returns back).
- **Large Image Overlay**: Full-screen blurred lightbox with keyboard navigation (`ArrowLeft` / `ArrowRight`, `Esc`), focus trapping (`Tab` / `Shift+Tab`), `1x`–`4x` zoom (`+`/`-` buttons/keys, scroll wheel, or double-click toggle), pointer-drag panning, and **Copy file name**.
- **Video Support**: Preview videos inline on the main grid by moving the mouse over a card or long-pressing on touch devices. Previews start muted and include a mute button. Open a video for playback with a custom progress bar and mute control.
- **Indexing Progress**: A top progress bar shows search indexing activity when folders are added or scanned, including previously indexed files in those folders. It also indicates paused indexing and briefly shows completion.

### ❤️ Likes
- **One-Click Favoriting**: Toggle likes directly from pin cards, the expanded view toolbar, or the full-screen overlay.
- **Dedicated Liked View**: Browse and search exclusively across liked images, backed by persistent local storage in `state.json`.

### 🎨 Themes & Settings
- **Appearance**: Switch between **Light**, **Dark**, and **System** (tracks OS `prefers-color-scheme`) with an instant pre-paint script to prevent theme flicker.
- **Sort Orders**: Order your gallery by **Name** (natural A–Z), **Newest** (file modification time), or **Random** (seeded shuffle).
- **Column Density**: Choose **Compact**, **Standard**, or **Large** card sizing, with toast notifications (`aria-live="polite"`) for user feedback.

### 📱 Responsive Design
- **Desktop & Tablet (`> 640px`)**: Fixed `72px` left navigation rail (`Home`, `Liked`, `Folders`, `Settings`) with tooltips.
- **Mobile (`<= 640px`)**: Floating bottom pill navigation (`Home`, `Likes`, `Folders`, `Account` bottom sheet), touch-friendly always-visible card action buttons, and adaptive column counts (`3` compact / `2` standard / `1` large).
- **Reduced Motion**: Respects `prefers-reduced-motion: reduce`.

### 🔒 Privacy & Offline
- **100% Offline After First Setup**: After the one-time download of Python packages and the CLIP model (`clip-ViT-B-32`, ~580 MB), runtime makes zero external API calls and uses zero telemetry. Everything—media, thumbnails, search index, likes, and recent searches—stays on your computer.
- **Loopback-Only Access**: Server accepts connections solely from `127.0.0.1` / `::1` with strict `Host`, `Origin`, and path-safety checks.

---

## 🔄 How It Works

1. **Folder Access**: Clicking **Add folder** sends `POST /api/folder/pick`, which launches a native Windows COM `FileOpenDialog` (`server/dialog.mjs`) and stores the normalized path under a 16-character SHA-256 folder ID.
2. **Scanning & Thumbnails**: `server/library.mjs` recursively scans registered folders and generates EXIF-auto-rotated `480px`-wide WebP thumbnails on demand via `sharp` (up to 4 concurrent jobs with in-flight deduplication). Thumbnails and oriented dimensions are cached in `%APPDATA%\Mosaic\thumbnails` and `thumb-dims.json`, while full-resolution originals stream from `/api/image`.
3. **Persistence**: Registered folders, likes, and settings are written atomically to `%APPDATA%\Mosaic\state.json` (with `.bak` backups) via `server/store.mjs`. The active theme is mirrored to `localStorage` (`mosaic-theme`) for instant pre-render styling.
4. **Expanded / Related View**: Selecting a card opens the full image alongside other items sharing the same root library folder (filtered by the active search query and ordered by the active sort mode).
5. **Back Navigation**: `src/App.tsx` tracks `PageSnapshot` states in `window.history.pushState`/`replaceState` (`?p=<pageId>` with manual scroll restoration), returning to the exact previous scroll offset and loaded item count when pressing **Back**, `Esc`, or the browser Back button.

```mermaid
flowchart LR
    U["User Browser (React 19 + Vite UI)"] <-->|"HTTP / JSON & Images (127.0.0.1:4545)"| S["Local Express 5 Server (server/index.mjs)"]
    S <-->|"Security & Path Validation"| SEC["Loopback & Safe Path Guard (server/security.mjs)"]
    S -->|"Native Folder Picker"| DLG["Windows COM FileOpenDialog (server/dialog.mjs)"]
    S <-->|"Scan & Sharp WebP Thumbnails"| LIB["Media Scanner & Sharp Pipeline (server/library.mjs)"]
    LIB <-->|"Read-Only Image Access"| DISK[("Local Image Folders")]
    S <-->|"Atomic JSON State & Thumb Cache"| STORE[("%APPDATA%\\Mosaic\\ state.json & thumbnails/")]
```

---

## 🔧 Tech Stack

| Category | Technology | Purpose |
| :--- | :--- | :--- |
| **Frontend Framework** | React (`^19.0.0`) | Component UI, virtualized gallery views, and state management |
| **Language** | TypeScript (`^5.7.3`) | Static typing across frontend components, state, and API clients |
| **Build Tool** | Vite (`^6.1.0`) | Fast dev server with `/api` proxy and production bundling (`dist/`) |
| **Styling** | CSS Modules & CSS Variables | Scoped component styles (`*.module.css`) and Light/Dark theming |
| **Icons & Typography** | Lucide React (`^0.475.0`), `@fontsource/inter` (`^5.1.1`) | Crisp UI icons and offline self-hosted Inter font files |
| **Backend Server** | Node.js + Express (`^5.1.0`) | Loopback HTTP API, static `dist/` serving, and image streaming |
| **Image Processing** | Sharp (`^0.34.1`) | EXIF auto-orientation, resizing (`480px`), and WebP thumbnail caching |
| **Smart Search** | Python, CLIP, FastAPI, SQLite FTS5 | Local visual embeddings, text search, and suggestions |
| **Progress UI** | Radix UI Progress | Accessible indexing progress indicator |
| **OS & Persistence** | PowerShell / Win32 COM, JSON Store | Native Windows folder dialog and atomic `%APPDATA%\Mosaic` storage |

---

## 📂 Project Structure

```text
pinterest-style-viewer/
├── public/
│   ├── assets/design/logo.svg    # App logo icon
│   └── screenshots/              # Preview screenshots (01–08)
├── server/
│   ├── dialog.mjs                # Native Windows COM FileOpenDialog launcher
│   ├── index.mjs                 # Express 5 server, /api/* routes, static dist/ fallback
│   ├── library.mjs               # Recursive folder scanner & Sharp WebP thumbnail cache
│   ├── security.mjs              # Loopback, Host/Origin, and symlink-safe path checks
│   └── store.mjs                 # Atomic JSON persistence (%APPDATA%\Mosaic)
├── src/
│   ├── components/
│   │   ├── AccountSheet.*        # Mobile Account modal sheet wrapping SettingsView
│   │   ├── BottomNav.*           # Mobile floating bottom navigation bar
│   │   ├── ConfirmDialog.*       # Accessible confirmation modal
│   │   ├── EmptyState.*          # Empty/missing/scanning state views
│   │   ├── ExpandedView.*        # Featured pin + related masonry view
│   │   ├── FolderActionsMenu.*   # Context menu for removing folders
│   │   ├── FoldersView.*         # Folder cards grid with cover thumbnails
│   │   ├── LargeViewOverlay.*    # Full-screen zoom/pan lightbox
│   │   ├── LeftRail.*            # Desktop/tablet left navigation rail
│   │   ├── MasonryGrid.*         # Virtualized multi-column masonry layout
│   │   ├── PinCard.*             # Image and video cards with inline previews, likes & menu
│   │   ├── SearchBar.*           # Sticky search input & active folder chip
│   │   ├── SettingsView.*        # Folders, appearance, sort, and column settings
│   │   ├── TopIndexProgressBar.* # Search indexing progress and tooltip
│   │   ├── VideoPlayer.*         # Video playback controls
│   │   └── Toast.*               # Live-region toast notification pill
│   ├── context/                  # Grid preview and video mute state
│   ├── data/                     # Search vocabulary and spelling test fixtures
│   ├── db/indexedDb.ts           # Theme storage & legacy browser DB helpers
│   ├── fs/folderScanner.ts       # Client-side natural sort & folder scan helpers
│   ├── services/
│   │   ├── apiClient.ts          # Typed /api/* client wrapper
│   │   └── thumbnailService.ts   # Lazy thumbnail request scheduler
│   ├── types/mosaic.ts           # Shared TypeScript interfaces and settings types
│   ├── utils/masonry.ts          # Column math, aspect-ratio layout, & seeded shuffle
│   ├── workers/thumbnail.worker.ts # Legacy OffscreenCanvas worker (unused at runtime)
│   ├── App.module.css            # App shell layout styles
│   ├── App.tsx                   # Main app state, history snapshots, and routing
│   ├── index.css                 # Theme tokens, typography, and global resets
│   ├── main.tsx                  # React root mount
│   └── vite-env.d.ts             # Vite client type declarations
├── search-helper/
│   ├── app/                      # CLIP, indexing, search, and helper API
│   ├── tests/                    # Python unit and spelling tests
│   ├── config.json               # Helper configuration
│   ├── requirements.txt          # Python dependencies
│   └── run.py                    # Helper entry point
├── scripts/                      # Development launcher and spelling tests
├── .gitignore                    # Excludes local dependencies, outputs and runtime data
├── index.html                    # HTML shell, inline SVG favicon, FOUC-free theme init
├── LICENSE                       # MIT License (2026 Aryan Kumar Gupta)
├── package.json                  # Project metadata, scripts, and dependencies
├── package-lock.json             # Locked dependency tree
├── README.md                     # Project documentation
├── start.bat                     # Windows one-click build, start, and browser launcher
├── stop.bat                      # Windows clean shutdown script
├── tsconfig.json                 # Root TypeScript project references
├── tsconfig.app.json             # Frontend TypeScript configuration
├── tsconfig.node.json            # Vite config TypeScript configuration
└── vite.config.ts                # Vite dev proxy (/api -> 127.0.0.1:4545) & preview config
```

---

## 🏁 Getting Started

### Prerequisites
- **Node.js** (LTS recommended; tested with `v26.15.1`) and **npm**
- **Python 3** (optional, required for **Smart search**; tested with `3.14.11` and available as `py -3` or `python` on `PATH`)
- **Windows** (recommended/required for `start.bat`, `stop.bat`, and the native COM folder picker in `server/dialog.mjs`)

### Installation

```bash
git clone https://github.com/aryankumar-04/pinterest-style-viewer.git
cd pinterest-style-viewer
npm install
```

### Environment Variables

No `.env` file is required (and `dotenv` is not used). You can optionally configure the Node.js server with process environment variables:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `MOSAIC_PORT` | `4545` | Port the local Express server listens on (`127.0.0.1`) |
| `MOSAIC_DATA_DIR` | `%APPDATA%\Mosaic` | Directory where `state.json`, `thumbnails/`, and `server.pid` are stored |

### Running Locally

#### Option 1: Windows One-Click Launcher (recommended — includes Smart Search)
Double-click **`start.bat`** (or run it from Command Prompt / PowerShell). It installs Node dependencies if missing and runs `npm run dev`, which starts the Python search helper, Express API server, and Vite viewer together.

#### Option 2: All-in-One via npm (includes Smart Search)
```bash
npm run dev
```
This starts the Python search helper (`http://127.0.0.1:8765`), the local Express API server (`http://127.0.0.1:4545`), and the Vite viewer UI (printed in the terminal, typically `http://127.0.0.1:5173`). Press `Ctrl+C` to stop all processes started by the launcher.

#### Option 3: Production Build & Express Server (Basic Search)
```bash
npm start
```
This runs `npm run build` (`tsc -b && vite build`) and starts only the Express server at **`http://127.0.0.1:4545`** (no search helper). Run `npm run helper` in a second terminal if you also want Smart search.

To stop the background Express server cleanly:
```bat
stop.bat
```

Or run parts individually:

```bash
# Vite dev server only (http://127.0.0.1:5173, proxies /api to :4545)
npm run dev:viewer

# Search helper only (http://127.0.0.1:8765)
npm run helper

# Local Express + Sharp API server only (http://127.0.0.1:4545)
npm run server
```

> **Project Layout**
> - `src/` — React + Vite viewer UI
> - `server/` — Local Express + Sharp API server (`127.0.0.1:4545`)
> - `scripts/dev.mjs` — Dev launcher that starts/reuses the search helper, API server, and Vite, and cleans up only processes it started on `Ctrl+C`
> - `search-helper/` — Bundled Python CLIP hybrid search helper (`run.py`, `app/`, `tests/`, `config.json`, `requirements.txt`, `start.bat`, local `index.db` and `models/`)

> **Browser & OS Notes**:
> - `server/security.mjs` binds strictly to loopback (`127.0.0.1`) and redirects `localhost` GET/HEAD requests to `127.0.0.1`.
> - Folder picking (`POST /api/folder/pick`) executes PowerShell with Win32 COM `FileOpenDialog`, so native folder selection is Windows-specific.

### Production Build

```bash
# Type-check and build the frontend bundle into dist/
npm run build

# Preview the built static bundle on http://127.0.0.1:4173 (UI only; no /api proxy)
npm run preview
```

### Smart & Basic Search

Mosaic supports two seamless search modes right from the minimal top search bar (search icon, input, clear `X` button when typing, and a compact **Filter** dropdown / mobile bottom sheet for **All / Photos / Videos**):

- **Smart mode ("Smart search on" in Settings)**: When the bundled `search-helper` is running on `http://127.0.0.1:8765`, queries run through its CLIP visual + FTS5 text index (`GET /search?q=...&correct=1|0`), paginated 60 items at a time with infinite scroll and a **Load more** button. Typing in the search bar opens a live suggestions dropdown (`GET /suggest`) combining matching recent searches, library phrases, confirmed visual terms from `src/data/visual_terms.json`, and fuzzy matches.
- **Basic mode ("Basic search" in Settings)**: If Python is unavailable, the helper fails to start, or it times out (>5s), the viewer still starts and silently falls back to Basic mode. It lazily reads sidecar `.json` metadata next to your media in chunks of 50 (read-only via `/api/meta/list` and `/api/meta/read`), matching titles and descriptions, and builds in-browser library suggestions and spelling correction from the cached metadata (visual terms are omitted in Basic mode). When Basic mode returns no results, the empty state shows a short hint with a link to **Settings**.
- **Spelling correction & recent searches**: Both Smart and Basic modes share the same pure SymSpell rules (`src/utils/spelling.ts` and `search-helper/app/spellcheck.py`) and shared test cases (`src/data/spelling_test_cases.json`). Typos auto-correct with a `"Showing results for ... / Search instead for ..."` banner (with `correct=0` preserved in the URL and history), and empty results offer a clickable `"Did you mean ...?"` link. The last 10 submitted searches stay in browser `localStorage` and are never sent to the helper.
- **First run & model download**: A fresh install starts with **no folders, favorites, or search index**. On the first `npm run dev` (or `start.bat`), `scripts/dev.mjs` checks if port `8765` is already answering; if not, it creates `search-helper\.venv` and runs `pip install -r requirements.txt` once (~1.25 GB on disk), creates an empty `search-helper\index.db` automatically, and downloads the `clip-ViT-B-32` model once into `search-helper\models\clip-ViT-B-32\` (**~580 MB**). After this one-time setup, Smart search loads strictly offline (`HF_HUB_OFFLINE=1`, `local_files_only=True`).
- **Adding folders**: Open **Folders** (or **Settings → Library & Search**) and click **Add folder** to select any local media folder. Mosaic saves your folder list locally and recalls the same folders automatically every time you reopen the app.
- **Where local data is stored**:
  - **Viewer state & thumbnails**: `%APPDATA%\Mosaic\` (`state.json`, `state.json.bak`, `thumb-dims.json`, `thumbnails\`, `server.pid`) — override with `MOSAIC_DATA_DIR`.
  - **Search index, model & logs**: `search-helper\index.db` (plus `-wal`/`-shm`), `search-helper\models\`, `search-helper\logs\`, and `search-helper\backup\`.
  - **Browser storage**: `localStorage` stores theme (`mosaic-theme`), recent searches (`mosaic-recent-searches`), and custom helper URL (`mosaic-search-helper-url`).
  - None of your media, likes, recent searches, or index data are uploaded or committed to Git.
- **Scanning new files & settings**: Open **Settings → Library & Search** to view status (green/grey dot, helper version, indexed item count, model loaded), live indexing progress (done/total, files/s, ETA) with **Pause / Resume**, the **Scan new files** button (`POST /scan`), and the helper address field with **Test connection** and **Save**. Status polling only runs while Settings is open or a search is active, and pauses when the tab is hidden.
- **Troubleshooting**:
  - Check `search-helper\logs\helper.log` for Python install output, startup logs, scan summaries, and errors.
  - If Python is not installed or the first-run download fails (e.g., offline), Mosaic still works with **Basic search** until you run `npm run dev` with Python and internet once.
  - If port `8765` is busy with another app, either close it or change the helper address under **Settings → Library & Search** and `search-helper\config.json`.
  - If Python package installation fails on Windows with `WinError 206` (filename or extension too long), clone the repo to a shorter path (e.g., `C:\mosaic`) or enable Windows Long Paths.
  - If port `4545` is already in use, run `stop.bat` or set `MOSAIC_PORT` to another port.
  - To run the helper alone, use `npm run helper` or `python run.py` inside `search-helper\`.

### Deployment

Mosaic is designed as a **local-first desktop web application**, not a standalone static site. While `npm run build` compiles the React frontend into `dist/`, the application depends on the local Node.js/Express server (`/api/state`, `/api/folder/pick`, `/api/scan`, `/api/thumb`, `/api/image`, `/api/likes/toggle`, `/api/settings`) to read local disk folders, process thumbnails with `sharp`, and persist state in `%APPDATA%\Mosaic`.

Static hosting platforms (such as GitHub Pages, Vercel, or Netlify) cannot access a user's local filesystem APIs on their own—run Mosaic locally using `npm start` or `start.bat`.

---

## 🤝 Contributing

Contributions, bug reports, and feature suggestions are welcome!

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/your-feature`)
3. Commit your changes (`git commit -m "Add your feature"`)
4. Push to the branch (`git push origin feature/your-feature`)
5. Open a Pull Request

---

## 📄 License

Distributed under the **MIT License**. See [`LICENSE`](LICENSE) for more information.

Copyright (c) 2026 **Aryan Kumar Gupta**

---

## 📫 Contact & Connect

<div align="center">

  <h3>Aryan Kumar Gupta</h3>
  <p>Software Engineer &amp; AI Enthusiast</p>

  <p>
    <a href="mailto:contact.aryankgupta@gmail.com"><img src="https://img.shields.io/badge/Email-contact.aryankgupta%40gmail.com-D14836?style=for-the-badge&logo=gmail&logoColor=white" alt="Email" /></a>
    <a href="https://linkedin.com/in/aryankumargupta04"><img src="https://img.shields.io/badge/LinkedIn-0077B5?style=for-the-badge&logo=linkedin&logoColor=white" alt="LinkedIn" /></a>
    <a href="https://github.com/aryankumar-04"><img src="https://img.shields.io/badge/GitHub-181717?style=for-the-badge&logo=github&logoColor=white" alt="GitHub" /></a>
    <a href="https://x.com/aryankumar_04"><img src="https://img.shields.io/badge/X-000000?style=for-the-badge&logo=x&logoColor=white" alt="X" /></a>
  </p>

</div>
