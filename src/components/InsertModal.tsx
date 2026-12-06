import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { effectiveSize, nextUid, pagesFromSource, type DocPage, type OpenDoc } from "../lib/docState";
import { errorMessage } from "../lib/ipc";
import type { Source } from "../lib/pdf";
import { toast, withBusy } from "../lib/stores";
import { CloseIcon, FolderOpenIcon, PlusIcon } from "./Icons";

interface InsertModalProps {
  doc: OpenDoc;
  registerExternalSource: (path: string) => Promise<Source>;
  onInsert: (newPages: DocPage[], atIndex: number) => void;
  onClose: () => void;
}

export function InsertModal({ doc, registerExternalSource, onInsert, onClose }: InsertModalProps) {
  const [kind, setKind] = useState<"blank" | "pdf">("blank");
  const [position, setPosition] = useState<"before" | "after">("after");
  const [blankCount, setBlankCount] = useState(1);
  const [pageSizePreset, setPageSizePreset] = useState<"match" | "a4" | "letter">("match");
  const [pdfSource, setPdfSource] = useState<Source | null>(null);
  const [rangeText, setRangeText] = useState("");

  const anchorIdx = doc.selected.length > 0
    ? position === "before"
      ? Math.min(...doc.selected)
      : Math.max(...doc.selected)
    : doc.currentPage;

  const insertAt = position === "before" ? anchorIdx : anchorIdx + 1;

  const pickPdf = async () => {
    const selected = await open({
      multiple: false,
      filters: [{ name: "PDF Document", extensions: ["pdf"] }],
    });
    if (!selected || Array.isArray(selected)) return;
    try {
      const src = await withBusy("Loading PDF…", () => registerExternalSource(selected), true);
      setPdfSource(src);
      setRangeText(`1-${src.pageCount}`);
    } catch (e) {
      toast("error", "Could not load PDF", errorMessage(e));
    }
  };

  const handleConfirm = () => {
    if (kind === "blank") {
      const refPage = doc.pages[anchorIdx] ?? doc.pages[0];
      const matched = refPage ? effectiveSize(refPage) : { width: 595.28, height: 841.89 };
      const dims =
        pageSizePreset === "a4"
          ? { width: 595.276, height: 841.89 }
          : pageSizePreset === "letter"
            ? { width: 612, height: 792 }
            : matched;
      const count = Math.max(1, Math.min(100, blankCount));
      const pages: DocPage[] = Array.from({ length: count }, () => ({
        uid: nextUid(),
        spec: { kind: "blank", width: dims.width, height: dims.height, rotation: 0 },
        width: dims.width,
        height: dims.height,
        baseRotate: 0,
        annotations: [],
      }));
      onInsert(pages, insertAt);
      onClose();
      return;
    }

    if (!pdfSource) return;
    const all = pagesFromSource(pdfSource);
    const chosen = parsePageRange(rangeText, pdfSource.pageCount);
    if (!chosen.length) {
      toast("error", "Invalid page range", `Enter pages between 1 and ${pdfSource.pageCount}, e.g. 1-3, 5`);
      return;
    }
    const pages = chosen.map((oneBased) => ({ ...all[oneBased - 1], uid: nextUid() }));
    onInsert(pages, insertAt);
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="modal-header">
          <div className="modal-title-row">
            <PlusIcon />
            <h2>Insert Pages</h2>
          </div>
          <button type="button" className="btn btn-icon btn-sm" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>

        <div className="modal-body">
          <div className="segmented">
            <button
              type="button"
              className={kind === "blank" ? "is-active" : ""}
              onClick={() => setKind("blank")}
            >
              Blank Pages
            </button>
            <button
              type="button"
              className={kind === "pdf" ? "is-active" : ""}
              onClick={() => setKind("pdf")}
            >
              From Another PDF
            </button>
          </div>

          <div className="form-row">
            <label>Position</label>
            <div className="segmented segmented-sm">
              <button
                type="button"
                className={position === "before" ? "is-active" : ""}
                onClick={() => setPosition("before")}
              >
                Before Page {anchorIdx + 1}
              </button>
              <button
                type="button"
                className={position === "after" ? "is-active" : ""}
                onClick={() => setPosition("after")}
              >
                After Page {anchorIdx + 1}
              </button>
            </div>
          </div>

          {kind === "blank" ? (
            <>
              <div className="form-row">
                <label htmlFor="blank-count">Number of pages</label>
                <input
                  id="blank-count"
                  type="number"
                  min={1}
                  max={100}
                  value={blankCount}
                  onChange={(e) => setBlankCount(Number(e.target.value) || 1)}
                />
              </div>
              <div className="form-row">
                <label htmlFor="blank-size">Page size</label>
                <select
                  id="blank-size"
                  value={pageSizePreset}
                  onChange={(e) => setPageSizePreset(e.target.value as "match" | "a4" | "letter")}
                >
                  <option value="match">Match Page {anchorIdx + 1}</option>
                  <option value="a4">A4 (210 × 297 mm)</option>
                  <option value="letter">US Letter (8.5 × 11 in)</option>
                </select>
              </div>
            </>
          ) : (
            <>
              <div className="form-row">
                <label>Source PDF</label>
                <div className="file-pick-row">
                  <button type="button" className="btn btn-secondary" onClick={pickPdf}>
                    <FolderOpenIcon />
                    <span>{pdfSource ? pdfSource.name : "Choose PDF…"}</span>
                  </button>
                  {pdfSource && (
                    <span className="pill">{pdfSource.pageCount} pages</span>
                  )}
                </div>
              </div>
              {pdfSource && (
                <div className="form-row">
                  <label htmlFor="insert-range">Pages to insert (e.g. 1-3, 5)</label>
                  <input
                    id="insert-range"
                    type="text"
                    value={rangeText}
                    onChange={(e) => setRangeText(e.target.value)}
                    placeholder={`1-${pdfSource.pageCount}`}
                  />
                </div>
              )}
            </>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={handleConfirm}
            disabled={kind === "pdf" && !pdfSource}
          >
            Insert
          </button>
        </div>
      </div>
    </div>
  );
}

function parsePageRange(input: string, max: number): number[] {
  const out: number[] = [];
  for (const part of input.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const m = /^(\d+)\s*-\s*(\d+)$/.exec(trimmed);
    if (m) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      if (a >= 1 && b <= max && a <= b) {
        for (let i = a; i <= b; i++) out.push(i);
      } else {
        return [];
      }
    } else if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (n >= 1 && n <= max) out.push(n);
      else return [];
    } else {
      return [];
    }
  }
  return out;
}
