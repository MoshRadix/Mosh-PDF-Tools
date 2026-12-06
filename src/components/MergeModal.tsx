import { useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { baseName, dirName, formatBytes, joinPath } from "../lib/format";
import { errorMessage, ipc, type PdfInfo } from "../lib/ipc";
import { busy, toast, useBusy, withBusy } from "../lib/stores";
import { ChevronDownIcon, ChevronUpIcon, CloseIcon, FilePdfIcon, MergeIcon, PlusIcon, TrashIcon } from "./Icons";

interface MergeModalProps {
  initialPaths?: string[];
  onClose: () => void;
  onMergedOpen: (path: string) => void;
}

export function MergeModal({ initialPaths = [], onClose, onMergedOpen }: MergeModalProps) {
  const [items, setItems] = useState<PdfInfo[]>([]);
  const [initialized, setInitialized] = useState(false);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const currentBusy = useBusy();

  const addPaths = async (paths: string[]) => {
    const unique = paths.filter((p) => !items.some((it) => it.path === p));
    if (!unique.length) return;
    try {
      const infos = await Promise.all(unique.map((p) => ipc.pdfInfo(p)));
      setItems((prev) => [...prev, ...infos]);
    } catch (e) {
      toast("error", "Could not inspect PDF", errorMessage(e));
    }
  };

  if (!initialized) {
    setInitialized(true);
    if (initialPaths.length) {
      void addPaths(initialPaths);
    }
  }

  const pickFiles = async () => {
    const selected = await open({
      multiple: true,
      filters: [{ name: "PDF Documents", extensions: ["pdf"] }],
    });
    if (!selected) return;
    const list = Array.isArray(selected) ? selected : [selected];
    await addPaths(list);
  };

  const move = (from: number, to: number) => {
    if (to < 0 || to >= items.length || from === to) return;
    setItems((prev) => {
      const next = [...prev];
      const [item] = next.splice(from, 1);
      next.splice(to, 0, item);
      return next;
    });
  };

  const remove = (idx: number) => {
    setItems((prev) => prev.filter((_, i) => i !== idx));
  };

  const totalPages = items.reduce((sum, it) => sum + it.pageCount, 0);
  const totalSize = items.reduce((sum, it) => sum + it.size, 0);

  const handleMerge = async () => {
    if (items.length < 2) return;
    const defaultDir = dirName(items[0].path);
    const outPath = await save({
      defaultPath: joinPath(defaultDir, "merged.pdf"),
      filters: [{ name: "PDF Document", extensions: ["pdf"] }],
    });
    if (!outPath) return;

    try {
      const res = await withBusy(
        "Merging PDFs…",
        () => ipc.mergePdfs(items.map((i) => i.path), outPath),
        true,
      );
      toast(
        "success",
        "PDFs merged",
        `${baseName(res.path)} • ${res.pageCount} pages (${formatBytes(res.size)})`,
        {
          label: "Open",
          run: () => onMergedOpen(res.path),
        },
      );
      onClose();
    } catch (e) {
      toast("error", "Merge failed", errorMessage(e));
    }
  };

  const isRunning = Boolean(currentBusy?.inline);

  return (
    <div className="modal-backdrop" onClick={() => !isRunning && onClose()}>
      <div className="modal-card modal-lg" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="modal-header">
          <div className="modal-title-row">
            <MergeIcon />
            <h2>Merge PDFs</h2>
          </div>
          <button type="button" className="btn btn-icon btn-sm" onClick={onClose} disabled={isRunning}>
            <CloseIcon />
          </button>
        </div>

        <div className="modal-body">
          <div className="merge-toolbar">
            <button type="button" className="btn btn-secondary" onClick={pickFiles} disabled={isRunning}>
              <PlusIcon />
              <span>Add PDFs…</span>
            </button>
            <div className="meta-pills">
              <span className="pill">{items.length} {items.length === 1 ? "file" : "files"}</span>
              <span className="pill">{totalPages} pages</span>
              <span className="pill">{formatBytes(totalSize)}</span>
            </div>
          </div>

          {items.length === 0 ? (
            <div className="empty-box">
              <p>Add two or more PDF files to combine them in order.</p>
              <button type="button" className="btn btn-primary" onClick={pickFiles}>
                Choose PDF Files
              </button>
            </div>
          ) : (
            <ul className="merge-list">
              {items.map((it, idx) => (
                <li
                  key={it.path}
                  draggable={!isRunning}
                  className={`merge-item ${dragIdx === idx ? "is-dragging" : ""}`}
                  onDragStart={() => setDragIdx(idx)}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (dragIdx !== null && dragIdx !== idx) {
                      move(dragIdx, idx);
                      setDragIdx(idx);
                    }
                  }}
                  onDragEnd={() => setDragIdx(null)}
                >
                  <span className="merge-order">{idx + 1}</span>
                  <FilePdfIcon className="merge-icon" />
                  <div className="merge-info">
                    <div className="merge-name" title={it.path}>{it.name}</div>
                    <div className="merge-sub">
                      {it.pageCount} {it.pageCount === 1 ? "page" : "pages"} • {formatBytes(it.size)}
                    </div>
                  </div>
                  <div className="merge-actions">
                    <button
                      type="button"
                      className="btn btn-icon btn-sm"
                      onClick={() => move(idx, idx - 1)}
                      disabled={idx === 0 || isRunning}
                      title="Move up"
                    >
                      <ChevronUpIcon />
                    </button>
                    <button
                      type="button"
                      className="btn btn-icon btn-sm"
                      onClick={() => move(idx, idx + 1)}
                      disabled={idx === items.length - 1 || isRunning}
                      title="Move down"
                    >
                      <ChevronDownIcon />
                    </button>
                    <button
                      type="button"
                      className="btn btn-icon btn-sm btn-danger-ghost"
                      onClick={() => remove(idx)}
                      disabled={isRunning}
                      title="Remove"
                    >
                      <TrashIcon />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}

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
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={isRunning}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={handleMerge}
            disabled={items.length < 2 || isRunning}
          >
            Combine &amp; Save…
          </button>
        </div>
      </div>
    </div>
  );
}

void busy;
