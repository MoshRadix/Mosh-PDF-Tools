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
