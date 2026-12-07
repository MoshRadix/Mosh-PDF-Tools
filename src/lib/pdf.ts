// PDF.js is used strictly for rendering. All mutations happen in Rust.
import * as pdfjs from "pdfjs-dist";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { ipc } from "./ipc";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

/** PDF points -> CSS pixels at 100% zoom (matches Preview / Acrobat "actual size"). */
export const CSS_UNITS = 96 / 72;
const MAX_CANVAS_PIXELS = 16_777_216;

export interface PageSize {
  /** Unrotated width/height in PDF points. */
  width: number;
  height: number;
  /** The page's intrinsic /Rotate value. */
  rotate: number;
}

export interface Source {
  id: string;
  path: string;
  name: string;
  size: number;
  pageCount: number;
  pdf: PDFDocumentProxy;
  sizes: PageSize[];
}

const sources = new Map<string, Source>();
const widgetCache = new Map<string, PdfWidget[]>();

export function getSource(id: string): Source | undefined {
  return sources.get(id);
}

/** Opens a PDF: Rust parses it (lopdf) and PDF.js loads the same bytes for rendering. */
export async function loadSource(path: string): Promise<Source> {
  const info = await ipc.openPdf(path);
  try {
    const bytes = await ipc.readPdfBytes(path);
    const pdf = await pdfjs.getDocument({
      data: new Uint8Array(bytes),
      isEvalSupported: false,
      cMapUrl: "/pdfjs/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "/pdfjs/standard_fonts/",
    }).promise;

    const sizes = await Promise.all(
      Array.from({ length: pdf.numPages }, async (_, i) => {
        const page = await pdf.getPage(i + 1);
        const [x0, y0, x1, y1] = page.view;
        return { width: Math.abs(x1 - x0), height: Math.abs(y1 - y0), rotate: page.rotate };
      }),
    );

    const src: Source = { ...info, pageCount: pdf.numPages, pdf, sizes };
    sources.set(src.id, src);
    return src;
  } catch (e) {
    ipc.closeSources([info.id]).catch(() => {});
    throw e;
  }
}

export function releaseSources(ids: string[]) {
  const existing = ids.filter((id) => sources.has(id));
  if (!existing.length) return;
  for (const id of existing) {
    const src = sources.get(id)!;
    sources.delete(id);
    src.pdf.destroy().catch(() => {});
    clearThumbCache(id);
    for (const key of widgetCache.keys()) {
      if (key.startsWith(id + ":")) widgetCache.delete(key);
    }
  }
  ipc.closeSources(existing).catch(() => {});
}

// ---------------------------------------------------------------------------
// Rendering & Form/Annotation Overlays
// ---------------------------------------------------------------------------

export interface RenderHandle {
  promise: Promise<HTMLCanvasElement>;
  cancel(): void;
}

/**
 * Renders a page into a fresh canvas whose backing store is sized for
 * `cssWidth` CSS pixels at the device pixel ratio. The caller swaps it in
 * when done, so zooming never flashes a blank canvas.
 */
export function renderPage(
  sourceId: string,
  index: number,
  extraRotation: number,
  cssScale: number,
): RenderHandle {
  let task: RenderTask | null = null;
  let cancelled = false;
  const promise = (async () => {
    const src = sources.get(sourceId);
    if (!src) throw new Error("source released");
    const page = await src.pdf.getPage(index + 1);
    if (cancelled) throw new Error("cancelled");
    const rotation = (((page.rotate + extraRotation) % 360) + 360) % 360;
    const base = page.getViewport({ scale: cssScale, rotation });
    let ratio = window.devicePixelRatio || 1;
    const pixels = base.width * base.height * ratio * ratio;
    if (pixels > MAX_CANVAS_PIXELS) ratio = Math.sqrt(MAX_CANVAS_PIXELS / (base.width * base.height));
    const viewport = page.getViewport({ scale: cssScale * ratio, rotation });
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    const ctx = canvas.getContext("2d", { alpha: false })!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    task = page.render({ canvasContext: ctx, viewport });
    await task.promise;
    return canvas;
  })();
  return {
    promise,
    cancel() {
      cancelled = true;
      task?.cancel();
    },
  };
}

export interface PdfWidget {
  id: string;
  fieldName: string;
  fieldType: "Tx" | "Btn" | "Ch" | string;
  rect: [number, number, number, number];
  fieldValue: string | string[] | boolean | null;
  checkBox?: boolean;
  radioButton?: boolean;
  buttonValue?: string;
  multiLine?: boolean;
  readOnly?: boolean;
  combo?: boolean;
  multiSelect?: boolean;
  options?: Array<{ exportValue: string; displayValue: string }>;
  defaultAppearanceData?: { fontSize?: number };
}

export async function getPageOverlayData(
  sourceId: string,
  index: number,
  extraRotation: number,
  cssScale: number,
): Promise<{ viewport: pdfjs.PageViewport; widgets: PdfWidget[] } | null> {
  const src = sources.get(sourceId);
  if (!src) return null;
  const page = await src.pdf.getPage(index + 1);
  const rotation = (((page.rotate + extraRotation) % 360) + 360) % 360;
  const viewport = page.getViewport({ scale: cssScale, rotation });
  const cacheKey = `${sourceId}:${index}`;
  const cached = widgetCache.get(cacheKey);
  if (cached) {
    return { viewport, widgets: cached };
  }
  const rawAnnots = await page.getAnnotations({ intent: "display" });
  const widgets: PdfWidget[] = [];
  for (const a of rawAnnots) {
    if (a.subtype === "Widget" && a.fieldName && Array.isArray(a.rect) && a.rect.length === 4) {
      widgets.push({
        id: String(a.id ?? `${a.fieldName}-${widgets.length}`),
        fieldName: String(a.fieldName),
        fieldType: String(a.fieldType ?? "Tx"),
        rect: a.rect as [number, number, number, number],
        fieldValue: a.fieldValue ?? null,
        checkBox: Boolean(a.checkBox),
        radioButton: Boolean(a.radioButton),
        buttonValue: a.buttonValue != null ? String(a.buttonValue) : undefined,
        multiLine: Boolean(a.multiLine),
        readOnly: Boolean(a.readOnly),
        combo: Boolean(a.combo),
        multiSelect: Boolean(a.multiSelect),
        options: Array.isArray(a.options) ? a.options : undefined,
        defaultAppearanceData: a.defaultAppearanceData,
      });
    }
  }
  widgetCache.set(cacheKey, widgets);
  return { viewport, widgets };
}

export function blankPageViewport(width: number, height: number, rotation: number, cssScale: number) {
  const rot = (((rotation % 360) + 360) % 360);
  const rad = (rot * Math.PI) / 180;
  const sin = Math.sin(rad);
  const cos = Math.cos(rad);
  const w = rot % 180 === 0 ? width : height;
  const h = rot % 180 === 0 ? height : width;
  return {
    width: w * cssScale,
    height: h * cssScale,
    convertToViewportPoint(x: number, y: number): [number, number] {
      const cx = x - width / 2;
      const cy = y - height / 2;
      const rx = cx * cos + cy * sin + w / 2;
      const ry = -cx * sin + cy * cos + h / 2;
      return [rx * cssScale, (h - ry) * cssScale];
    },
    convertToPdfPoint(vx: number, vy: number): [number, number] {
      const rx = vx / cssScale - w / 2;
      const ry = h - vy / cssScale - h / 2;
      const x = rx * cos - ry * sin + width / 2;
      const y = rx * sin + ry * cos + height / 2;
      return [x, y];
    },
    convertToViewportRectangle(rect: [number, number, number, number]): [number, number, number, number] {
      const [x1, y1] = this.convertToViewportPoint(rect[0], rect[1]);
      const [x2, y2] = this.convertToViewportPoint(rect[2], rect[3]);
      return [x1, y1, x2, y2];
    },
  };
}

// ---------------------------------------------------------------------------
// Thumbnails: rendered once per (source, page, rotation), cached as blob URLs,
// with a small concurrency limit so the main viewer stays responsive.
// ---------------------------------------------------------------------------

const THUMB_CSS_WIDTH = 150;
const thumbCache = new Map<string, string>();
const thumbPending = new Map<string, Promise<string>>();
const queue: Array<() => void> = [];
let active = 0;
const MAX_ACTIVE = 3;

function pump() {
  while (active < MAX_ACTIVE && queue.length) {
    active++;
    queue.shift()!();
  }
}

function clearThumbCache(sourceId: string) {
  for (const [key, url] of thumbCache) {
    if (key.startsWith(sourceId + ":")) {
      URL.revokeObjectURL(url);
      thumbCache.delete(key);
    }
  }
}

export function peekThumbnail(sourceId: string, index: number, rotation: number): string | undefined {
  return thumbCache.get(`${sourceId}:${index}:${rotation}`);
}

export function getThumbnail(sourceId: string, index: number, rotation: number): Promise<string> {
  const key = `${sourceId}:${index}:${rotation}`;
  const hit = thumbCache.get(key);
  if (hit) return Promise.resolve(hit);
  const pending = thumbPending.get(key);
  if (pending) return pending;

  const p = new Promise<string>((resolve, reject) => {
    queue.push(async () => {
      try {
        const src = sources.get(sourceId);
        if (!src) throw new Error("source released");
        const size = src.sizes[index];
        const quarter = (((size.rotate + rotation) % 360) + 360) % 360;
        const w = quarter % 180 === 0 ? size.width : size.height;
        const scale = THUMB_CSS_WIDTH / w;
        const canvas = await renderPage(sourceId, index, rotation, scale).promise;
        const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/webp", 0.84));
        if (!blob) throw new Error("thumbnail encoding failed");
        const url = URL.createObjectURL(blob);
        thumbCache.set(key, url);
        resolve(url);
      } catch (e) {
        reject(e);
      } finally {
        thumbPending.delete(key);
        active--;
        pump();
      }
    });
    pump();
  });
  thumbPending.set(key, p);
  return p;
}
