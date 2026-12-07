import { useEffect, useMemo, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import * as pdfjs from "pdfjs-dist";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { suggestedSavePath, toPageSpecs, type OpenDoc } from "../lib/docState";
import { baseName, formatBytes } from "../lib/format";
import {
  DEFAULT_PRINT_SETTINGS,
  errorMessage,
  ipc,
  type TileOptions,
  type TileOrientation,
} from "../lib/ipc";
import { toast } from "../lib/stores";
import { ArrowLeftIcon, ArrowRightIcon, CloseIcon, GridIcon, PrintIcon, SaveIcon } from "./Icons";

interface TilePrintModalProps {
  doc: OpenDoc;
  onClose: () => void;
}

const MM_TO_PT = 72 / 25.4;
const A4_W = 595.276;
const A4_H = 841.89;
const MAX_PRINT_CANVAS_PIXELS = 16_000_000;

interface ComputedGrid {
  cols: number;
  rows: number;
  orientation: "portrait" | "landscape";
  tileW: number;
  tileH: number;
  contentW: number;
  contentH: number;
  stepW: number;
  stepH: number;
  scaledW: number;
  scaledH: number;
}

function computeTileGridForPage(
  srcW: number,
  srcH: number,
  scalePercent: number,
  orientation: TileOrientation,
  overlapMm: number,
  marginMm: number,
): ComputedGrid {
  const scale = Math.max(0.1, Math.min(20, scalePercent / 100));
  const scaledW = srcW * scale;
  const scaledH = srcH * scale;
  const overlapPt = Math.max(0, Math.min(25, overlapMm)) * MM_TO_PT;
  const marginPt = Math.max(0, Math.min(25, marginMm)) * MM_TO_PT;

  const calc = (tw: number, th: number) => {
    const contentW = Math.max(72, tw - 2 * marginPt);
    const contentH = Math.max(72, th - 2 * marginPt);
    const stepW = Math.max(36, contentW - overlapPt);
    const stepH = Math.max(36, contentH - overlapPt);
    const cols = scaledW <= contentW + 0.5 ? 1 : 1 + Math.ceil((scaledW - contentW) / stepW);
    const rows = scaledH <= contentH + 0.5 ? 1 : 1 + Math.ceil((scaledH - contentH) / stepH);
    return { cols, rows, tileW: tw, tileH: th, contentW, contentH, stepW, stepH };
  };

  if (orientation === "portrait") {
    return { ...calc(A4_W, A4_H), orientation: "portrait", scaledW, scaledH };
  }
  if (orientation === "landscape") {
    return { ...calc(A4_H, A4_W), orientation: "landscape", scaledW, scaledH };
  }

  const p = calc(A4_W, A4_H);
  const l = calc(A4_H, A4_W);
  if (l.cols * l.rows < p.cols * p.rows) {
    return { ...l, orientation: "landscape", scaledW, scaledH };
  }
  return { ...p, orientation: "portrait", scaledW, scaledH };
}

export function TilePrintModal({ doc, onClose }: TilePrintModalProps) {
  const [scaleMode, setScaleMode] = useState<"original" | "custom">("original");
  const [customScale, setCustomScale] = useState(200);
  const [orientation, setOrientation] = useState<TileOrientation>("auto");
  const [overlapMm, setOverlapMm] = useState(10);
  const [marginMm, setMarginMm] = useState(5);
  const [showGuides, setShowGuides] = useState(true);
  const [rangeMode, setRangeMode] = useState<"current" | "all">("current");
  const [excludedSet, setExcludedSet] = useState<Set<string>>(() => new Set());

  const [printers, setPrinters] = useState<string[]>([]);
  const [defaultPrinter, setDefaultPrinter] = useState<string | null>(null);
  const [selectedPrinter, setSelectedPrinter] = useState<string | null>(null);

  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [composing, setComposing] = useState(true);
  const [composeError, setComposeError] = useState<string | null>(null);

  const [previewPageIdx, setPreviewPageIdx] = useState(
    Math.max(0, Math.min(doc.pages.length - 1, doc.currentPage)),
  );
  const [allPageDims, setAllPageDims] = useState<Array<{ w: number; h: number }>>([]);
  const [previewCssSize, setPreviewCssSize] = useState<{ w: number; h: number }>({ w: 260, h: 360 });
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [busyAction, setBusyAction] = useState<"export" | "print" | null>(null);
  const [printProgress, setPrintProgress] = useState<{ current: number; total: number } | null>(null);
  const cancelRef = useRef(false);

  const effectiveScale = scaleMode === "original" ? 100 : customScale;

  // Load printers & last selected printer.
  useEffect(() => {
    let alive = true;
    Promise.all([ipc.getPrintSettings(), ipc.listPrinters()])
      .then(([saved, plist]) => {
        if (!alive) return;
        setPrinters(plist.printers);
        setDefaultPrinter(plist.defaultPrinter);
        const resolved =
          saved.printerName && plist.printers.includes(saved.printerName)
            ? saved.printerName
            : plist.defaultPrinter && plist.printers.includes(plist.defaultPrinter)
              ? plist.defaultPrinter
              : plist.printers[0] ?? null;
        setSelectedPrinter(resolved);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // Compose active document once for live PDF.js preview.
  useEffect(() => {
    let alive = true;
    let loaded: PDFDocumentProxy | null = null;
    setComposing(true);
    setComposeError(null);

    ipc
      .composePrintPdf(toPageSpecs(doc.pages), doc.formValues, doc.formFontSize, doc.formFontSizes)
      .then((bytes) =>
        pdfjs.getDocument({
          data: new Uint8Array(bytes),
          isEvalSupported: false,
          cMapUrl: "/pdfjs/cmaps/",
          cMapPacked: true,
          standardFontDataUrl: "/pdfjs/standard_fonts/",
        }).promise,
      )
      .then(async (pdf) => {
        if (!alive) {
          pdf.destroy().catch(() => {});
          return;
        }
        const dims: Array<{ w: number; h: number }> = [];
        for (let i = 1; i <= pdf.numPages; i++) {
          const p = await pdf.getPage(i);
          const vp = p.getViewport({ scale: 1 });
          dims.push({ w: vp.width, h: vp.height });
        }
        if (!alive) {
          pdf.destroy().catch(() => {});
          return;
        }
        loaded = pdf;
        setAllPageDims(dims);
        setPdfDoc(pdf);
        setComposing(false);
      })
      .catch((e) => {
        if (!alive) return;
        setComposeError(errorMessage(e));
        setComposing(false);
      });

    return () => {
      alive = false;
      if (loaded) loaded.destroy().catch(() => {});
    };
  }, [doc]);

  const activeIndices = useMemo(() => {
    if (rangeMode === "all") {
      return Array.from({ length: doc.pages.length }, (_, i) => i);
    }
    return [Math.max(0, Math.min(doc.pages.length - 1, doc.currentPage))];
  }, [rangeMode, doc.pages.length, doc.currentPage]);

  useEffect(() => {
    if (!activeIndices.includes(previewPageIdx)) {
      setPreviewPageIdx(activeIndices[0] ?? 0);
    }
  }, [activeIndices, previewPageIdx]);

  const currentDims = allPageDims[previewPageIdx] ?? { w: A4_W, h: A4_H };
  const isOversized =
    Math.min(currentDims.w, currentDims.h) > A4_W + 2 ||
    Math.max(currentDims.w, currentDims.h) > A4_H + 2;

  const currentGrid = useMemo(
    () =>
      computeTileGridForPage(
        currentDims.w,
        currentDims.h,
        effectiveScale,
        orientation,
        overlapMm,
        marginMm,
      ),
    [currentDims.w, currentDims.h, effectiveScale, orientation, overlapMm, marginMm],
  );

  // Compute total output A4 sheets across selected pages minus excluded tiles.
  const totalSummary = useMemo(() => {
    let total = 0;
    let excludedCount = 0;
    for (const idx of activeIndices) {
      const dims = allPageDims[idx] ?? { w: A4_W, h: A4_H };
      const g = computeTileGridForPage(
        dims.w,
        dims.h,
        effectiveScale,
        orientation,
        overlapMm,
        marginMm,
      );
      for (let r = 0; r < g.rows; r++) {
        for (let c = 0; c < g.cols; c++) {
          if (excludedSet.has(`${idx}:${r}:${c}`)) {
            excludedCount++;
          } else {
            total++;
          }
        }
      }
    }
    return { total, excludedCount };
  }, [activeIndices, allPageDims, effectiveScale, orientation, overlapMm, marginMm, excludedSet]);

  // Render preview page into canvas.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!pdfDoc || !canvas) return;
    let cancelled = false;

    (async () => {
      const page = await pdfDoc.getPage(previewPageIdx + 1);
      if (cancelled) return;
      const vp1 = page.getViewport({ scale: 1 });
      const maxW = 340;
      const maxH = 380;
      const cssScale = Math.min(maxW / vp1.width, maxH / vp1.height);
      const cssW = Math.max(80, Math.round(vp1.width * cssScale));
      const cssH = Math.max(80, Math.round(vp1.height * cssScale));
      setPreviewCssSize({ w: cssW, h: cssH });

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);

      const ctx = canvas.getContext("2d", { alpha: false });
      if (!ctx) return;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await page.render({
        canvasContext: ctx,
        viewport: page.getViewport({ scale: cssScale * dpr }),
      }).promise;
    })().catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [pdfDoc, previewPageIdx]);

  const toggleTile = (r: number, c: number) => {
    const key = `${previewPageIdx}:${r}:${c}`;
    setExcludedSet((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const buildTileOptions = (): TileOptions => ({
    pageIndices: activeIndices,
    scalePercent: effectiveScale,
    orientation,
    overlapMm,
    marginMm,
    showGuides,
    excludedTiles: Array.from(excludedSet),
  });

  const handleFitGridPreset = (targetCols: number, targetRows: number) => {
    const marginPt = Math.max(0, Math.min(25, marginMm)) * MM_TO_PT;
    const overlapPt = Math.max(0, Math.min(25, overlapMm)) * MM_TO_PT;
    const tw = orientation === "landscape" ? A4_H : A4_W;
    const th = orientation === "landscape" ? A4_W : A4_H;
    const contentW = Math.max(72, tw - 2 * marginPt);
    const contentH = Math.max(72, th - 2 * marginPt);
    const stepW = Math.max(36, contentW - overlapPt);
    const stepH = Math.max(36, contentH - overlapPt);
    const maxW = contentW + (targetCols - 1) * stepW;
    const maxH = contentH + (targetRows - 1) * stepH;
    const pct = Math.floor(Math.min(maxW / currentDims.w, maxH / currentDims.h) * 100);
    setScaleMode("custom");
    setCustomScale(Math.max(100, Math.min(1000, pct)));
  };

  const handleExportPdf = async () => {
    if (totalSummary.total === 0) return;
    const outPath = await save({
      defaultPath: suggestedSavePath(doc, "-tiled-a4"),
      filters: [{ name: "PDF Document", extensions: ["pdf"] }],
    });
    if (!outPath) return;

    setBusyAction("export");
    try {
      const res = await ipc.generateTiledPdf(
        toPageSpecs(doc.pages),
        doc.formValues,
        doc.formFontSize,
        doc.formFontSizes,
        buildTileOptions(),
        outPath,
      );
      toast(
        "success",
        "Tiled A4 PDF exported",
        `${baseName(res.path)} • ${res.summary.totalSheets} A4 pages • ${formatBytes(res.size)}`,
      );
      onClose();
    } catch (e) {
      toast("error", "Tile export failed", errorMessage(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDirectPrint = async () => {
    if (totalSummary.total === 0 || !selectedPrinter) return;
    setBusyAction("print");
    cancelRef.current = false;
    setPrintProgress({ current: 0, total: totalSummary.total });

    let tiledPdf: PDFDocumentProxy | null = null;
    let jobId: string | null = null;
    try {
      const bytes = await ipc.generateTiledPdfBytes(
        toPageSpecs(doc.pages),
        doc.formValues,
        doc.formFontSize,
        doc.formFontSizes,
        buildTileOptions(),
      );
      tiledPdf = await pdfjs.getDocument({
        data: new Uint8Array(bytes),
        isEvalSupported: false,
        cMapUrl: "/pdfjs/cmaps/",
        cMapPacked: true,
        standardFontDataUrl: "/pdfjs/standard_fonts/",
      }).promise;

      const printSettings = {
        ...DEFAULT_PRINT_SETTINGS,
        printerName: selectedPrinter,
        paperSize: "a4" as const,
        orientation: "auto" as const,
        fitMode: "actual" as const,
        marginMm: 0,
        centerMode: "both" as const,
      };
      await ipc.savePrintSettings(printSettings);
      jobId = await ipc.beginPrintJob(`${doc.title} (Poster A4)`, printSettings);

      for (let i = 1; i <= tiledPdf.numPages; i++) {
        if (cancelRef.current) {
          await ipc.cancelPrintJob(jobId);
          jobId = null;
          toast("info", "Poster print cancelled");
          return;
        }
        setPrintProgress({ current: i, total: tiledPdf.numPages });
        const page = await tiledPdf.getPage(i);
        const vp1 = page.getViewport({ scale: 1 });
        let renderScale = 300 / 72;
        const rawPixels = vp1.width * renderScale * (vp1.height * renderScale);
        if (rawPixels > MAX_PRINT_CANVAS_PIXELS) {
          renderScale *= Math.sqrt(MAX_PRINT_CANVAS_PIXELS / rawPixels);
        }
        const vp = page.getViewport({ scale: renderScale });
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(vp.width));
        canvas.height = Math.max(1, Math.round(vp.height));
        const ctx = canvas.getContext("2d", { alpha: false });
        if (!ctx) throw new Error("Could not create print canvas.");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport: vp }).promise;

        const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
        if (!blob) throw new Error("Failed to encode A4 tile.");
        const pngBytes = new Uint8Array(await blob.arrayBuffer());
        await ipc.printJobPage(jobId, pngBytes, vp1.width, vp1.height);
      }

      await ipc.endPrintJob(jobId);
      jobId = null;
      toast(
        "success",
        "Poster sent to printer",
        `${tiledPdf.numPages} A4 ${tiledPdf.numPages === 1 ? "sheet" : "sheets"} → ${selectedPrinter}`,
      );
      onClose();
    } catch (e) {
      if (jobId) ipc.cancelPrintJob(jobId).catch(() => {});
      toast("error", "Poster print failed", errorMessage(e));
    } finally {
      if (tiledPdf) tiledPdf.destroy().catch(() => {});
      setBusyAction(null);
      setPrintProgress(null);
    }
  };

  const isBusy = busyAction !== null;
  const activeStepIdx = activeIndices.indexOf(previewPageIdx);

  return (
    <div className="modal-backdrop" onClick={() => !isBusy && onClose()}>
      <div
        className="modal-card tile-modal"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Poster / Tile Printing"
      >
        <div className="modal-header">
          <div className="modal-title-row">
            <GridIcon />
            <h2>Poster / Tile Print (A4)</h2>
          </div>
          <button
            type="button"
            className="btn btn-icon btn-sm"
            onClick={() => (busyAction === "print" ? (cancelRef.current = true) : onClose())}
            disabled={busyAction === "export"}
            aria-label="Close"
          >
            <CloseIcon />
          </button>
        </div>

        <div className="modal-body tile-modal-body">
          {/* Left: Interactive Tile Grid Overlay Preview */}
          <div className="tile-preview-pane">
            <div className="tile-preview-stage">
              {composing ? (
                <div className="print-preview-status">Preparing document…</div>
              ) : composeError ? (
                <div className="print-preview-status is-error">{composeError}</div>
              ) : (
                <div
                  className="tile-preview-canvas-wrap"
                  style={{ width: previewCssSize.w, height: previewCssSize.h }}
                >
                  <canvas ref={canvasRef} className="tile-preview-canvas" />
                  <div className="tile-grid-overlay" aria-label="Tile selection grid">
                    {Array.from({ length: currentGrid.rows }, (_, r) =>
                      Array.from({ length: currentGrid.cols }, (_, c) => {
                        const leftPct = ((c * currentGrid.stepW) / currentGrid.scaledW) * 100;
                        const topPct = ((r * currentGrid.stepH) / currentGrid.scaledH) * 100;
                        const wPct = Math.min(
                          100 - leftPct,
                          (currentGrid.contentW / currentGrid.scaledW) * 100,
                        );
                        const hPct = Math.min(
                          100 - topPct,
                          (currentGrid.contentH / currentGrid.scaledH) * 100,
                        );
                        const excluded = excludedSet.has(`${previewPageIdx}:${r}:${c}`);
                        return (
                          <button
                            key={`${r}-${c}`}
                            type="button"
                            className={`tile-cell ${excluded ? "is-excluded" : ""}`}
                            style={{
                              left: `${leftPct}%`,
                              top: `${topPct}%`,
                              width: `${wPct}%`,
                              height: `${hPct}%`,
                            }}
                            onClick={() => toggleTile(r, c)}
                            title={
                              excluded
                                ? `R${r + 1}C${c + 1} (Excluded — click to include)`
                                : `R${r + 1}C${c + 1} (Click to exclude blank tile)`
                            }
                          >
                            <span className="tile-cell-label">
                              R{r + 1}C{c + 1}
                              {excluded ? " (Off)" : ""}
                            </span>
                          </button>
                        );
                      }),
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="tile-preview-footer">
              <div className="tile-status-row">
                <span className="pill pill-accent tile-badge">
                  Output: {totalSummary.total} A4 {totalSummary.total === 1 ? "page" : "pages"} (
                  {currentGrid.cols} × {currentGrid.rows})
                </span>
                <span className="pill tile-badge">
                  {Math.round(currentDims.w / MM_TO_PT)} × {Math.round(currentDims.h / MM_TO_PT)} mm
                  {" → "}A4 {currentGrid.orientation === "portrait" ? "Portrait" : "Landscape"}
                </span>
              </div>

              {activeIndices.length > 1 && (
                <div className="print-preview-pager">
                  <button
                    type="button"
                    className="btn btn-icon btn-sm"
                    disabled={activeStepIdx <= 0}
                    onClick={() => setPreviewPageIdx(activeIndices[Math.max(0, activeStepIdx - 1)])}
                    title="Previous page"
                  >
                    <ArrowLeftIcon />
                  </button>
                  <span className="print-preview-page-label">
                    Source Page {previewPageIdx + 1} of {activeIndices.length}
                  </span>
                  <button
                    type="button"
                    className="btn btn-icon btn-sm"
                    disabled={activeStepIdx >= activeIndices.length - 1}
                    onClick={() =>
                      setPreviewPageIdx(
                        activeIndices[Math.min(activeIndices.length - 1, activeStepIdx + 1)],
                      )
                    }
                    title="Next page"
                  >
                    <ArrowRightIcon />
                  </button>
                </div>
              )}
              <div className="print-preview-meta">
                Click any tile in the preview to exclude blank sheets from output.
              </div>
            </div>
          </div>

          {/* Right: Tiling Controls */}
          <div className="print-options-pane">
            <div className="print-field">
              <div className="tile-label-row">
                <span>Scaling Mode</span>
                {isOversized && (
                  <span className="pill pill-accent tile-badge">Oversized (&gt; A4) • 100% Recommended</span>
                )}
              </div>
              <div className="segmented segmented-sm">
                <button
                  type="button"
                  className={scaleMode === "original" ? "is-active" : ""}
                  disabled={isBusy}
                  onClick={() => setScaleMode("original")}
                >
                  Original Size (100%)
                </button>
                <button
                  type="button"
                  className={scaleMode === "custom" ? "is-active" : ""}
                  disabled={isBusy}
                  onClick={() => setScaleMode("custom")}
                >
                  Custom Zoom (%)
                </button>
              </div>
            </div>

            {scaleMode === "custom" && (
              <div className="tile-zoom-box">
                <div className="tile-zoom-row">
                  <input
                    type="range"
                    min={100}
                    max={1000}
                    step={5}
                    value={Math.min(1000, customScale)}
                    disabled={isBusy}
                    onChange={(e) => setCustomScale(Number(e.target.value))}
                  />
                  <input
                    type="number"
                    min={100}
                    max={2000}
                    value={customScale}
                    disabled={isBusy}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v)) {
                        setCustomScale(Math.max(100, Math.min(2000, Math.round(v))));
                      }
                    }}
                  />
                  <span className="tile-unit">%</span>
                </div>
                <div className="tile-presets">
                  {[
                    { label: "2×2 A4", c: 2, r: 2 },
                    { label: "3×3 A4", c: 3, r: 3 },
                    { label: "3×4 A4", c: 3, r: 4 },
                  ].map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={isBusy}
                      onClick={() => handleFitGridPreset(p.c, p.r)}
                    >
                      {p.label}
                    </button>
                  ))}
                  {[150, 200, 300].map((pct) => (
                    <button
                      key={pct}
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={isBusy}
                      onClick={() => setCustomScale(pct)}
                    >
                      {pct}%
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="print-row-2">
              <div className="print-field">
                <span>A4 Orientation</span>
                <div className="segmented segmented-sm">
                  {(
                    [
                      ["auto", "Auto"],
                      ["portrait", "Portrait"],
                      ["landscape", "Landscape"],
                    ] as Array<[TileOrientation, string]>
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={orientation === val ? "is-active" : ""}
                      disabled={isBusy}
                      onClick={() => setOrientation(val)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="print-field">
                <span>Page Range</span>
                <div className="segmented segmented-sm">
                  <button
                    type="button"
                    className={rangeMode === "current" ? "is-active" : ""}
                    disabled={isBusy}
                    onClick={() => setRangeMode("current")}
                  >
                    Current ({doc.currentPage + 1})
                  </button>
                  <button
                    type="button"
                    className={rangeMode === "all" ? "is-active" : ""}
                    disabled={isBusy}
                    onClick={() => setRangeMode("all")}
                  >
                    All ({doc.pages.length})
                  </button>
                </div>
              </div>
            </div>

            <div className="print-row-2">
              <label className="print-field">
                <span>Overlap (mm)</span>
                <input
                  type="number"
                  min={0}
                  max={25}
                  step={1}
                  value={overlapMm}
                  disabled={isBusy}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isFinite(v)) setOverlapMm(Math.max(0, Math.min(25, v)));
                  }}
                />
              </label>

              <label className="print-field">
                <span>Printer Margin (mm)</span>
                <input
                  type="number"
                  min={0}
                  max={25}
                  step={1}
                  value={marginMm}
                  disabled={isBusy}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isFinite(v)) setMarginMm(Math.max(0, Math.min(25, v)));
                  }}
                />
              </label>
            </div>

            <label className="print-checkbox">
              <input
                type="checkbox"
                checked={showGuides}
                disabled={isBusy}
                onChange={(e) => setShowGuides(e.target.checked)}
              />
              <span>Draw dashed cut/overlap lines &amp; tile labels (R1C1)</span>
            </label>

            <label className="print-field">
              <span>Printer (for Direct Print)</span>
              <select
                value={selectedPrinter ?? ""}
                disabled={isBusy || printers.length === 0}
                onChange={(e) => setSelectedPrinter(e.target.value || null)}
              >
                {printers.length === 0 ? (
                  <option value="">No printers found</option>
                ) : (
                  printers.map((p) => (
                    <option key={p} value={p}>
                      {p === defaultPrinter ? `${p} (Default)` : p}
                    </option>
                  ))
                )}
              </select>
            </label>

            {busyAction === "print" && printProgress && (
              <div className="print-progress">
                <div className="print-progress-text">
                  Printing A4 tile {printProgress.current} of {printProgress.total}…
                </div>
                <div className="print-progress-bar">
                  <div
                    className="print-progress-fill"
                    style={{
                      width: `${Math.round((printProgress.current / Math.max(1, printProgress.total)) * 100)}%`,
                    }}
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="modal-footer print-modal-footer">
          <button
            type="button"
            className="btn btn-secondary"
            disabled={isBusy || excludedSet.size === 0}
            onClick={() => setExcludedSet(new Set())}
          >
            Include All Tiles ({excludedSet.size} off)
          </button>
          <div className="print-footer-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => (busyAction === "print" ? (cancelRef.current = true) : onClose())}
              disabled={busyAction === "export"}
            >
              {busyAction === "print" ? "Cancel" : "Close"}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={isBusy || composing || Boolean(composeError) || totalSummary.total === 0}
              onClick={handleExportPdf}
            >
              <SaveIcon />
              <span>{busyAction === "export" ? "Exporting…" : "Export Tiled A4 PDF"}</span>
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={
                isBusy ||
                composing ||
                Boolean(composeError) ||
                totalSummary.total === 0 ||
                !selectedPrinter
              }
              onClick={handleDirectPrint}
            >
              <PrintIcon />
              <span>
                {busyAction === "print" ? "Printing…" : `Direct Print (${totalSummary.total} A4)`}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
