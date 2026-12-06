import { useCallback, useEffect, useRef, useState } from "react";
import { baseName, dirName, joinPath, stripPdfExt } from "./format";
import type { FormValue, PageAnnotation, PageSpec } from "./ipc";
import { getSource, loadSource, releaseSources, type Source } from "./pdf";

export type UserAnnotation = PageAnnotation & { id: string };

export interface DocPage {
  /** Stable React key across reorders / undo-redo. */
  uid: string;
  spec: PageSpec;
  /** Unrotated width/height in PDF points. */
  width: number;
  height: number;
  /** Source's intrinsic /Rotate (0 for blank). */
  baseRotate: number;
  /** User-added annotations on this page. */
  annotations: UserAnnotation[];
}

export interface OpenDoc {
  id: string;
  title: string;
  /** Original path on disk, if saved/opened from a file. */
  path: string | null;
  /** Disk size of the original file (for display). */
  diskSize: number | null;
  pages: DocPage[];
  past: DocPage[][];
  future: DocPage[][];
  /** Filled AcroForm field values keyed by PDF field name. */
  formValues: Record<string, FormValue>;
  /** Default font size (pt) for fillable form fields. */
  formFontSize: number;
  /** Per-field font size overrides (pt). */
  formFontSizes: Record<string, number>;
  dirty: boolean;
  /** 0-based index of the currently focused page in the viewport. */
  currentPage: number;
  /** Selected 0-based page indices in the sidebar. */
  selected: number[];
  /** Anchor index for Shift+Click range selection. */
  anchor: number | null;
}

export function toPageSpecs(pages: DocPage[]): PageSpec[] {
  return pages.map((p) => ({
    ...p.spec,
    annotations: p.annotations.map(({ id: _id, ...rest }) => rest as PageAnnotation),
  }));
}

export type ZoomMode = "fit-width" | "fit-page" | "custom";

let uidCounter = 0;
export function nextUid(): string {
  return `p-${++uidCounter}`;
}

let docCounter = 0;

export function pagesFromSource(src: Source): DocPage[] {
  return src.sizes.map((sz, index) => ({
    uid: nextUid(),
    spec: { kind: "pdf", source: src.id, index, rotation: 0 },
    width: sz.width,
    height: sz.height,
    baseRotate: sz.rotate,
    annotations: [],
  }));
}

export function effectiveSize(page: DocPage): { width: number; height: number } {
  const extra = page.spec.rotation;
  const total = (((page.baseRotate + extra) % 360) + 360) % 360;
  return total % 180 === 0
    ? { width: page.width, height: page.height }
    : { width: page.height, height: page.width };
}

export function suggestedSavePath(doc: OpenDoc, suffix = ""): string {
  if (doc.path) {
    if (!suffix) return doc.path;
    const base = stripPdfExt(baseName(doc.path));
    return joinPath(dirName(doc.path), `${base}${suffix}.pdf`);
  }
  return `${stripPdfExt(doc.title)}${suffix}.pdf`;
}

function collectSourceIds(docs: OpenDoc[]): Set<string> {
  const used = new Set<string>();
  const scan = (list: DocPage[]) => {
    for (const p of list) {
      if (p.spec.kind === "pdf") used.add(p.spec.source);
    }
  };
  for (const d of docs) {
    scan(d.pages);
    d.past.forEach(scan);
    d.future.forEach(scan);
  }
  return used;
}

export function useDocuments() {
  const [docs, setDocs] = useState<OpenDoc[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const loadedIdsRef = useRef<Set<string>>(new Set());

  const activeDoc = docs.find((d) => d.id === activeId) ?? docs[0] ?? null;

  // Release any Rust/PDF.js source that is no longer referenced by any tab or undo stack.
  useEffect(() => {
    const used = collectSourceIds(docs);
    const unused: string[] = [];
    for (const id of loadedIdsRef.current) {
      if (!used.has(id)) {
        unused.push(id);
        loadedIdsRef.current.delete(id);
      }
    }
    if (unused.length) releaseSources(unused);
  }, [docs]);

  const openFiles = useCallback(async (paths: string[]): Promise<OpenDoc[]> => {
    const opened: OpenDoc[] = [];
    for (const path of paths) {
      const existing = docs.find((d) => d.path === path && !d.dirty);
      if (existing) {
        setActiveId(existing.id);
        opened.push(existing);
        continue;
      }
      const src = await loadSource(path);
      loadedIdsRef.current.add(src.id);
      const doc: OpenDoc = {
        id: `doc-${++docCounter}`,
        title: src.name,
        path: src.path,
        diskSize: src.size,
        pages: pagesFromSource(src),
        past: [],
        future: [],
        formValues: {},
        formFontSize: 12,
        formFontSizes: {},
        dirty: false,
        currentPage: 0,
        selected: [0],
        anchor: 0,
      };
      opened.push(doc);
      setDocs((prev) => [...prev, doc]);
      setActiveId(doc.id);
    }
    return opened;
  }, [docs]);

  const updateDoc = useCallback((id: string, fn: (doc: OpenDoc) => OpenDoc) => {
    setDocs((prev) => prev.map((d) => (d.id === id ? fn(d) : d)));
  }, []);

  const commitPages = useCallback(
    (id: string, nextPages: DocPage[], nextSelected?: number[], nextCurrent?: number) => {
      updateDoc(id, (doc) => {
        const clampedCurrent = Math.max(
          0,
          Math.min(nextCurrent ?? doc.currentPage, nextPages.length - 1),
        );
        const sel = (nextSelected ?? doc.selected).filter((i) => i >= 0 && i < nextPages.length);
        return {
          ...doc,
          past: [...doc.past.slice(-39), doc.pages],
          pages: nextPages,
          future: [],
          dirty: true,
          currentPage: clampedCurrent,
          selected: sel.length ? sel : [clampedCurrent],
          anchor: sel[0] ?? clampedCurrent,
        };
      });
    },
    [updateDoc],
  );

  const undo = useCallback(
    (id: string) => {
      updateDoc(id, (doc) => {
        if (!doc.past.length) return doc;
        const previous = doc.past[doc.past.length - 1];
        const past = doc.past.slice(0, -1);
        const currentPage = Math.min(doc.currentPage, previous.length - 1);
        return {
          ...doc,
          past,
          pages: previous,
          future: [doc.pages, ...doc.future].slice(0, 40),
          dirty: true,
          currentPage,
          selected: [currentPage],
          anchor: currentPage,
        };
      });
    },
    [updateDoc],
  );

  const redo = useCallback(
    (id: string) => {
      updateDoc(id, (doc) => {
        if (!doc.future.length) return doc;
        const next = doc.future[0];
        const future = doc.future.slice(1);
        const currentPage = Math.min(doc.currentPage, next.length - 1);
        return {
          ...doc,
          past: [...doc.past, doc.pages],
          pages: next,
          future,
          dirty: true,
          currentPage,
          selected: [currentPage],
          anchor: currentPage,
        };
      });
    },
    [updateDoc],
  );

  const closeDoc = useCallback((id: string) => {
    setDocs((prev) => {
      const idx = prev.findIndex((d) => d.id === id);
      const next = prev.filter((d) => d.id !== id);
      setActiveId((cur) => {
        if (cur !== id) return cur;
        if (!next.length) return null;
        return next[Math.min(idx, next.length - 1)].id;
      });
      return next;
    });
  }, []);

  /** Marks a document as saved (and optionally reloads its path/size). */
  const markSaved = useCallback(
    (id: string, path: string, size: number) => {
      updateDoc(id, (doc) => ({
        ...doc,
        path,
        title: baseName(path),
        diskSize: size,
        dirty: false,
      }));
    },
    [updateDoc],
  );

  /** Registers an already-loaded source id so it is tracked for cleanup. */
  const trackSource = useCallback((sourceId: string) => {
    loadedIdsRef.current.add(sourceId);
  }, []);

  const selectPage = useCallback(
    (id: string, index: number, mode: "single" | "toggle" | "range") => {
      updateDoc(id, (doc) => {
        const max = doc.pages.length - 1;
        if (index < 0 || index > max) return doc;
        if (mode === "single") {
          return { ...doc, currentPage: index, selected: [index], anchor: index };
        }
        if (mode === "toggle") {
          const exists = doc.selected.includes(index);
          let next = exists ? doc.selected.filter((i) => i !== index) : [...doc.selected, index];
          if (!next.length) next = [index];
          next.sort((a, b) => a - b);
          return { ...doc, currentPage: index, selected: next, anchor: index };
        }
        // range
        const anchor = doc.anchor ?? doc.currentPage;
        const lo = Math.min(anchor, index);
        const hi = Math.max(anchor, index);
        const next = Array.from({ length: hi - lo + 1 }, (_, k) => lo + k);
        return { ...doc, currentPage: index, selected: next };
      });
    },
    [updateDoc],
  );

  const registerExternalSource = useCallback(async (path: string): Promise<Source> => {
    const src = await loadSource(path);
    loadedIdsRef.current.add(src.id);
    return src;
  }, []);

  const setFormValue = useCallback(
    (id: string, fieldName: string, value: FormValue) => {
      updateDoc(id, (doc) => ({
        ...doc,
        formValues: { ...doc.formValues, [fieldName]: value },
        dirty: true,
      }));
    },
    [updateDoc],
  );

  const setFormFontSize = useCallback(
    (id: string, size: number, fieldName?: string) => {
      const clamped = Math.max(6, Math.min(72, Math.round(size)));
      updateDoc(id, (doc) =>
        fieldName
          ? {
              ...doc,
              formFontSizes: { ...doc.formFontSizes, [fieldName]: clamped },
              dirty: true,
            }
          : {
              ...doc,
              formFontSize: clamped,
              dirty: true,
            },
      );
    },
    [updateDoc],
  );

  return {
    docs,
    activeDoc,
    setActiveId,
    openFiles,
    closeDoc,
    updateDoc,
    commitPages,
    undo,
    redo,
    markSaved,
    trackSource,
    selectPage,
    registerExternalSource,
    setFormValue,
    setFormFontSize,
    getSource,
  };
}
