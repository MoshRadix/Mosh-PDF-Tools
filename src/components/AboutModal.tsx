import { getName, getTauriVersion, getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { useEffect, useState } from "react";
import { errorMessage, ipc, type DefaultViewerStatus } from "../lib/ipc";
import { toast } from "../lib/stores";
import { CloseIcon, FilePdfIcon } from "./Icons";

interface RuntimeInfo {
  os: string;
  arch: string;
}

interface AboutModalProps {
  onClose: () => void;
}

function formatOs(os: string): string {
  if (os === "windows") return "Windows";
  if (os === "macos") return "macOS";
  if (os === "linux") return "Linux";
  return os;
}

let cachedMeta: {
  name: string;
  version: string;
  tauriVersion: string;
  runtime: RuntimeInfo | null;
} | null = null;

export function AboutModal({ onClose }: AboutModalProps) {
  const [appName, setAppName] = useState(cachedMeta?.name ?? "Mosh PDF Tools");
  const [version, setVersion] = useState(cachedMeta?.version ?? "—");
  const [tauriVersion, setTauriVersion] = useState(cachedMeta?.tauriVersion ?? "—");
  const [runtime, setRuntime] = useState<RuntimeInfo | null>(cachedMeta?.runtime ?? null);

  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [progressPct, setProgressPct] = useState<number | null>(null);
  const [update, setUpdate] = useState<Update | null>(null);
  const [updateStatus, setUpdateStatus] = useState<string>("Ready to check for updates.");
  const [readyToRestart, setReadyToRestart] = useState(false);
  const [viewerStatus, setViewerStatus] = useState<DefaultViewerStatus | null>(null);
  const [settingDefault, setSettingDefault] = useState(false);

  useEffect(() => {
    let alive = true;
    if (!cachedMeta) {
      Promise.all([
        getName().catch(() => "Mosh PDF Tools"),
        getVersion().catch(() => "1.0.0"),
        getTauriVersion().catch(() => "2.x"),
        invoke<RuntimeInfo>("app_runtime_info").catch(() => null),
      ]).then(([name, ver, tVer, rt]) => {
        cachedMeta = { name, version: ver, tauriVersion: tVer, runtime: rt };
        if (!alive) return;
        setAppName(name);
        setVersion(ver);
        setTauriVersion(tVer);
        setRuntime(rt);
      });
    }
    ipc
      .defaultPdfStatus()
      .then((vs) => {
        if (alive) setViewerStatus(vs);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const handleSetDefault = async () => {
    setSettingDefault(true);
    try {
      const next = await ipc.setDefaultPdfViewer();
      setViewerStatus(next);
      toast("info", "Default PDF Viewer", next.note);
    } catch (e) {
      toast("error", "Could not set default PDF viewer", errorMessage(e));
    } finally {
      setSettingDefault(false);
    }
  };

  const handleCheck = async () => {
    setChecking(true);
    setUpdateStatus("Checking for updates…");
    try {
      const found = await check();
      if (found) {
        setUpdate(found);
        setUpdateStatus(`Update v${found.version} is available.`);
      } else {
        setUpdate(null);
        setUpdateStatus(`You are running the latest version (v${version}).`);
      }
    } catch (e) {
      setUpdateStatus(`Could not check for updates: ${errorMessage(e)}`);
    } finally {
      setChecking(false);
    }
  };

  const handleInstall = async () => {
    if (!update) return;
    setInstalling(true);
    setProgressPct(0);
    setUpdateStatus(`Downloading v${update.version}…`);
    let downloaded = 0;
    let total = 0;
    try {
      await update.downloadAndInstall((event) => {
        if (event.event === "Started") {
          total = event.data.contentLength ?? 0;
        } else if (event.event === "Progress") {
          downloaded += event.data.chunkLength;
          if (total > 0) setProgressPct(Math.min(100, Math.round((downloaded * 100) / total)));
        } else if (event.event === "Finished") {
          setProgressPct(100);
        }
      });
      setReadyToRestart(true);
      setUpdateStatus(`Update v${update.version} installed. Restart to apply.`);
      toast("success", "Update installed", "Restart Mosh PDF Tools to finish updating.");
    } catch (e) {
      setUpdateStatus(`Update failed: ${errorMessage(e)}`);
      toast("error", "Update failed", errorMessage(e));
    } finally {
      setInstalling(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="modal-header">
          <div className="modal-title-row">
            <FilePdfIcon />
            <h2>About {appName}</h2>
          </div>
          <button type="button" className="btn btn-icon btn-sm" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>

        <div className="modal-body">
          <div className="about-hero">
            <div className="about-logo">PDF</div>
            <div className="about-hero-text">
              <div className="about-name">{appName}</div>
              <div className="about-version">
                <span className="pill pill-accent">v{version}</span>
                {runtime && (
                  <span className="pill">
                    {formatOs(runtime.os)} ({runtime.arch})
                  </span>
                )}
              </div>
            </div>
          </div>

          <p className="confirm-text">
            A fast, cross-platform desktop PDF utility for Windows, macOS, and Linux powered by a
            pure-Rust PDF engine and PDF.js canvas rendering.
          </p>

          <dl className="info-grid">
            <dt>Features</dt>
            <dd>
              Preview, Zoom &amp; Fit, Page Organize &amp; Drag Reorder, Insert &amp; Delete, Merge,
              3-Tier Compression, Fillable Forms (with Divehi/Faruma auto-detection), Transparent PNG
              Signatures, Custom Stamps, Annotations &amp; Drawing, Audit Metadata.
            </dd>
            <dt>App Version</dt>
            <dd className="info-mono">v{version}</dd>
            <dt>Tauri Runtime</dt>
            <dd className="info-mono">v{tauriVersion}</dd>
            <dt>Targets</dt>
            <dd>Windows, macOS, Linux</dd>
          </dl>

          {viewerStatus && (
            <div className="updater-box">
              <div className="updater-status">{viewerStatus.note}</div>
              {viewerStatus.canAutoSet && !viewerStatus.isDefault && (
                <div className="updater-actions">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={handleSetDefault}
                    disabled={settingDefault}
                  >
                    {settingDefault ? "Registering…" : "Set as Default PDF Viewer"}
                  </button>
                </div>
              )}
            </div>
          )}

          <div className="updater-box">
            <div className="updater-status">{updateStatus}</div>
            {installing && progressPct !== null && (
              <div className="busy-bar-wrap">
                <div className="busy-bar" style={{ width: `${progressPct}%` }} />
              </div>
            )}
            <div className="updater-actions">
              {readyToRestart ? (
                <button type="button" className="btn btn-primary btn-sm" onClick={() => void relaunch()}>
                  Restart Now
                </button>
              ) : update ? (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={handleInstall}
                  disabled={installing}
                >
                  {installing ? "Installing…" : `Download & Install v${update.version}`}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleCheck}
                  disabled={checking}
                >
                  {checking ? "Checking…" : "Check for Updates"}
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-primary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
