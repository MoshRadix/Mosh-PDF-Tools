import { useCallback, useEffect, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open, save } from "@tauri-apps/plugin-dialog";
import { check } from "@tauri-apps/plugin-updater";
import { AboutModal } from "./components/AboutModal";
import { AnnotateBar, PALETTE, type AnnotStyle, type AnnotTool } from "./components/AnnotateBar";
import { CompressModal } from "./components/CompressModal";
import { FolderOpenIcon, MergeIcon } from "./components/Icons";
import { InfoModal } from "./components/InfoModal";
import { InsertModal } from "./components/InsertModal";
import { MergeModal } from "./components/MergeModal";
import { OrganizeGrid } from "./components/OrganizeGrid";
import { BusyOverlay, ConfirmDeleteModal, ToastStack } from "./components/Overlays";
import { PrintModal } from "./components/PrintModal";
import { Sidebar } from "./components/Sidebar";
import { SignatureModal } from "./components/SignatureModal";
import { StampModal } from "./components/StampModal";
import { TilePrintModal } from "./components/TilePrintModal";
import { Toolbar } from "./components/Toolbar";
import { Viewport } from "./components/Viewport";
import {
  suggestedSavePath,
  toPageSpecs,
  useDocuments,
  type DocPage,
  type UserAnnotation,
  type ZoomMode,
} from "./lib/docState";
import { baseName, formatBytes } from "./lib/format";
import { errorMessage, ipc, onProgress, type SignatureItem, type StampItem } from "./lib/ipc";
import { busy, toast, withBusy } from "./lib/stores";

export function App() {
  const {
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
    selectPage,
    registerExternalSource,
    setFormValue,
    setFormFontSize,
  } = useDocuments();

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [organizeMode, setOrganizeMode] = useState(false);
  const [annotateMode, setAnnotateMode] = useState(false);
  const [annotTool, setAnnotTool] = useState<AnnotTool>("highlight");
  const [annotStyle, setAnnotStyle] = useState<AnnotStyle>({
    color: PALETTE[0].rgb,
    size: "md",
    fontSize: 14,
  });
  const [selectedAnnot, setSelectedAnnot] = useState<{ pageIndex: number; id: string } | null>(null);
  const [zoomMode, setZoomMode] = useState<ZoomMode>("fit-width");
  const [customScale, setCustomScale] = useState(1.0);
  const [jumpSeq, setJumpSeq] = useState(0);
  const [dragHover, setDragHover] = useState(false);

  const [mergeOpen, setMergeOpen] = useState(false);
  const [compressOpen, setCompressOpen] = useState(false);
  const [printOpen, setPrintOpen] = useState(false);
  const [tileOpen, setTileOpen] = useState(false);
  const [insertOpen, setInsertOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [signatures, setSignatures] = useState<SignatureItem[]>([]);
  const [activeSignatureId, setActiveSignatureId] = useState<string | null>(null);
  const [signaturesOpen, setSignaturesOpen] = useState(false);
  const [stamps, setStamps] = useState<StampItem[]>([]);
  const [activeStampId, setActiveStampId] = useState<string | null>(null);
  const [stampsOpen, setStampsOpen] = useState(false);

  // Load saved PNG signatures & custom stamps on startup.
  useEffect(() => {
    ipc
      .listSignatures()
      .then((list) => {
        setSignatures(list);
        if (list[0]) setActiveSignatureId(list[0].id);
      })
      .catch(() => {});
    ipc
      .listStamps()
      .then((list) => {
        setStamps(list);
        if (list[0]) setActiveStampId(list[0].id);
      })
      .catch(() => {});
    // Open any PDF file passed via OS file association / command line.
    ipc
      .takeLaunchFiles()
      .then((paths) => {
        if (paths.length) void handleOpenPaths(paths);
      })
      .catch(() => {});
    // Silent background auto-update check on startup.
    check()
      .then((update) => {
        if (update) {
          toast(
            "info",
            `Update v${update.version} available`,
            "Open About to download and install.",
            { label: "About", run: () => setAboutOpen(true) },
          );
        }
      })
      .catch(() => {});
  }, []);

  // Subscribe to Rust progress events.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    onProgress((p) => busy.progress(p)).then((fn) => {
      unlisten = fn;
    });
    return () => unlisten?.();
  }, []);

  const handleOpenPaths = useCallback(
    async (paths: string[]) => {
      const pdfs = paths.filter((p) => p.toLowerCase().endsWith(".pdf"));
      if (!pdfs.length) {
        toast("info", "Unsupported file", "Drop one or more .pdf files to open them.");
        return;
      }
      try {
        await withBusy("Opening PDF…", () => openFiles(pdfs));
      } catch (e) {
        toast("error", "Could not open PDF", errorMessage(e));
      }
    },
    [openFiles],
  );

  // Native Tauri drag-and-drop for PDFs.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === "enter" || event.payload.type === "over") {
          setDragHover(true);
        } else if (event.payload.type === "leave") {
          setDragHover(false);
        } else if (event.payload.type === "drop") {
          setDragHover(false);
          if (event.payload.paths.length) {
            void handleOpenPaths(event.payload.paths);
          }
        }
      })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    return () => unlisten?.();
  }, [handleOpenPaths]);

  const handleOpenDialog = useCallback(async () => {
    const selected = await open({
      multiple: true,
      filters: [{ name: "PDF Documents", extensions: ["pdf"] }],
    });
    if (!selected) return;
    const paths = Array.isArray(selected) ? selected : [selected];
    await handleOpenPaths(paths);
  }, [handleOpenPaths]);

  const handleSave = useCallback(
    async (saveAs = false) => {
      if (!activeDoc) return;
      let targetPath = !saveAs ? activeDoc.path : null;
      if (!targetPath) {
        const picked = await save({
          defaultPath: suggestedSavePath(activeDoc),
          filters: [{ name: "PDF Document", extensions: ["pdf"] }],
        });
        if (!picked) return;
        targetPath = picked;
      }
      try {
        const res = await withBusy("Saving PDF…", () =>
          ipc.saveDocument(
            toPageSpecs(activeDoc.pages),
            activeDoc.formValues,
            activeDoc.formFontSize,
            activeDoc.formFontSizes,
            targetPath!,
          ),
        );
        markSaved(activeDoc.id, res.path, res.size);
        toast("success", "Saved", `${baseName(res.path)} • ${formatBytes(res.size)}`);
      } catch (e) {
        toast("error", "Save failed", errorMessage(e));
      }
    },
    [activeDoc, markSaved],
  );

  const handleDeleteConfirmed = useCallback(() => {
    if (!activeDoc) return;
    const removeSet = new Set(activeDoc.selected);
    const nextPages = activeDoc.pages.filter((_, i) => !removeSet.has(i));
    if (!nextPages.length) {
      toast("info", "Cannot delete all pages", "A PDF must have at least one page.");
      setConfirmDelete(false);
      return;
    }
    const firstRemoved = Math.min(...activeDoc.selected);
    const nextIdx = Math.min(firstRemoved, nextPages.length - 1);
    commitPages(activeDoc.id, nextPages, [nextIdx], nextIdx);
    setConfirmDelete(false);
  }, [activeDoc, commitPages]);

  const handleRotateSelected = useCallback(
    (delta: number) => {
      if (!activeDoc || !activeDoc.selected.length) return;
      const selSet = new Set(activeDoc.selected);
      const nextPages = activeDoc.pages.map((p, i) =>
        selSet.has(i)
          ? {
              ...p,
              spec: { ...p.spec, rotation: (((p.spec.rotation + delta) % 360) + 360) % 360 },
            }
          : p,
      );
      commitPages(activeDoc.id, nextPages);
    },
    [activeDoc, commitPages],
  );

  const handleReorder = useCallback(
    (fromIndices: number[], targetIndex: number) => {
      if (!activeDoc) return;
      const movingSet = new Set(fromIndices);
      const moving = fromIndices.map((i) => activeDoc.pages[i]).filter(Boolean);
      const remaining = activeDoc.pages.filter((_, i) => !movingSet.has(i));
      const beforeTarget = fromIndices.filter((i) => i < targetIndex).length;
      const insertAt = Math.max(0, Math.min(remaining.length, targetIndex - beforeTarget));
      const nextPages = [
        ...remaining.slice(0, insertAt),
        ...moving,
        ...remaining.slice(insertAt),
      ];
      const nextSel = moving.map((_, k) => insertAt + k);
      commitPages(activeDoc.id, nextPages, nextSel, insertAt);
    },
    [activeDoc, commitPages],
  );

  const handleMoveSelected = useCallback(
    (delta: -1 | 1) => {
      if (!activeDoc || !activeDoc.selected.length) return;
      const sorted = [...activeDoc.selected].sort((a, b) => a - b);
      if (delta === -1) {
        const minIdx = sorted[0];
        if (minIdx <= 0) return;
        handleReorder(sorted, minIdx - 1);
      } else {
        const maxIdx = sorted[sorted.length - 1];
        if (maxIdx >= activeDoc.pages.length - 1) return;
        handleReorder(sorted, maxIdx + 2);
      }
    },
    [activeDoc, handleReorder],
  );

  const handleReverseOrder = useCallback(() => {
    if (!activeDoc || activeDoc.pages.length < 2) return;
    if (activeDoc.selected.length > 1) {
      const sorted = [...activeDoc.selected].sort((a, b) => a - b);
      const nextPages = [...activeDoc.pages];
      for (let i = 0; i < sorted.length; i++) {
        nextPages[sorted[i]] = activeDoc.pages[sorted[sorted.length - 1 - i]];
      }
      commitPages(activeDoc.id, nextPages, sorted, sorted[0]);
    } else {
      const nextPages = [...activeDoc.pages].reverse();
      commitPages(activeDoc.id, nextPages, [0], 0);
    }
  }, [activeDoc, commitPages]);

  const handleInsert = useCallback(
    (newPages: DocPage[], atIndex: number) => {
      if (!activeDoc || !newPages.length) return;
      const nextPages = [
        ...activeDoc.pages.slice(0, atIndex),
        ...newPages,
        ...activeDoc.pages.slice(atIndex),
      ];
      const nextSel = newPages.map((_, k) => atIndex + k);
      commitPages(activeDoc.id, nextPages, nextSel, atIndex);
      setJumpSeq((s) => s + 1);
    },
    [activeDoc, commitPages],
  );

  const handleJumpToPage = useCallback(
    (index: number) => {
      if (!activeDoc) return;
      const clamped = Math.max(0, Math.min(activeDoc.pages.length - 1, index));
      updateDoc(activeDoc.id, (d) => ({ ...d, currentPage: clamped }));
      setJumpSeq((s) => s + 1);
    },
    [activeDoc, updateDoc],
  );

  const handleZoomChange = useCallback((mode: ZoomMode, scale?: number) => {
    setZoomMode(mode);
    if (scale !== undefined) setCustomScale(scale);
  }, []);

  const handleAddAnnotation = useCallback(
    (pageIndex: number, annot: UserAnnotation) => {
      if (!activeDoc) return;
      const nextPages = activeDoc.pages.map((p, i) =>
        i === pageIndex ? { ...p, annotations: [...p.annotations, annot] } : p,
      );
      commitPages(activeDoc.id, nextPages);
    },
    [activeDoc, commitPages],
  );

  const handleUpdateAnnotation = useCallback(
    (pageIndex: number, id: string, updater: (a: UserAnnotation) => UserAnnotation) => {
      if (!activeDoc) return;
      const nextPages = activeDoc.pages.map((p, i) =>
        i === pageIndex
          ? { ...p, annotations: p.annotations.map((a) => (a.id === id ? updater(a) : a)) }
          : p,
      );
      commitPages(activeDoc.id, nextPages);
    },
    [activeDoc, commitPages],
  );

  const handleDeleteAnnotation = useCallback(
    (pageIndex: number, id: string) => {
      if (!activeDoc) return;
      const nextPages = activeDoc.pages.map((p, i) =>
        i === pageIndex
          ? { ...p, annotations: p.annotations.filter((a) => a.id !== id) }
          : p,
      );
      commitPages(activeDoc.id, nextPages);
      setSelectedAnnot((cur) => (cur?.id === id ? null : cur));
    },
    [activeDoc, commitPages],
  );

  const selectedTextAnnot = (() => {
    if (!activeDoc || !selectedAnnot) return null;
    const page = activeDoc.pages[selectedAnnot.pageIndex];
    const found = page?.annotations.find((a) => a.id === selectedAnnot.id);
    return found?.kind === "text" ? { pageIndex: selectedAnnot.pageIndex, annot: found } : null;
  })();

  const handleAnnotColorChange = useCallback(
    (color: [number, number, number]) => {
      setAnnotStyle((s) => ({ ...s, color }));
      if (selectedTextAnnot) {
        handleUpdateAnnotation(selectedTextAnnot.pageIndex, selectedTextAnnot.annot.id, (prev) =>
          prev.kind === "text" ? { ...prev, color } : prev,
        );
      }
    },
    [handleUpdateAnnotation, selectedTextAnnot],
  );

  const handleAnnotFontSizeChange = useCallback(
    (fontSize: number) => {
      setAnnotStyle((s) => ({ ...s, fontSize }));
      if (selectedTextAnnot) {
        handleUpdateAnnotation(selectedTextAnnot.pageIndex, selectedTextAnnot.annot.id, (prev) =>
          prev.kind === "text" ? { ...prev, font_size: fontSize } : prev,
        );
      }
    },
    [handleUpdateAnnotation, selectedTextAnnot],
  );

  // Global keyboard shortcuts.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTyping =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "SELECT" ||
        target?.isContentEditable;

      const mod = e.metaKey || e.ctrlKey;

      if (e.key === "Escape") {
        setConfirmDelete(false);
        setInsertOpen(false);
        setCompressOpen(false);
        setPrintOpen(false);
        setTileOpen(false);
        setMergeOpen(false);
        setSignaturesOpen(false);
        setStampsOpen(false);
        setInfoOpen(false);
        setAboutOpen(false);
        return;
      }

      if (mod && e.key.toLowerCase() === "o") {
        e.preventDefault();
        void handleOpenDialog();
        return;
      }

      if (mod && e.key.toLowerCase() === "p") {
        e.preventDefault();
        e.stopPropagation();
        if (activeDoc) setPrintOpen(true);
        return;
      }

      if (!activeDoc) return;

      if (mod && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSave(e.shiftKey);
        return;
      }

      if (mod && e.key.toLowerCase() === "i") {
        e.preventDefault();
        setInfoOpen((v) => !v);
        return;
      }

      if (mod && e.key.toLowerCase() === "z" && !isTyping) {
        e.preventDefault();
        if (e.shiftKey) redo(activeDoc.id);
        else undo(activeDoc.id);
        return;
      }

      if (mod && e.key.toLowerCase() === "y" && !isTyping) {
        e.preventDefault();
        redo(activeDoc.id);
        return;
      }

      if ((e.key === "Delete" || e.key === "Backspace") && !isTyping) {
        if (activeDoc.selected.length > 0 && activeDoc.selected.length < activeDoc.pages.length) {
          e.preventDefault();
          setConfirmDelete(true);
        }
        return;
      }

      if (mod && (e.key === "=" || e.key === "+")) {
        e.preventDefault();
        setZoomMode("custom");
        setCustomScale((s) => Math.min(3.0, Math.round((s + 0.15) * 20) / 20));
        return;
      }

      if (mod && e.key === "-") {
        e.preventDefault();
        setZoomMode("custom");
        setCustomScale((s) => Math.max(0.5, Math.round((s - 0.15) * 20) / 20));
        return;
      }

      if (mod && e.key === "0") {
        e.preventDefault();
        setZoomMode("fit-width");
        return;
      }

      if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowLeft") && !isTyping) {
        e.preventDefault();
        handleMoveSelected(-1);
        return;
      }

      if (e.altKey && (e.key === "ArrowDown" || e.key === "ArrowRight") && !isTyping) {
        e.preventDefault();
        handleMoveSelected(1);
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [activeDoc, handleMoveSelected, handleOpenDialog, handleSave, redo, undo]);

  return (
    <div className="app-shell">
      <Toolbar
        docs={docs}
        activeDoc={activeDoc}
        sidebarOpen={sidebarOpen}
        organizeMode={organizeMode}
        annotateMode={annotateMode}
        onToggleSidebar={() => setSidebarOpen((v) => !v)}
        onToggleOrganize={() => setOrganizeMode((v) => !v)}
        onToggleAnnotate={() => {
          setOrganizeMode(false);
          setAnnotateMode((v) => !v);
        }}
        onSelectDoc={setActiveId}
        onCloseDoc={closeDoc}
        onOpen={handleOpenDialog}
        onSave={handleSave}
        onUndo={() => activeDoc && undo(activeDoc.id)}
        onRedo={() => activeDoc && redo(activeDoc.id)}
        onOpenMerge={() => setMergeOpen(true)}
        onOpenCompress={() => activeDoc && setCompressOpen(true)}
        onOpenPrint={() => activeDoc && setPrintOpen(true)}
        onOpenTile={() => activeDoc && setTileOpen(true)}
        onOpenInfo={() => activeDoc && setInfoOpen(true)}
        onOpenAbout={() => setAboutOpen(true)}
      />

      {activeDoc && annotateMode && !organizeMode && (
        <AnnotateBar
          tool={annotTool}
          style={annotStyle}
          hasSelectedText={Boolean(selectedTextAnnot)}
          selectedTextColor={selectedTextAnnot?.annot.color}
          selectedTextFontSize={selectedTextAnnot?.annot.font_size}
          signatureCount={signatures.length}
          stampCount={stamps.length}
          onToolChange={setAnnotTool}
          onColorChange={handleAnnotColorChange}
          onSizeChange={(size) => setAnnotStyle((s) => ({ ...s, size }))}
          onFontSizeChange={handleAnnotFontSizeChange}
          onOpenSignatures={() => setSignaturesOpen(true)}
          onOpenStamps={() => setStampsOpen(true)}
        />
      )}

      <div className="workspace">
        {activeDoc ? (
          organizeMode ? (
            <OrganizeGrid
              doc={activeDoc}
              onSelectPage={(idx, mode) => selectPage(activeDoc.id, idx, mode)}
              onReorder={handleReorder}
              onMoveSelected={handleMoveSelected}
              onReverseOrder={handleReverseOrder}
              onRotateSelected={handleRotateSelected}
              onDeleteSelected={() => setConfirmDelete(true)}
              onOpenInsert={() => setInsertOpen(true)}
              onOpenInReader={(idx) => {
                setOrganizeMode(false);
                handleJumpToPage(idx);
              }}
            />
          ) : (
            <>
              {sidebarOpen && (
                <Sidebar
                  doc={activeDoc}
                  onSelectPage={(idx, mode) => selectPage(activeDoc.id, idx, mode)}
                  onJumpToPage={handleJumpToPage}
                  onReorder={handleReorder}
                  onMoveSelected={handleMoveSelected}
                  onDeleteSelected={() => setConfirmDelete(true)}
                  onRotateSelected={handleRotateSelected}
                  onOpenInsert={() => setInsertOpen(true)}
                />
              )}
              <Viewport
                doc={activeDoc}
                zoomMode={zoomMode}
                customScale={customScale}
                jumpSeq={jumpSeq}
                annotateActive={annotateMode}
                annotTool={annotTool}
                annotStyle={annotStyle}
                selectedAnnotId={selectedAnnot?.id ?? null}
                onSelectAnnot={(pageIndex, id) =>
                  setSelectedAnnot(id ? { pageIndex, id } : null)
                }
                signatures={signatures}
                activeSignatureId={activeSignatureId}
                stamps={stamps}
                activeStampId={activeStampId}
                onZoomChange={handleZoomChange}
                onActivePageChange={(idx) =>
                  updateDoc(activeDoc.id, (d) => ({ ...d, currentPage: idx }))
                }
                onJumpToPage={handleJumpToPage}
                onFormChange={(field, val) => setFormValue(activeDoc.id, field, val)}
                onFormFontSizeChange={(sz, field) => setFormFontSize(activeDoc.id, sz, field)}
                onAddAnnotation={handleAddAnnotation}
                onUpdateAnnotation={handleUpdateAnnotation}
                onDeleteAnnotation={handleDeleteAnnotation}
              />
            </>
          )
        ) : (
          <main className="empty-workspace">
            <div className="empty-card">
              <div className="empty-badge">Mosh PDF Tools</div>
              <h1>Open a PDF to get started</h1>
              <p>
                Drag and drop PDF files anywhere, or pick a file to preview, reorder,
                insert, delete, merge, and compress locally in Rust.
              </p>
              <div className="empty-actions">
                <button type="button" className="btn btn-primary btn-lg" onClick={handleOpenDialog}>
                  <FolderOpenIcon />
                  <span>Open PDF…</span>
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-lg"
                  onClick={() => setMergeOpen(true)}
                >
                  <MergeIcon />
                  <span>Merge PDFs…</span>
                </button>
              </div>
            </div>
          </main>
        )}
      </div>

      {dragHover && (
        <div className="drop-overlay">
          <div className="drop-overlay-card">Drop PDF files to open</div>
        </div>
      )}

      {mergeOpen && (
        <MergeModal
          initialPaths={docs.map((d) => d.path).filter((p): p is string => Boolean(p))}
          onClose={() => setMergeOpen(false)}
          onMergedOpen={(p) => void handleOpenPaths([p])}
        />
      )}

      {compressOpen && activeDoc && (
        <CompressModal doc={activeDoc} onClose={() => setCompressOpen(false)} />
      )}

      {printOpen && activeDoc && (
        <PrintModal doc={activeDoc} onClose={() => setPrintOpen(false)} />
      )}

      {tileOpen && activeDoc && (
        <TilePrintModal doc={activeDoc} onClose={() => setTileOpen(false)} />
      )}

      {insertOpen && activeDoc && (
        <InsertModal
          doc={activeDoc}
          registerExternalSource={registerExternalSource}
          onInsert={handleInsert}
          onClose={() => setInsertOpen(false)}
        />
      )}

      {confirmDelete && activeDoc && (
        <ConfirmDeleteModal
          count={activeDoc.selected.length}
          onConfirm={handleDeleteConfirmed}
          onCancel={() => setConfirmDelete(false)}
        />
      )}

      {signaturesOpen && (
        <SignatureModal
          signatures={signatures}
          activeSignatureId={activeSignatureId}
          onUpdateSignatures={(list) => {
            setSignatures(list);
            if (!list.some((s) => s.id === activeSignatureId)) {
              setActiveSignatureId(list[0]?.id ?? null);
            }
          }}
          onSelectForPlacement={(id) => {
            setActiveSignatureId(id);
            setAnnotTool("signature");
            setAnnotateMode(true);
            setOrganizeMode(false);
          }}
          onClose={() => setSignaturesOpen(false)}
        />
      )}

      {stampsOpen && (
        <StampModal
          stamps={stamps}
          activeStampId={activeStampId}
          onUpdateStamps={(list) => {
            setStamps(list);
            if (!list.some((s) => s.id === activeStampId)) {
              setActiveStampId(list[0]?.id ?? null);
            }
          }}
          onSelectForPlacement={(id) => {
            setActiveStampId(id);
            setAnnotTool("stamp");
            setAnnotateMode(true);
            setOrganizeMode(false);
          }}
          onClose={() => setStampsOpen(false)}
        />
      )}

      {infoOpen && activeDoc && (
        <InfoModal doc={activeDoc} onClose={() => setInfoOpen(false)} />
      )}

      {aboutOpen && <AboutModal onClose={() => setAboutOpen(false)} />}

      <BusyOverlay />
      <ToastStack />
    </div>
  );
}
