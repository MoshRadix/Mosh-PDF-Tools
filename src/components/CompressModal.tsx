import { useEffect, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { suggestedSavePath, toPageSpecs, type OpenDoc } from "../lib/docState";
import { baseName, formatBytes } from "../lib/format";
import { errorMessage, ipc, type CompressEstimate, type Preset } from "../lib/ipc";
import { toast, useBusy, withBusy } from "../lib/stores";
import { CloseIcon, CompressIcon } from "./Icons";

interface CompressModalProps {
  doc: OpenDoc;
  onClose: () => void;
}

const PRESETS: Array<{ id: Preset; title: string; desc: string }> = [
  {
    id: "low",
    title: "Low",
    desc: "Lossless stream & object compression, deduplicates shared streams.",
  },
  {
    id: "medium",
    title: "Medium",
    desc: "Moderate image downsampling (≤2000 px) + JPEG quality 72.",
  },
  {
    id: "high",
    title: "High",
    desc: "Aggressive image downsampling (≤1200 px) + JPEG quality 45.",
  },
];

export function CompressModal({ doc, onClose }: CompressModalProps) {
  const [preset, setPreset] = useState<Preset>("medium");
  const [estimate, setEstimate] = useState<CompressEstimate | null>(null);
  const currentBusy = useBusy();

  // Discard any un-saved job if user closes or re-runs.
  useEffect(() => {
    return () => {
      if (estimate?.jobId) {
        ipc.discardCompressed(estimate.jobId).catch(() => {});
      }
    };
  }, [estimate?.jobId]);

  const runCompression = async (selectedPreset: Preset) => {
    if (estimate?.jobId) {
      ipc.discardCompressed(estimate.jobId).catch(() => {});
      setEstimate(null);
    }
    try {
      const res = await withBusy(
        "Compressing PDF…",
        () =>
          ipc.compressDocument(
            toPageSpecs(doc.pages),
            doc.formValues,
            doc.formFontSize,
            doc.formFontSizes,
            selectedPreset,
          ),
        true,
      );
      setEstimate(res);
    } catch (e) {
      toast("error", "Compression failed", errorMessage(e));
    }
  };

  const handleSave = async () => {
    if (!estimate) return;
    const outPath = await save({
      defaultPath: suggestedSavePath(doc, "-compressed"),
      filters: [{ name: "PDF Document", extensions: ["pdf"] }],
    });
    if (!outPath) return;

    try {
      const res = await withBusy(
        "Saving compressed PDF…",
        () => ipc.saveCompressed(estimate.jobId, outPath),
        true,
      );
      toast(
        "success",
        "Compressed PDF saved",
        `${baseName(res.path)} • ${formatBytes(res.size)} (${estimate.savedPercent.toFixed(1)}% smaller)`,
      );
      setEstimate(null);
      onClose();
    } catch (e) {
      toast("error", "Save failed", errorMessage(e));
    }
  };

  const isRunning = Boolean(currentBusy?.inline);

  return (
    <div className="modal-backdrop" onClick={() => !isRunning && onClose()}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="modal-header">
          <div className="modal-title-row">
            <CompressIcon />
            <h2>Compress PDF</h2>
          </div>
          <button type="button" className="btn btn-icon btn-sm" onClick={onClose} disabled={isRunning}>
            <CloseIcon />
          </button>
        </div>

        <div className="modal-body">
          <div className="preset-grid">
            {PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                className={`preset-card ${preset === p.id ? "is-selected" : ""}`}
                onClick={() => {
                  setPreset(p.id);
                  if (estimate) setEstimate(null);
                }}
                disabled={isRunning}
              >
                <div className="preset-title">{p.title}</div>
                <div className="preset-desc">{p.desc}</div>
              </button>
            ))}
          </div>

          {isRunning && currentBusy && (
            <div className="inline-progress">
              <div className="spinner" />
              <span>
                {currentBusy.progress?.phase ?? currentBusy.label}
                {currentBusy.progress && currentBusy.progress.total > 0
                  ? ` (${currentBusy.progress.current}/${currentBusy.progress.total})`
                  : ""}
              </span>
            </div>
          )}

          {estimate && !isRunning && (
            <div className="compress-summary">
              <div className="compress-compare">
                <div className="compress-stat">
                  <span className="stat-label">Original</span>
                  <span className="stat-value">{formatBytes(estimate.originalSize)}</span>
                </div>
                <div className="compress-arrow">→</div>
                <div className="compress-stat">
                  <span className="stat-label">Compressed</span>
                  <span className="stat-value is-accent">{formatBytes(estimate.compressedSize)}</span>
                </div>
                <div className="compress-saved">
                  <span className="pill pill-success">
                    -{estimate.savedPercent.toFixed(1)}% ({formatBytes(estimate.savedBytes)} saved)
                  </span>
                </div>
              </div>
              <div className="compress-details">
                <span>Images optimized: {estimate.stats.imagesOptimized}/{estimate.stats.imagesTotal}</span>
                <span>Streams recompressed: {estimate.stats.streamsRecompressed}</span>
                <span>Duplicates removed: {estimate.stats.duplicatesRemoved}</span>
              </div>
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={isRunning}>
            Cancel
          </button>
          {!estimate ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => runCompression(preset)}
              disabled={isRunning}
            >
              Compress ({preset.charAt(0).toUpperCase() + preset.slice(1)})
            </button>
          ) : (
            <>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => runCompression(preset)}
                disabled={isRunning}
              >
                Re-run
              </button>
              <button type="button" className="btn btn-primary" onClick={handleSave} disabled={isRunning}>
                Save Compressed PDF…
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
