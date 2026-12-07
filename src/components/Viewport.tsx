import { memo, useCallback, useEffect, useRef, useState } from "react";
import { effectiveSize, type DocPage, type OpenDoc, type UserAnnotation, type ZoomMode } from "../lib/docState";
import type { FormValue, SignatureItem, StampItem } from "../lib/ipc";
import { CSS_UNITS, renderPage } from "../lib/pdf";
import type { AnnotStyle, AnnotTool } from "./AnnotateBar";
import { PageOverlay } from "./PageOverlay";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  FitPageIcon,
  FitWidthIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "./Icons";

interface ViewportProps {
  doc: OpenDoc;
  zoomMode: ZoomMode;
  customScale: number;
  jumpSeq: number;
  annotateActive: boolean;
  annotTool: AnnotTool;
  annotStyle: AnnotStyle;
  selectedAnnotId: string | null;
  onSelectAnnot: (pageIndex: number, id: string | null) => void;
  signatures: SignatureItem[];
  activeSignatureId: string | null;
  stamps: StampItem[];
  activeStampId: string | null;
  onZoomChange: (mode: ZoomMode, scale?: number) => void;
  onActivePageChange: (index: number) => void;
  onJumpToPage: (index: number) => void;
  onFormChange: (fieldName: string, value: FormValue) => void;
  onFormFontSizeChange: (size: number, fieldName?: string) => void;
  onAddAnnotation: (pageIndex: number, annot: UserAnnotation) => void;
  onUpdateAnnotation: (pageIndex: number, id: string, updater: (a: UserAnnotation) => UserAnnotation) => void;
  onDeleteAnnotation: (pageIndex: number, id: string) => void;
}

interface PageCanvasProps {
  page: DocPage;
  index: number;
  cssWidth: number;
  cssHeight: number;
  pdfScale: number;
  annotateActive: boolean;
  annotTool: AnnotTool;
  annotStyle: AnnotStyle;
  selectedAnnotId: string | null;
  onSelectAnnot: (pageIndex: number, id: string | null) => void;
  signatures: SignatureItem[];
  activeSignatureId: string | null;
  stamps: StampItem[];
  activeStampId: string | null;
  formValues: Record<string, FormValue>;
  formFontSize: number;
  formFontSizes: Record<string, number>;
  onFormChange: (fieldName: string, value: FormValue) => void;
  onFocusFormField: (fieldName: string) => void;
  onWidgetsDetected: () => void;
  onAddAnnotation: (pageIndex: number, annot: UserAnnotation) => void;
  onUpdateAnnotation: (pageIndex: number, id: string, updater: (a: UserAnnotation) => UserAnnotation) => void;
  onDeleteAnnotation: (pageIndex: number, id: string) => void;
}

const PageCanvas = memo(function PageCanvas({
  page,
  index,
  cssWidth,
  cssHeight,
  pdfScale,
  annotateActive,
  annotTool,
  annotStyle,
  selectedAnnotId,
  onSelectAnnot,
  signatures,
  activeSignatureId,
  stamps,
  activeStampId,
  formValues,
  formFontSize,
  formFontSizes,
  onFormChange,
  onFocusFormField,
  onWidgetsDetected,
  onAddAnnotation,
  onUpdateAnnotation,
  onDeleteAnnotation,
}: PageCanvasProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);

  // Only render pages near the viewport so large PDFs stay snappy.
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      ([entry]) => setVisible(entry.isIntersecting),
      { rootMargin: "700px 0px" },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const prevRotRef = useRef(page.spec.rotation);
  const pdfSource = page.spec.kind === "pdf" ? page.spec.source : "";
  const pdfIndex = page.spec.kind === "pdf" ? page.spec.index : -1;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    if (!visible || page.spec.kind !== "pdf") {
      host.replaceChildren();
      return;
    }

    if (prevRotRef.current !== page.spec.rotation) {
      prevRotRef.current = page.spec.rotation;
      host.replaceChildren();
    }

    const handle = renderPage(pdfSource, pdfIndex, page.spec.rotation, pdfScale);
    let cancelled = false;

    handle.promise
      .then((canvas) => {
        if (cancelled || !hostRef.current) return;
        canvas.className = "page-canvas";
        hostRef.current.replaceChildren(canvas);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      handle.cancel();
    };
  }, [visible, page.spec.kind, pdfSource, pdfIndex, page.spec.rotation, pdfScale]);

  const handleSelectAnnot = useCallback((id: string | null) => onSelectAnnot(index, id), [onSelectAnnot, index]);
  const handleAddAnnot = useCallback((a: UserAnnotation) => onAddAnnotation(index, a), [onAddAnnotation, index]);
  const handleUpdateAnnot = useCallback(
    (id: string, up: (a: UserAnnotation) => UserAnnotation) => onUpdateAnnotation(index, id, up),
    [onUpdateAnnotation, index],
  );
  const handleDeleteAnnot = useCallback((id: string) => onDeleteAnnotation(index, id), [onDeleteAnnotation, index]);

  return (
    <div
      className="page-sheet"
      data-page-index={index}
      style={{ width: `${cssWidth}px`, height: `${cssHeight}px` }}
    >
      {page.spec.kind === "blank" ? (
        <div className="page-blank-sheet">
          <span>Blank Page</span>
        </div>
      ) : (
        <div ref={hostRef} className="page-canvas-host" />
      )}
      <PageOverlay
        page={page}
        pdfScale={pdfScale}
        annotateActive={annotateActive}
        tool={annotTool}
        annotStyle={annotStyle}
        selectedAnnotId={selectedAnnotId}
        onSelectAnnot={handleSelectAnnot}
        signatures={signatures}
        activeSignatureId={activeSignatureId}
        stamps={stamps}
        activeStampId={activeStampId}
        formValues={formValues}
        formFontSize={formFontSize}
        formFontSizes={formFontSizes}
        onFormChange={onFormChange}
        onFocusFormField={onFocusFormField}
        onWidgetsDetected={onWidgetsDetected}
        onAddAnnotation={handleAddAnnot}
        onUpdateAnnotation={handleUpdateAnnot}
        onDeleteAnnotation={handleDeleteAnnot}
      />
    </div>
  );
});

export function Viewport({
  doc,
  zoomMode,
  customScale,
  jumpSeq,
  annotateActive,
  annotTool,
  annotStyle,
  selectedAnnotId,
  onSelectAnnot,
  signatures,
  activeSignatureId,
  stamps,
  activeStampId,
  onZoomChange,
  onActivePageChange,
  onJumpToPage,
  onFormChange,
  onFormFontSizeChange,
  onAddAnnotation,
  onUpdateAnnotation,
  onDeleteAnnotation,
}: ViewportProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ width: 900, height: 700 });
  const [pageInput, setPageInput] = useState(String(doc.currentPage + 1));
  const [hasForms, setHasForms] = useState(false);
  const [focusedField, setFocusedField] = useState<string | null>(null);
  const programmaticScrollRef = useRef(false);
  const handleWidgetsDetected = useCallback(() => setHasForms(true), []);

  useEffect(() => {
    setHasForms(false);
    setFocusedField(null);
  }, [doc.id]);

  useEffect(() => {
    setPageInput(String(doc.currentPage + 1));
  }, [doc.currentPage]);

  // Measure viewport container for Fit-to-Width and Fit-to-Page.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setBox({ width, height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Compute effective zoom scale per page (1.0 = 100% actual size) so mixed
  // portrait/landscape or rotated pages never cause scroll jumping in fit modes.
  const availW = Math.max(240, box.width - 72);
  const availH = Math.max(240, box.height - 96);

  const scaleForPage = (page: DocPage) => {
    const sz = effectiveSize(page);
    if (zoomMode === "fit-width") {
      return Math.min(3.0, Math.max(0.5, availW / (sz.width * CSS_UNITS)));
    }
    if (zoomMode === "fit-page") {
      const sw = availW / (sz.width * CSS_UNITS);
      const sh = availH / (sz.height * CSS_UNITS);
      return Math.min(3.0, Math.max(0.5, Math.min(sw, sh)));
    }
    return customScale;
  };

  const currentPageObj = doc.pages[doc.currentPage] ?? doc.pages[0];
  const effectiveScale = currentPageObj ? scaleForPage(currentPageObj) : customScale;

  // Scroll to target page on jumpSeq change.
  useEffect(() => {
    if (jumpSeq === 0) return;
    const container = scrollRef.current;
    const target = container?.querySelector<HTMLElement>(`[data-page-index="${doc.currentPage}"]`);
    if (container && target) {
      programmaticScrollRef.current = true;
      target.scrollIntoView({ behavior: "smooth", block: "start" });
      const t = setTimeout(() => {
        programmaticScrollRef.current = false;
      }, 450);
      return () => clearTimeout(t);
    }
  }, [jumpSeq, doc.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Track which page is centered during manual scrolling.
  useEffect(() => {
    const container = scrollRef.current;
    if (!container) return;
    let raf = 0;
    const onScroll = () => {
      if (programmaticScrollRef.current) return;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const sheets = container.querySelectorAll<HTMLElement>("[data-page-index]");
        const mid = container.scrollTop + container.clientHeight * 0.4;
        let bestIdx = 0;
        let bestDist = Infinity;
        sheets.forEach((el) => {
          const idx = Number(el.dataset.pageIndex);
          const center = el.offsetTop + el.offsetHeight / 2;
          const dist = Math.abs(center - mid);
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = idx;
          }
        });
        if (bestIdx !== doc.currentPage) onActivePageChange(bestIdx);
      });
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      container.removeEventListener("scroll", onScroll);
    };
  }, [doc.currentPage, onActivePageChange]);

  const pct = Math.round(effectiveScale * 100);
  const stepZoom = (delta: number) => {
    const next = Math.min(3.0, Math.max(0.5, Math.round((effectiveScale + delta) * 20) / 20));
    onZoomChange("custom", next);
  };

  const commitPageJump = () => {
    const parsed = parseInt(pageInput, 10);
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= doc.pages.length) {
      onJumpToPage(parsed - 1);
    } else {
      setPageInput(String(doc.currentPage + 1));
    }
  };

  return (
    <main className="viewport-wrap">
      <div ref={scrollRef} className="viewport-scroll">
        <div className="pages-column">
          {doc.pages.map((page, idx) => {
            const { width, height } = effectiveSize(page);
            const pdfScale = scaleForPage(page) * CSS_UNITS;
            return (
              <PageCanvas
                key={page.uid}
                page={page}
                index={idx}
                cssWidth={Math.round(width * pdfScale)}
                cssHeight={Math.round(height * pdfScale)}
                pdfScale={pdfScale}
                annotateActive={annotateActive}
                annotTool={annotTool}
                annotStyle={annotStyle}
                selectedAnnotId={selectedAnnotId}
                onSelectAnnot={onSelectAnnot}
                signatures={signatures}
                activeSignatureId={activeSignatureId}
                stamps={stamps}
                activeStampId={activeStampId}
                formValues={doc.formValues}
                formFontSize={doc.formFontSize}
                formFontSizes={doc.formFontSizes}
                onFormChange={onFormChange}
                onFocusFormField={setFocusedField}
                onWidgetsDetected={handleWidgetsDetected}
                onAddAnnotation={onAddAnnotation}
                onUpdateAnnotation={onUpdateAnnotation}
                onDeleteAnnotation={onDeleteAnnotation}
              />
            );
          })}
        </div>
      </div>

      {/* Floating bottom pill bar */}
      <div className="floating-pill" role="toolbar" aria-label="Zoom and Page Controls">
        <button
          type="button"
          className="pill-btn"
          onClick={() => onJumpToPage(Math.max(0, doc.currentPage - 1))}
          disabled={doc.currentPage <= 0}
          title="Previous Page"
        >
          <ChevronUpIcon />
        </button>

        <div className="pill-page-input">
          <input
            type="text"
            inputMode="numeric"
            value={pageInput}
            onChange={(e) => setPageInput(e.target.value)}
            onBlur={commitPageJump}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                commitPageJump();
                e.currentTarget.blur();
              }
            }}
            aria-label="Current page"
          />
          <span>/ {doc.pages.length}</span>
        </div>

        <button
          type="button"
          className="pill-btn"
          onClick={() => onJumpToPage(Math.min(doc.pages.length - 1, doc.currentPage + 1))}
          disabled={doc.currentPage >= doc.pages.length - 1}
          title="Next Page"
        >
          <ChevronDownIcon />
        </button>

        <span className="pill-divider" />

        <button
          type="button"
          className="pill-btn"
          onClick={() => stepZoom(-0.15)}
          disabled={effectiveScale <= 0.5}
          title="Zoom Out"
        >
          <ZoomOutIcon />
        </button>

        <span className="pill-zoom-readout" title="Zoom level">
          {pct}%
        </span>

        <button
          type="button"
          className="pill-btn"
          onClick={() => stepZoom(0.15)}
          disabled={effectiveScale >= 3.0}
          title="Zoom In"
        >
          <ZoomInIcon />
        </button>

        <span className="pill-divider" />

        <button
          type="button"
          className={`pill-btn ${zoomMode === "fit-width" ? "is-active" : ""}`}
          onClick={() => onZoomChange("fit-width")}
          title="Fit to Width"
        >
          <FitWidthIcon />
        </button>
        <button
          type="button"
          className={`pill-btn ${zoomMode === "fit-page" ? "is-active" : ""}`}
          onClick={() => onZoomChange("fit-page")}
          title="Fit to Page"
        >
          <FitPageIcon />
        </button>

        {hasForms && (() => {
          const activeSize = focusedField
            ? (doc.formFontSizes[focusedField] ?? doc.formFontSize)
            : doc.formFontSize;
          const targetField = focusedField ?? undefined;
          return (
            <>
              <span className="pill-divider" />
              <div
                className="pill-form-font"
                title={focusedField ? `Form font size (${focusedField})` : "Default form font size"}
              >
                <span className="pill-form-label">Form</span>
                <button
                  type="button"
                  className="pill-btn"
                  onClick={() => onFormFontSizeChange(activeSize - 1, targetField)}
                  disabled={activeSize <= 6}
                  title="Decrease form font size"
                >
                  −
                </button>
                <input
                  type="number"
                  min={6}
                  max={72}
                  value={activeSize}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isFinite(v) && v >= 6 && v <= 72) {
                      onFormFontSizeChange(v, targetField);
                    }
                  }}
                  aria-label="Form font size"
                />
                <span className="pill-form-unit">pt</span>
                <button
                  type="button"
                  className="pill-btn"
                  onClick={() => onFormFontSizeChange(activeSize + 1, targetField)}
                  disabled={activeSize >= 72}
                  title="Increase form font size"
                >
                  +
                </button>
              </div>
            </>
          );
        })()}
      </div>
    </main>
  );
}
