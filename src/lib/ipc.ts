// Typed bindings for the Rust #[tauri::command] handlers.
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface PdfInfo {
  id: string;
  path: string;
  name: string;
  size: number;
  pageCount: number;
}

export interface MetadataEntry {
  key: string;
  value: string;
}

export interface PdfProperties {
  name: string;
  path: string;
  size: number;
  pageCount: number;
  pdfVersion: string;
  hasForms: boolean;
  annotationCount: number;
  title?: string | null;
  author?: string | null;
  subject?: string | null;
  keywords?: string | null;
  creator?: string | null;
  producer?: string | null;
  creationDate?: string | null;
  modDate?: string | null;
  customMetadata: MetadataEntry[];
}

export interface SaveResult {
  path: string;
  size: number;
  pageCount: number;
}

export type Preset = "low" | "medium" | "high";

export interface CompressEstimate {
  jobId: string;
  preset: Preset;
  originalSize: number;
  compressedSize: number;
  savedBytes: number;
  savedPercent: number;
  stats: {
    imagesTotal: number;
    imagesOptimized: number;
    streamsRecompressed: number;
    duplicatesRemoved: number;
  };
}

export interface SignatureItem {
  id: string;
  name: string;
  base64Png: string;
}

export interface StampItem {
  id: string;
  text: string;
  color: [number, number, number];
  roundedBorder: boolean;
}

export type PaperSize = "a4" | "a3" | "a5" | "letter" | "legal" | "auto";
export type PrintOrientation = "portrait" | "landscape" | "auto";
export type PrintFitMode = "fit" | "shrink" | "actual" | "custom";
export type PrintCenterMode = "both" | "horizontal" | "vertical" | "none";
export type PrintGridMode = "off" | "auto" | "custom";
export type PrintDuplex = "simplex" | "long" | "short";
export type PrintColorMode = "color" | "grayscale";

export interface PrintSettings {
  printerName: string | null;
  paperSize: PaperSize;
  orientation: PrintOrientation;
  fitMode: PrintFitMode;
  customScale: number;
  marginMm: number;
  centerMode: PrintCenterMode;
  gridMode: PrintGridMode;
  gridCols: number;
  gridRows: number;
  gridGapMm: number;
  copies: number;
  duplex: PrintDuplex;
  colorMode: PrintColorMode;
  collate: boolean;
}

export const DEFAULT_PRINT_SETTINGS: PrintSettings = {
  printerName: null,
  paperSize: "a4",
  orientation: "portrait",
  fitMode: "fit",
  customScale: 100,
  marginMm: 0,
  centerMode: "both",
  gridMode: "off",
  gridCols: 2,
  gridRows: 2,
  gridGapMm: 2,
  copies: 1,
  duplex: "simplex",
  colorMode: "color",
  collate: true,
};

export interface PrinterList {
  printers: string[];
  defaultPrinter: string | null;
}

export type TileOrientation = "auto" | "portrait" | "landscape";

export interface TileOptions {
  pageIndices: number[];
  scalePercent: number;
  orientation: TileOrientation;
  overlapMm: number;
  marginMm: number;
  showGuides: boolean;
  excludedTiles: string[];
}

export interface PageTileGrid {
  pageIndex: number;
  sourceWidthPt: number;
  sourceHeightPt: number;
  cols: number;
  rows: number;
  orientation: "portrait" | "landscape";
  tileWidthPt: number;
  tileHeightPt: number;
  includedTiles: number;
}

export interface TileSummary {
  totalSheets: number;
  grids: PageTileGrid[];
}

export interface TiledPdfResult {
  path: string;
  size: number;
  summary: TileSummary;
}

export interface DefaultViewerStatus {
  isDefault: boolean;
  canAutoSet: boolean;
  note: string;
}

export type FormValue = boolean | string | string[];

export type PageAnnotation =
  | { kind: "highlight"; rect: [number, number, number, number]; color: [number, number, number]; opacity?: number }
  | { kind: "ink"; paths: Array<Array<[number, number]>>; color: [number, number, number]; stroke_width: number }
  | {
      kind: "rect";
      rect: [number, number, number, number];
      color: [number, number, number];
      stroke_width: number;
      fill_color?: [number, number, number] | null;
    }
  | {
      kind: "text";
      rect: [number, number, number, number];
      text: string;
      font_size: number;
      color: [number, number, number];
      fill_color?: [number, number, number] | null;
    }
  | { kind: "note"; rect: [number, number, number, number]; text: string; color: [number, number, number] }
  | { kind: "signature"; rect: [number, number, number, number]; signature_id: string }
  | {
      kind: "stamp";
      rect: [number, number, number, number];
      text: string;
      color: [number, number, number];
      rounded_border: boolean;
    };

/** Page description sent to Rust for composition. */
export type PageSpec =
  | { kind: "pdf"; source: string; index: number; rotation: number; annotations?: PageAnnotation[] }
  | { kind: "blank"; width: number; height: number; rotation: number; annotations?: PageAnnotation[] };

export interface ProgressEvent {
  task: string;
  phase: string;
  current: number;
  total: number;
}

export const ipc = {
  openPdf: (path: string) => invoke<PdfInfo>("open_pdf", { path }),
  readPdfBytes: (path: string) => invoke<ArrayBuffer>("read_pdf_bytes", { path }),
  pdfInfo: (path: string) => invoke<PdfInfo>("pdf_info", { path }),
  pdfProperties: (sourceId?: string | null, path?: string | null) =>
    invoke<PdfProperties>("pdf_properties", { sourceId: sourceId ?? null, path: path ?? null }),
  closeSources: (ids: string[]) => invoke<void>("close_sources", { ids }),
  saveDocument: (
    pages: PageSpec[],
    formValues: Record<string, FormValue>,
    formFontSize: number,
    formFontSizes: Record<string, number>,
    output: string,
  ) => invoke<SaveResult>("save_document", { pages, formValues, formFontSize, formFontSizes, output }),
  deletePages: (input: string, pages: number[], output: string) =>
    invoke<SaveResult>("delete_pages", { input, pages, output }),
  mergePdfs: (paths: string[], output: string) => invoke<SaveResult>("merge_pdfs", { paths, output }),
  compressDocument: (
    pages: PageSpec[],
    formValues: Record<string, FormValue>,
    formFontSize: number,
    formFontSizes: Record<string, number>,
    preset: Preset,
  ) =>
    invoke<CompressEstimate>("compress_document", {
      pages,
      formValues,
      formFontSize,
      formFontSizes,
      preset,
    }),
  saveCompressed: (jobId: string, output: string) =>
    invoke<SaveResult>("save_compressed", { jobId, output }),
  discardCompressed: (jobId: string) => invoke<void>("discard_compressed", { jobId }),
  listSignatures: () => invoke<SignatureItem[]>("list_signatures"),
  addSignature: (path: string, name?: string) =>
    invoke<SignatureItem[]>("add_signature", { path, name }),
  deleteSignature: (id: string) => invoke<SignatureItem[]>("delete_signature", { id }),
  listStamps: () => invoke<StampItem[]>("list_stamps"),
  addStamp: (text: string, color: [number, number, number], roundedBorder: boolean) =>
    invoke<StampItem[]>("add_stamp", { text, color, roundedBorder }),
  deleteStamp: (id: string) => invoke<StampItem[]>("delete_stamp", { id }),
  takeLaunchFiles: () => invoke<string[]>("take_launch_files"),
  defaultPdfStatus: () => invoke<DefaultViewerStatus>("default_pdf_status"),
  setDefaultPdfViewer: () => invoke<DefaultViewerStatus>("set_default_pdf_viewer"),
  getPrintSettings: () => invoke<PrintSettings>("get_print_settings"),
  savePrintSettings: (settings: PrintSettings) => invoke<void>("save_print_settings", { settings }),
  listPrinters: () => invoke<PrinterList>("list_printers"),
  composePrintPdf: (
    pages: PageSpec[],
    formValues: Record<string, FormValue>,
    formFontSize: number,
    formFontSizes: Record<string, number>,
  ) => invoke<ArrayBuffer>("compose_print_pdf", { pages, formValues, formFontSize, formFontSizes }),
  beginPrintJob: (jobTitle: string, settings: PrintSettings) =>
    invoke<string>("begin_print_job", { jobTitle, settings }),
  printJobPage: (
    jobId: string,
    pngBytes: Uint8Array,
    pageWidthPt: number,
    pageHeightPt: number,
  ) =>
    invoke<void>("print_job_page", pngBytes, {
      headers: {
        "x-job-id": jobId,
        "x-page-width": String(pageWidthPt),
        "x-page-height": String(pageHeightPt),
      },
    }),
  endPrintJob: (jobId: string) => invoke<void>("end_print_job", { jobId }),
  cancelPrintJob: (jobId: string) => invoke<void>("cancel_print_job", { jobId }),
  generateTiledPdf: (
    pages: PageSpec[],
    formValues: Record<string, FormValue>,
    formFontSize: number,
    formFontSizes: Record<string, number>,
    options: TileOptions,
    output: string,
  ) =>
    invoke<TiledPdfResult>("generate_tiled_pdf", {
      pages,
      formValues,
      formFontSize,
      formFontSizes,
      options,
      output,
    }),
  generateTiledPdfBytes: (
    pages: PageSpec[],
    formValues: Record<string, FormValue>,
    formFontSize: number,
    formFontSizes: Record<string, number>,
    options: TileOptions,
  ) =>
    invoke<ArrayBuffer>("generate_tiled_pdf_bytes", {
      pages,
      formValues,
      formFontSize,
      formFontSizes,
      options,
    }),
};

export function onProgress(cb: (e: ProgressEvent) => void): Promise<UnlistenFn> {
  return listen<ProgressEvent>("pdf://progress", (e) => cb(e.payload));
}

export function errorMessage(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}
