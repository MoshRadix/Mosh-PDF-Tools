# Mosh PDF Tools

Cross-platform desktop PDF utility built with **Tauri v2**, a pure-Rust PDF backend (`lopdf`, `flate2`, `image`, `rayon`), and a **React + TypeScript + PDF.js** frontend targeting **Windows**, **macOS**, and **Linux**.

## Features

- **PDF Preview & Navigation**: Open single or multiple PDFs via native file dialog, drag-and-drop, or OS file association; zoom 50%–300%, Fit-to-Width, Fit-to-Page, collapsible thumbnail sidebar, and jump-to-page navigation.
- **Page Management & Organizing**: Multi-select pages (`Shift+Click`, `Ctrl/Cmd+Click`), pointer drag-and-drop reordering, dedicated **Organize Pages** grid view, Move Earlier/Later (`Alt+Up`/`Alt+Down`), Reverse Order, Rotate, Insert (blank or from another PDF), and Delete with Undo/Redo history (`Ctrl/Cmd+Z`, `Ctrl/Cmd+Shift+Z`).
- **Fillable Forms & Divehi (Faruma) Support**: Interactive AcroForm fields (text, multiline, checkbox, radio, dropdown) with adjustable font size (default `12 pt`), automatic Divehi (`U+0780–U+07BF`) detection, and bundled `Faruma.ttf` embedding in saved PDFs.
- **Edit, Annotate, Highlight, Draw, Signatures & Stamps**: Highlight, freehand Draw, editable/movable/resizable Text boxes (custom `6–72 pt` size & color), Box, Whiteout, Sticky Notes, Eraser, up to **10 transparent PNG signatures**, and up to **10 custom stamps** (with/without rounded border).
- **Merge & Compress PDFs**: Multi-file merge modal and 3-tier Rust compression (**Low** lossless, **Medium** ≤2000 px / JPEG 72, **High** ≤1200 px / JPEG 45) with before/after size comparison.
- **Audit Metadata, PDF Info, Default Viewer & Auto-Update**: Embeds machine name, user name, IP address, UTC timestamp, and signature status into `/Info` on save; includes **Info** (`Ctrl/Cmd+I`), **About** (dynamic version + **Set as Default PDF Viewer**), and `tauri-plugin-updater`.

## Project Structure

```
├── .github/workflows/release.yml   # Multi-platform CI release & signing workflow
├── public/fonts/Faruma.ttf         # Bundled Divehi (Thaana) TrueType font
├── src/                            # React + TypeScript frontend
│   ├── components/                 # Toolbar, Sidebar, Viewport, OrganizeGrid, PageOverlay, Modals
│   ├── lib/                        # Tauri IPC bindings, PDF.js renderer, state, drag-reorder, stores
│   └── styles/app.css              # Automatic Light/Dark theme & layout styles
├── src-tauri/                      # Tauri v2 Rust backend
│   ├── src/
│   │   ├── commands/               # document, pages, merge, compress, signatures, stamps, system
│   │   ├── pdf/                    # compose, compress, annotate, faruma, metadata
│   │   ├── state.rs                # Shared AppState, atomic writes, progress emitter
│   │   └── lib.rs                  # Tauri builder, plugins & command registration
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

---

## Developer Guide: Key Generation, Code Signing & GitHub Actions

> **Security**: Never commit private keys, `.pfx` certificates, or `sign.cmd` containing passwords. [.gitignore](.gitignore) already excludes `src-tauri/sign.cmd`, `src-tauri/*.pfx`, `src-tauri/*.key`, `src-tauri/tauri-updater.key*`, and `.env*`.

### 1. Key Generation

#### A. Tauri Auto-Updater Signing Keypair (Minisign)
`tauri-plugin-updater` requires releases to be signed with a minisign keypair:

```bash
npx tauri signer generate -w src-tauri/tauri-updater.key
```

This creates:
- `src-tauri/tauri-updater.key` — **private key** (keep secret; used during builds and in GitHub Secrets).
- `src-tauri/tauri-updater.key.pub` — **public key** (safe to commit; paste its contents into `plugins.updater.pubkey` in `src-tauri/tauri.conf.json`).

#### B. Windows Authenticode Code-Signing Certificate (`.pfx`)
If you do not already have a CA-issued `.pfx` certificate, you can generate a self-signed code-signing certificate in PowerShell (Windows):

```powershell
$cert = New-SelfSignedCertificate `
  -Type CodeSigningCert `
  -Subject "CN=Mosh PDF Tools" `
  -CertStoreLocation "Cert:\CurrentUser\My"

# Print the thumbprint (put this in bundle.windows.certificateThumbprint in tauri.conf.json)
$cert.Thumbprint

# Export to src-tauri\M0sh.pfx
$pwd = ConvertTo-SecureString -String "YOUR_PFX_PASSWORD" -Force -AsPlainText
Export-PfxCertificate -Cert $cert -FilePath "src-tauri\M0sh.pfx" -Password $pwd
```

### 2. Local Code Signing

`src-tauri/tauri.conf.json` is configured with `bundle.windows.signCommand` invoking `cmd /C sign.cmd %1`.

Create `src-tauri/sign.cmd` locally (gitignored) for Windows SDK `signtool.exe`:

```cmd
@echo off
setlocal
set "PFX_PATH=%~dp0M0sh.pfx"
set "PFX_PASS=YOUR_PFX_PASSWORD"

set "SIGNTOOL=signtool.exe"
if exist "C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe" (
  set "SIGNTOOL=C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe"
) else (
  for /f "delims=" %%F in ('dir /b /s "C:\Program Files (x86)\Windows Kits\10\bin\*signtool.exe" 2^>nul ^| findstr /i "\\x64\\signtool.exe"') do (
    set "SIGNTOOL=%%F"
  )
)

"%SIGNTOOL%" sign /f "%PFX_PATH%" /p "%PFX_PASS%" /fd sha256 "%~1"
exit /b %ERRORLEVEL%
```

To run a signed local production build with updater artifacts:

```powershell
$env:TAURI_SIGNING_PRIVATE_KEY = Get-Content -Raw src-tauri\tauri-updater.key
# If your updater key has a password:
# $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = "YOUR_KEY_PASSWORD"
npm run app:build
```

Signed installers and `.sig` updater bundles are output under `src-tauri/target/release/bundle/`.

### 3. GitHub Actions Release Pipeline

[`.github/workflows/release.yml`](.github/workflows/release.yml) builds and publishes signed releases for **Windows** (`windows-latest`), **macOS** (`macos-latest`, `--target universal-apple-darwin`), and **Linux** (`ubuntu-22.04`).

#### Required GitHub Repository Secrets
Go to **Settings → Secrets and variables → Actions** and add:

| Secret | Description |
| --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY` | Full contents of `src-tauri/tauri-updater.key` |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Password for `tauri-updater.key` (omit or leave empty if none) |
| `WINDOWS_PFX_BASE64` | Base64-encoded `src-tauri/M0sh.pfx` (see command below) |
| `WINDOWS_PFX_PASSWORD` | Password for `src-tauri/M0sh.pfx` |
| `GH_PAT` *(optional)* | Personal Access Token with `repo` scope if default `GITHUB_TOKEN` cannot push tags/releases |

To encode `M0sh.pfx` to Base64 on Windows PowerShell:

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("src-tauri\M0sh.pfx")) | Set-Clipboard
```

*(If `WINDOWS_PFX_BASE64` is not set, the Windows job writes a no-op `sign.cmd` so unsigned CI builds still succeed.)*

#### Publishing a New Version
1. Update the version number consistently in:
   - `package.json` (`"version"`)
   - `src-tauri/tauri.conf.json` (`"version"`)
   - `src-tauri/Cargo.toml` (`version`)
2. Ensure `plugins.updater.endpoints` in `src-tauri/tauri.conf.json` points to your repository's `latest.json` URL.
3. Commit and push to `main` (or push a `v*` tag, or trigger **Actions → Release Mosh PDF Tools → Run workflow**).
4. The workflow creates/updates the `v<version>` tag, builds all three platforms, signs binaries and updater archives, and uploads `latest.json` + installers to GitHub Releases.
