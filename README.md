# Mosh PDF Tools

Cross-platform desktop PDF utility built with **Tauri v2**, a pure-Rust PDF backend (`lopdf`, `flate2`, `image`, `rayon`), and a **React + TypeScript + PDF.js** frontend.

## Features

- **PDF Preview & Navigation**: Open single or multiple PDFs via native file dialog or drag-and-drop; zoom 50%–300%, Fit-to-Width, Fit-to-Page, collapsible thumbnail sidebar, and jump-to-page navigation.
- **Page Management**: Multi-select pages (`Shift+Click`, `Ctrl/Cmd+Click`), delete with confirmation and Undo/Redo history (`Ctrl/Cmd+Z`, `Ctrl/Cmd+Shift+Z`), insert blank pages or pages from another PDF before/after any page, rotate pages, and drag-and-drop reorder.
- **Merge PDFs**: Dedicated merge modal to queue multiple PDFs, reorder them, inspect page counts and sizes, and combine them into one PDF in Rust.
- **PDF Compression**: Three Rust compression presets (**Low** lossless stream/object compression + deduplication, **Medium** ≤2000 px / JPEG 72, **High** ≤1200 px / JPEG 45) with before/after size comparison and percentage saved before saving.
- **Native Desktop UX**: Automatic Light/Dark mode, three-pane layout with floating bottom pill bar, progress events (`pdf://progress`), and toast notifications.

## Project Structure

```
├── src/                        # React + TypeScript frontend
│   ├── components/             # Toolbar, Sidebar, Viewport, Modals, Overlays, Icons
│   ├── lib/                    # Tauri IPC bindings, PDF.js renderer, state & stores
│   ├── styles/app.css          # Light/Dark theme & layout styles
│   ├── App.tsx
│   └── main.tsx
├── src-tauri/                  # Tauri v2 Rust backend
│   ├── src/
│   │   ├── commands/           # #[tauri::command] handlers (document, pages, merge, compress)
│   │   ├── pdf/                # Pure-Rust PDF composition & compression engine
│   │   ├── state.rs            # Shared AppState, atomic file writes, progress emitter
│   │   ├── lib.rs              # Tauri builder & command registration
│   │   └── main.rs
│   ├── capabilities/default.json
│   ├── Cargo.toml
│   └── tauri.conf.json
├── scripts/copy-pdfjs-assets.mjs
├── package.json
└── vite.config.ts
```

## Development & Build

```bash
npm install
npm run app:dev      # Run Tauri dev app
npm run app:build    # Build production desktop bundle
```

Rust backend unit tests:

```bash
cd src-tauri
cargo test
```

## Cross-Platform Releases & Auto-Update

Mosh PDF Tools targets **Windows**, **macOS**, and **Linux** and includes `tauri-plugin-updater` (`createUpdaterArtifacts: true` in `src-tauri/tauri.conf.json`).

To enable signed auto-updates in production:
1. Generate a signing keypair: `npx tauri signer generate -w ~/.tauri/mosh-pdf-tools.key`
2. Put the generated **public key** into `plugins.updater.pubkey` in `src-tauri/tauri.conf.json`.
3. Point `plugins.updater.endpoints` to your release `latest.json` URL (e.g. GitHub Releases).
4. Set `TAURI_SIGNING_PRIVATE_KEY` (and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if used) in CI when running `npm run app:build`.
