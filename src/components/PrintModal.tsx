import { useEffect, useMemo, useRef, useState } from "react";
import * as pdfjs from "pdfjs-dist";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { toPageSpecs, type OpenDoc } from "../lib/docState";
import {
  DEFAULT_PRINT_SETTINGS,
  errorMessage,
  ipc,
  type PaperSize,
  type PrintCenterMode,
  type PrintColorMode,
  type PrintDuplex,
  type PrintFitMode,
  type PrintGridMode,
  type PrintOrientation,
  type PrintSettings,
} from "../lib/ipc";
import { toast } from "../lib/stores";
import { ArrowLeftIcon, ArrowRightIcon, CloseIcon, PrintIcon, RotateCwIcon } from "./Icons";

interface PrintModalProps {
  doc: OpenDoc;
  onClose: () => void;
}

const MM_TO_PT = 72 / 25.4;
const MAX_PRINT_CANVAS_PIXELS = 16_000_000;

const PAPER_DIMENSIONS_PT: Record<Exclude<PaperSize, "auto">, { w: number; h: number; label: string }> = {
  a4: { w: 595.28, h: 841.89, label: "A4 (210 × 297 mm)" },
  a3: { w: 841.89, h: 1190.55, label: "A3 (297 × 420 mm)" },
  a5: { w: 419.53, h: 595.28, label: "A5 (148 × 210 mm)" },
  letter: { w: 612, h: 792, label: "Letter (8.5 × 11 in)" },
  legal: { w: 612, h: 1008, label: "Legal (8.5 × 14 in)" },
};

function parsePageRange(input: string, maxPage: number): { pages: number[]; error: string | null } {
  const trimmed = input.trim();
  if (!trimmed) return { pages: [], error: "Enter page numbers or ranges (e.g. 1-3, 5)." };
  const set = new Set<number>();
  for (const part of trimmed.split(",")) {
    const token = part.trim();
    if (!token) continue;
    if (token.includes("-")) {
      const [aRaw, bRaw, ...rest] = token.split("-");
      if (rest.length > 0) return { pages: [], error: `Invalid range '${token}'.` };
      const a = Number(aRaw.trim());
      const b = Number(bRaw.trim());
      if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < 1) {
        return { pages: [], error: `Invalid range '${token}'.` };
      }
      if (a > maxPage || b > maxPage) {
        return { pages: [], error: `Page out of bounds (1–${maxPage}).` };
      }
      const start = Math.min(a, b);
      const end = Math.max(a, b);
      for (let p = start; p <= end; p++) set.add(p);
    } else {
      const n = Number(token);
      if (!Number.isInteger(n) || n < 1) {
        return { pages: [], error: `Invalid page '${token}'.` };
      }
      if (n > maxPage) {
        return { pages: [], error: `Page ${n} exceeds ${maxPage}.` };
      }
      set.add(n);
    }
  }
  const pages = Array.from(set).sort((a, b) => a - b);
  if (pages.length === 0) return { pages: [], error: "No valid pages selected." };
  return { pages, error: null };
}

function resolvePaperBox(
  paperSize: PaperSize,
  orientation: PrintOrientation,
  srcW: number,
  srcH: number,
): { w: number; h: number } {
  let baseW: number;
  let baseH: number;
  if (paperSize === "auto") {
    baseW = Math.min(srcW, srcH);
    baseH = Math.max(srcW, srcH);
  } else {
    const dim = PAPER_DIMENSIONS_PT[paperSize];
    baseW = dim.w;
    baseH = dim.h;
  }

  const useLandscape =
    orientation === "landscape" || (orientation === "auto" && srcW > srcH);
  return useLandscape
    ? { w: Math.max(baseW, baseH), h: Math.min(baseW, baseH) }
    : { w: Math.min(baseW, baseH), h: Math.max(baseW, baseH) };
}

function resolveGrid(
  settings: PrintSettings,
  paperW: number,
  paperH: number,
  srcW: number,
  srcH: number,
): {
  cols: number;
  rows: number;
  marginPt: number;
  gapPt: number;
  cellW: number;
  cellH: number;
} {
  const marginPt = Math.max(0, settings.marginMm) * MM_TO_PT;
  const gapPt = Math.max(0, settings.gridGapMm) * MM_TO_PT;
  const availW = Math.max(1, paperW - 2 * marginPt);
  const availH = Math.max(1, paperH - 2 * marginPt);

  let cols = 1;
  let rows = 1;
  if (settings.gridMode === "auto") {
    const refScale =
      settings.fitMode === "custom" ? Math.max(10, Math.min(400, settings.customScale)) / 100 : 1;
    const itemW = Math.max(1, srcW * refScale);
    const itemH = Math.max(1, srcH * refScale);
    cols = Math.min(20, Math.max(1, Math.floor((availW + gapPt) / (itemW + gapPt))));
    rows = Math.min(20, Math.max(1, Math.floor((availH + gapPt) / (itemH + gapPt))));
  } else if (settings.gridMode === "custom") {
    cols = Math.min(20, Math.max(1, Math.round(settings.gridCols)));
    rows = Math.min(20, Math.max(1, Math.round(settings.gridRows)));
  }

  const totalGapX = gapPt * Math.max(0, cols - 1);
  const totalGapY = gapPt * Math.max(0, rows - 1);
  const cellW = Math.max(1, (availW - totalGapX) / cols);
  const cellH = Math.max(1, (availH - totalGapY) / rows);

  return { cols, rows, marginPt, gapPt, cellW, cellH };
}

function computeScale(
  fitMode: PrintFitMode,
  customScale: number,
  cellW: number,
  cellH: number,
  srcW: number,
  srcH: number,
): number {
  switch (fitMode) {
    case "shrink":
      return Math.min(1, cellW / srcW, cellH / srcH);
    case "actual":
      return 1;
    case "custom":
      return Math.max(10, Math.min(400, customScale)) / 100;
    case "fit":
    default:
      return Math.min(cellW / srcW, cellH / srcH);
  }
}

export function PrintModal({ doc, onClose }: PrintModalProps) {
  const [settings, setSettings] = useState<PrintSettings>(DEFAULT_PRINT_SETTINGS);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [printers, setPrinters] = useState<string[]>([]);
  const [defaultPrinter, setDefaultPrinter] = useState<string | null>(null);
  const [loadingPrinters, setLoadingPrinters] = useState(true);

  const [rangeMode, setRangeMode] = useState<"all" | "current" | "custom">("all");
  const [customRange, setCustomRange] = useState(`1-${doc.pages.length}`);

  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [composing, setComposing] = useState(true);
  const [composeError, setComposeError] = useState<string | null>(null);

  const [previewIdx, setPreviewIdx] = useState(0);
  const [pageDims, setPageDims] = useState<{ w: number; h: number }>({ w: 595.28, h: 841.89 });
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const cachedPreviewRef = useRef<{ key: string; canvas: HTMLCanvasElement } | null>(null);

  const [printing, setPrinting] = useState(false);
  const [printProgress, setPrintProgress] = useState<{ current: number; total: number } | null>(null);
  const cancelRef = useRef(false);
  const activeJobIdRef = useRef<string | null>(null);

  // Load saved print settings & available printers.
  useEffect(() => {
    let alive = true;
    Promise.all([ipc.getPrintSettings(), ipc.listPrinters()])
      .then(([saved, plist]) => {
        if (!alive) return;
        setPrinters(plist.printers);
        setDefaultPrinter(plist.defaultPrinter);

        const resolvedPrinter =
          saved.printerName && plist.printers.includes(saved.printerName)
            ? saved.printerName
            : plist.defaultPrinter && plist.printers.includes(plist.defaultPrinter)
              ? plist.defaultPrinter
              : plist.printers[0] ?? saved.printerName ?? null;

        setSettings({
          ...DEFAULT_PRINT_SETTINGS,
          ...saved,
          printerName: resolvedPrinter,
        });
        setSettingsLoaded(true);
        setLoadingPrinters(false);
      })
      .catch((e) => {
        if (!alive) return;
        setSettingsLoaded(true);
        setLoadingPrinters(false);
        toast("error", "Could not load printers", errorMessage(e));
      });
    return () => {
      alive = false;
    };
  }, []);

  // Persist settings whenever user changes them (after initial load).
  useEffect(() => {
    if (!settingsLoaded) return;
    const timer = window.setTimeout(() => {
      ipc.savePrintSettings(settings).catch(() => {});
    }, 150);
    return () => window.clearTimeout(timer);
  }, [settings, settingsLoaded]);

  // Compose the active document (including unsaved edits, annotations, signatures, stamps) into a PDF for preview & printing.
  useEffect(() => {
    let alive = true;
    let loadedPdf: PDFDocumentProxy | null = null;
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
      .then((pdf) => {
        if (!alive) {
          pdf.destroy().catch(() => {});
          return;
        }
        loadedPdf = pdf;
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
      if (loadedPdf) loadedPdf.destroy().catch(() => {});
    };
  }, [doc]);

  const { selectedPages, rangeError } = useMemo(() => {
    if (rangeMode === "all") {
      return {
        selectedPages: Array.from({ length: doc.pages.length }, (_, i) => i + 1),
        rangeError: null,
      };
    }
    if (rangeMode === "current") {
      const p = Math.max(1, Math.min(doc.pages.length, doc.currentPage + 1));
      return { selectedPages: [p], rangeError: null };
    }
    const parsed = parsePageRange(customRange, doc.pages.length);
    return { selectedPages: parsed.pages, rangeError: parsed.error };
  }, [rangeMode, customRange, doc.pages.length, doc.currentPage]);

  useEffect(() => {
    if (previewIdx >= selectedPages.length) {
      setPreviewIdx(Math.max(0, selectedPages.length - 1));
    }
  }, [selectedPages.length, previewIdx]);

  const previewPageNum = selectedPages[previewIdx] ?? 1;

  // Render live print preview onto the preview canvas.
  useEffect(() => {
    const canvas = previewCanvasRef.current;
    if (!pdfDoc || !canvas) return;
    let cancelled = false;

    (async () => {
      const page = await pdfDoc.getPage(previewPageNum);
      if (cancelled) return;

      const vp1 = page.getViewport({ scale: 1 });
      setPageDims({ w: vp1.width, h: vp1.height });

      const paper = resolvePaperBox(settings.paperSize, settings.orientation, vp1.width, vp1.height);
      const grid = resolveGrid(settings, paper.w, paper.h, vp1.width, vp1.height);
      const scale = computeScale(
        settings.fitMode,
        settings.customScale,
        grid.cellW,
        grid.cellH,
        vp1.width,
        vp1.height,
      );

      // Fit paper sheet into preview box (~300 x 360 CSS px).
      const boxMaxW = 300;
      const boxMaxH = 360;
      const previewZoom = Math.min(boxMaxW / paper.w, boxMaxH / paper.h);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);

      const sheetCssW = Math.max(60, Math.round(paper.w * previewZoom));
      const sheetCssH = Math.max(60, Math.round(paper.h * previewZoom));
      canvas.style.width = `${sheetCssW}px`;
      canvas.style.height = `${sheetCssH}px`;
      canvas.width = Math.round(sheetCssW * dpr);
      canvas.height = Math.round(sheetCssH * dpr);

      // Render PDF page to offscreen canvas (or reuse cached raster when dimensions match).
      const drawW = vp1.width * scale * previewZoom * dpr;
      const drawH = vp1.height * scale * previewZoom * dpr;
      const offW = Math.max(1, Math.round(drawW));
      const offH = Math.max(1, Math.round(drawH));
      const cacheKey = `${previewPageNum}:${offW}x${offH}`;
      let offscreen: HTMLCanvasElement;
      if (cachedPreviewRef.current?.key === cacheKey) {
        offscreen = cachedPreviewRef.current.canvas;
      } else {
        offscreen = document.createElement("canvas");
        offscreen.width = offW;
        offscreen.height = offH;
        const offCtx = offscreen.getContext("2d", { alpha: false });
        if (!offCtx) return;
        offCtx.fillStyle = "#ffffff";
        offCtx.fillRect(0, 0, offW, offH);

        const renderScale = Math.max(0.1, drawW / vp1.width);
        await page.render({
          canvasContext: offCtx,
          viewport: page.getViewport({ scale: renderScale }),
        }).promise;
        if (cancelled) return;
        cachedPreviewRef.current = { key: cacheKey, canvas: offscreen };
      }

      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      // White paper background
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      // Draw scaled page into each grid cell positioned according to centerMode & margins
      const pxPerPt = previewZoom * dpr;
      const mPx = grid.marginPt * pxPerPt;
      const gapPx = grid.gapPt * pxPerPt;
      const cellPxW = grid.cellW * pxPerPt;
      const cellPxH = grid.cellH * pxPerPt;
      const centerH = settings.centerMode === "both" || settings.centerMode === "horizontal";
      const centerV = settings.centerMode === "both" || settings.centerMode === "vertical";

      ctx.save();
      if (settings.colorMode === "grayscale") {
        ctx.filter = "grayscale(100%)";
      }
      if (settings.marginMm > 0) {
        ctx.beginPath();
        ctx.rect(mPx, mPx, Math.max(1, canvas.width - 2 * mPx), Math.max(1, canvas.height - 2 * mPx));
        ctx.clip();
      }
      for (let r = 0; r < grid.rows; r++) {
        for (let c = 0; c < grid.cols; c++) {
          const cellLeft = mPx + c * (cellPxW + gapPx);
          const cellTop = mPx + r * (cellPxH + gapPx);
          const destX = centerH ? cellLeft + (cellPxW - offscreen.width) / 2 : cellLeft;
          const destY = centerV ? cellTop + (cellPxH - offscreen.height) / 2 : cellTop;
          ctx.save();
          ctx.beginPath();
          ctx.rect(cellLeft, cellTop, cellPxW, cellPxH);
          ctx.clip();
          ctx.drawImage(offscreen, destX, destY);
          ctx.restore();
        }
      }
      ctx.restore();

      // Subtle dashed cell guides when printing multiple copies per sheet
      if (settings.gridMode !== "off") {
        ctx.save();
        ctx.strokeStyle = "rgba(94, 92, 230, 0.28)";
        ctx.lineWidth = Math.max(1, dpr);
        ctx.setLineDash([3 * dpr, 3 * dpr]);
        for (let r = 0; r < grid.rows; r++) {
          for (let c = 0; c < grid.cols; c++) {
            const cellLeft = mPx + c * (cellPxW + gapPx);
            const cellTop = mPx + r * (cellPxH + gapPx);
            ctx.strokeRect(cellLeft, cellTop, cellPxW, cellPxH);
          }
        }
        ctx.restore();
      } else if (settings.marginMm > 0) {
        ctx.save();
        ctx.strokeStyle = "rgba(94, 92, 230, 0.35)";
        ctx.lineWidth = Math.max(1, dpr);
        ctx.setLineDash([4 * dpr, 3 * dpr]);
        ctx.strokeRect(mPx, mPx, Math.max(1, canvas.width - 2 * mPx), Math.max(1, canvas.height - 2 * mPx));
        ctx.restore();
      }
    })().catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [pdfDoc, previewPageNum, settings]);

  const previewSummary = useMemo(() => {
    const paper = resolvePaperBox(settings.paperSize, settings.orientation, pageDims.w, pageDims.h);
    const grid = resolveGrid(settings, paper.w, paper.h, pageDims.w, pageDims.h);
    const scale = computeScale(
      settings.fitMode,
      settings.customScale,
      grid.cellW,
      grid.cellH,
      pageDims.w,
      pageDims.h,
    );
    const srcMmW = Math.round(pageDims.w / MM_TO_PT);
    const srcMmH = Math.round(pageDims.h / MM_TO_PT);
    const outMmW = Math.round(paper.w / MM_TO_PT);
    const outMmH = Math.round(paper.h / MM_TO_PT);
    const gridInfo =
      settings.gridMode !== "off"
        ? ` • ${grid.cols} × ${grid.rows} (${grid.cols * grid.rows}/sheet)`
        : "";
    return `Doc: ${srcMmW} × ${srcMmH} mm → Paper: ${outMmW} × ${outMmH} mm${gridInfo} • Scale: ${Math.round(scale * 100)}%`;
  }, [settings, pageDims]);

  const handlePrint = async () => {
    if (!pdfDoc || selectedPages.length === 0 || rangeError) return;
    setPrinting(true);
    cancelRef.current = false;
    setPrintProgress({ current: 0, total: selectedPages.length });

    let jobId: string | null = null;
    try {
      await ipc.savePrintSettings(settings);
      jobId = await ipc.beginPrintJob(doc.title, settings);
      activeJobIdRef.current = jobId;

      for (let i = 0; i < selectedPages.length; i++) {
        if (cancelRef.current) {
          await ipc.cancelPrintJob(jobId);
          activeJobIdRef.current = null;
          toast("info", "Print cancelled");
          return;
        }

        const pageNum = selectedPages[i];
        setPrintProgress({ current: i + 1, total: selectedPages.length });

        const page = await pdfDoc.getPage(pageNum);
        const vp1 = page.getViewport({ scale: 1 });

        // Render at 300 DPI, capped to MAX_PRINT_CANVAS_PIXELS for safety.
        let renderScale = 300 / 72;
        const rawPixels = vp1.width * renderScale * (vp1.height * renderScale);
        if (rawPixels > MAX_PRINT_CANVAS_PIXELS) {
          renderScale *= Math.sqrt(MAX_PRINT_CANVAS_PIXELS / rawPixels);
        }

        const vp = page.getViewport({ scale: renderScale });
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(vp.width));
        canvas.height = Math.max(1, Math.round(vp.height));
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Could not create print canvas context.");

        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport: vp }).promise;

        const blob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob(resolve, "image/png"),
        );
        if (!blob) throw new Error("Failed to encode page for printing.");
        const pngBytes = new Uint8Array(await blob.arrayBuffer());

        await ipc.printJobPage(jobId, pngBytes, vp1.width, vp1.height);
      }

      await ipc.endPrintJob(jobId);
      activeJobIdRef.current = null;
      toast(
        "success",
        "Sent to printer",
        `${selectedPages.length} ${selectedPages.length === 1 ? "page" : "pages"} → ${settings.printerName ?? "Default printer"}`,
      );
      onClose();
    } catch (e) {
      if (jobId) {
        ipc.cancelPrintJob(jobId).catch(() => {});
        activeJobIdRef.current = null;
      }
      toast("error", "Print failed", errorMessage(e));
    } finally {
      setPrinting(false);
      setPrintProgress(null);
    }
  };

  const handleCancelPrint = () => {
    if (printing) {
      cancelRef.current = true;
    } else {
      onClose();
    }
  };

  const handleResetDefaults = () => {
    setSettings((prev) => ({
      ...DEFAULT_PRINT_SETTINGS,
      printerName: prev.printerName,
    }));
  };

  return (
    <div className="modal-backdrop" onClick={() => !printing && onClose()}>
      <div
        className="modal-card modal-card-wide print-modal"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Print PDF"
      >
        <div className="modal-header">
          <div className="modal-title-row">
            <PrintIcon />
            <h2>Print PDF</h2>
          </div>
          <button
            type="button"
            className="btn btn-icon btn-sm"
            onClick={handleCancelPrint}
            disabled={printing}
            aria-label="Close"
          >
            <CloseIcon />
          </button>
        </div>

        <div className="modal-body print-modal-body">
          {/* Left: Live Paper & Scaling Preview */}
          <div className="print-preview-pane">
            <div className="print-preview-stage">
              {composing ? (
                <div className="print-preview-status">Preparing document…</div>
              ) : composeError ? (
                <div className="print-preview-status is-error">{composeError}</div>
              ) : (
                <canvas ref={previewCanvasRef} className="print-preview-sheet" />
              )}
            </div>

            <div className="print-preview-footer">
              <div className="print-preview-pager">
                <button
                  type="button"
                  className="btn btn-icon btn-sm"
                  disabled={previewIdx <= 0 || selectedPages.length <= 1}
                  onClick={() => setPreviewIdx((i) => Math.max(0, i - 1))}
                  title="Previous page in range"
                >
                  <ArrowLeftIcon />
                </button>
                <span className="print-preview-page-label">
                  Page {previewPageNum} ({previewIdx + 1} of {Math.max(1, selectedPages.length)})
                </span>
                <button
                  type="button"
                  className="btn btn-icon btn-sm"
                  disabled={previewIdx >= selectedPages.length - 1 || selectedPages.length <= 1}
                  onClick={() => setPreviewIdx((i) => Math.min(selectedPages.length - 1, i + 1))}
                  title="Next page in range"
                >
                  <ArrowRightIcon />
                </button>
              </div>
              <div className="print-preview-meta">{previewSummary}</div>
            </div>
          </div>

          {/* Right: Print Settings */}
          <div className="print-options-pane">
            <div className="print-field">
              <span>Printer</span>
              <div className="print-printer-row">
                <select
                  value={settings.printerName ?? ""}
                  disabled={loadingPrinters || printing || printers.length === 0}
                  onChange={(e) =>
                    setSettings((s) => ({ ...s, printerName: e.target.value || null }))
                  }
                >
                  {printers.length === 0 ? (
                    <option value="">
                      {loadingPrinters ? "Loading printers…" : "No printers found"}
                    </option>
                  ) : (
                    printers.map((p) => (
                      <option key={p} value={p}>
                        {p === defaultPrinter ? `${p} (Default)` : p}
                      </option>
                    ))
                  )}
                </select>
                <button
                  type="button"
                  className="btn btn-secondary btn-icon"
                  disabled={loadingPrinters || printing}
                  title="Refresh printer list"
                  aria-label="Refresh printer list"
                  onClick={() => {
                    setLoadingPrinters(true);
                    ipc
                      .listPrinters()
                      .then((plist) => {
                        setPrinters(plist.printers);
                        setDefaultPrinter(plist.defaultPrinter);
                        setSettings((s) => {
                          const valid = s.printerName && plist.printers.includes(s.printerName);
                          return {
                            ...s,
                            printerName: valid
                              ? s.printerName
                              : plist.defaultPrinter ?? plist.printers[0] ?? null,
                          };
                        });
                      })
                      .catch((e) => toast("error", "Could not refresh printers", errorMessage(e)))
                      .finally(() => setLoadingPrinters(false));
                  }}
                >
                  <RotateCwIcon width={14} height={14} />
                </button>
              </div>
            </div>

            <div className="print-field">
              <span>Pages</span>
              <div className="segmented segmented-sm">
                <button
                  type="button"
                  className={rangeMode === "all" ? "is-active" : ""}
                  disabled={printing}
                  onClick={() => setRangeMode("all")}
                >
                  All ({doc.pages.length})
                </button>
                <button
                  type="button"
                  className={rangeMode === "current" ? "is-active" : ""}
                  disabled={printing}
                  onClick={() => setRangeMode("current")}
                >
                  Current ({doc.currentPage + 1})
                </button>
                <button
                  type="button"
                  className={rangeMode === "custom" ? "is-active" : ""}
                  disabled={printing}
                  onClick={() => setRangeMode("custom")}
                >
                  Custom
                </button>
              </div>
              {rangeMode === "custom" && (
                <div className="print-custom-range">
                  <input
                    type="text"
                    value={customRange}
                    disabled={printing}
                    placeholder={`e.g. 1-3, 5 (max ${doc.pages.length})`}
                    onChange={(e) => setCustomRange(e.target.value)}
                  />
                  {rangeError && <span className="print-field-error">{rangeError}</span>}
                </div>
              )}
            </div>

            <div className="print-row-2">
              <label className="print-field">
                <span>Paper Size</span>
                <select
                  value={settings.paperSize}
                  disabled={printing}
                  onChange={(e) =>
                    setSettings((s) => ({ ...s, paperSize: e.target.value as PaperSize }))
                  }
                >
                  <option value="a4">A4 (210 × 297 mm)</option>
                  <option value="a3">A3 (297 × 420 mm)</option>
                  <option value="a5">A5 (148 × 210 mm)</option>
                  <option value="letter">Letter (8.5 × 11 in)</option>
                  <option value="legal">Legal (8.5 × 14 in)</option>
                  <option value="auto">Auto (Match Document)</option>
                </select>
              </label>

              <div className="print-field">
                <span>Orientation</span>
                <div className="segmented segmented-sm">
                  {(
                    [
                      ["portrait", "Portrait"],
                      ["landscape", "Landscape"],
                      ["auto", "Auto"],
                    ] as Array<[PrintOrientation, string]>
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={settings.orientation === val ? "is-active" : ""}
                      disabled={printing}
                      onClick={() => setSettings((s) => ({ ...s, orientation: val }))}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="print-row-2">
              <label className="print-field">
                <span>Scaling &amp; Fit</span>
                <select
                  value={settings.fitMode}
                  disabled={printing}
                  onChange={(e) =>
                    setSettings((s) => ({ ...s, fitMode: e.target.value as PrintFitMode }))
                  }
                >
                  <option value="fit">Fit to Page (Auto Resize)</option>
                  <option value="shrink">Shrink Oversized Pages</option>
                  <option value="actual">Actual Size (100%)</option>
                  <option value="custom">Custom Scale (%)</option>
                </select>
              </label>

              {settings.fitMode === "custom" ? (
                <label className="print-field">
                  <span>Scale (%)</span>
                  <input
                    type="number"
                    min={10}
                    max={400}
                    value={settings.customScale}
                    disabled={printing}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v)) {
                        setSettings((s) => ({ ...s, customScale: Math.max(10, Math.min(400, Math.round(v))) }));
                      }
                    }}
                  />
                </label>
              ) : (
                <label className="print-field">
                  <span>Margins</span>
                  <select
                    value={String(settings.marginMm)}
                    disabled={printing}
                    onChange={(e) =>
                      setSettings((s) => ({ ...s, marginMm: Number(e.target.value) }))
                    }
                  >
                    <option value="0">None (0 mm)</option>
                    <option value="5">Minimal (5 mm)</option>
                    <option value="10">Normal (10 mm)</option>
                    <option value="15">Wide (15 mm)</option>
                  </select>
                </label>
              )}
            </div>

            {settings.fitMode === "custom" && (
              <label className="print-field">
                <span>Margins</span>
                <select
                  value={String(settings.marginMm)}
                  disabled={printing}
                  onChange={(e) =>
                    setSettings((s) => ({ ...s, marginMm: Number(e.target.value) }))
                  }
                >
                  <option value="0">None (0 mm)</option>
                  <option value="5">Minimal (5 mm)</option>
                  <option value="10">Normal (10 mm)</option>
                  <option value="15">Wide (15 mm)</option>
                </select>
              </label>
            )}

            <div className="print-field">
              <span>Center on Paper</span>
              <div className="segmented segmented-sm">
                {(
                  [
                    ["both", "Both"],
                    ["horizontal", "Horizontal"],
                    ["vertical", "Vertical"],
                    ["none", "None"],
                  ] as Array<[PrintCenterMode, string]>
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    className={settings.centerMode === val ? "is-active" : ""}
                    disabled={printing}
                    onClick={() => setSettings((s) => ({ ...s, centerMode: val }))}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="print-field">
              <span>Copies per Sheet (Labels / Grid)</span>
              <div className="segmented segmented-sm">
                {(
                  [
                    ["off", "Single (1)"],
                    ["auto", "Automatic"],
                    ["custom", "Custom Grid"],
                  ] as Array<[PrintGridMode, string]>
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    className={settings.gridMode === val ? "is-active" : ""}
                    disabled={printing}
                    onClick={() => setSettings((s) => ({ ...s, gridMode: val }))}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {settings.gridMode !== "off" && (
                <div className={settings.gridMode === "custom" ? "print-row-3" : "print-field"}>
                  {settings.gridMode === "custom" && (
                    <>
                      <label className="print-field">
                        <span>Per Row (Cols)</span>
                        <input
                          type="number"
                          min={1}
                          max={20}
                          value={settings.gridCols}
                          disabled={printing}
                          onChange={(e) => {
                            const v = Number(e.target.value);
                            if (Number.isFinite(v)) {
                              setSettings((s) => ({
                                ...s,
                                gridCols: Math.max(1, Math.min(20, Math.round(v))),
                              }));
                            }
                          }}
                        />
                      </label>
                      <label className="print-field">
                        <span>Per Col (Rows)</span>
                        <input
                          type="number"
                          min={1}
                          max={20}
                          value={settings.gridRows}
                          disabled={printing}
                          onChange={(e) => {
                            const v = Number(e.target.value);
                            if (Number.isFinite(v)) {
                              setSettings((s) => ({
                                ...s,
                                gridRows: Math.max(1, Math.min(20, Math.round(v))),
                              }));
                            }
                          }}
                        />
                      </label>
                    </>
                  )}
                  <label className="print-field">
                    <span>Gap (mm)</span>
                    <input
                      type="number"
                      min={0}
                      max={50}
                      step={0.5}
                      value={settings.gridGapMm}
                      disabled={printing}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        if (Number.isFinite(v)) {
                          setSettings((s) => ({
                            ...s,
                            gridGapMm: Math.max(0, Math.min(50, v)),
                          }));
                        }
                      }}
                    />
                  </label>
                </div>
              )}
            </div>

            <div className="print-row-3">
              <label className="print-field">
                <span>Copies</span>
                <input
                  type="number"
                  min={1}
                  max={999}
                  value={settings.copies}
                  disabled={printing}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isFinite(v)) {
                      setSettings((s) => ({ ...s, copies: Math.max(1, Math.min(999, Math.round(v))) }));
                    }
                  }}
                />
              </label>

              <label className="print-field">
                <span>Color</span>
                <select
                  value={settings.colorMode}
                  disabled={printing}
                  onChange={(e) =>
                    setSettings((s) => ({ ...s, colorMode: e.target.value as PrintColorMode }))
                  }
                >
                  <option value="color">Color</option>
                  <option value="grayscale">Grayscale</option>
                </select>
              </label>

              <label className="print-field">
                <span>Two-Sided</span>
                <select
                  value={settings.duplex}
                  disabled={printing}
                  onChange={(e) =>
                    setSettings((s) => ({ ...s, duplex: e.target.value as PrintDuplex }))
                  }
                >
                  <option value="simplex">One-sided</option>
                  <option value="long">Long edge</option>
                  <option value="short">Short edge</option>
                </select>
              </label>
            </div>

            {settings.copies > 1 && (
              <label className="print-checkbox">
                <input
                  type="checkbox"
                  checked={settings.collate}
                  disabled={printing}
                  onChange={(e) => setSettings((s) => ({ ...s, collate: e.target.checked }))}
                />
                <span>Collate copies (1, 2, 3… then 1, 2, 3…)</span>
              </label>
            )}

            {printing && printProgress && (
              <div className="print-progress">
                <div className="print-progress-text">
                  Sending page {printProgress.current} of {printProgress.total} to printer…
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
            onClick={handleResetDefaults}
            disabled={printing}
            title="Reset paper size to A4 Portrait with Fit to Page"
          >
            Reset to A4 Portrait
          </button>
          <div className="print-footer-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleCancelPrint}
            >
              {printing ? "Cancel Print" : "Close"}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={
                printing ||
                composing ||
                Boolean(composeError) ||
                Boolean(rangeError) ||
                selectedPages.length === 0 ||
                printers.length === 0
              }
              onClick={handlePrint}
            >
              <PrintIcon />
              <span>
                {printing
                  ? "Printing…"
                  : `Print (${selectedPages.length} ${selectedPages.length === 1 ? "page" : "pages"})`}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
