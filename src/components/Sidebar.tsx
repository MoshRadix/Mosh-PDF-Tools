import { useEffect, useRef, useState } from "react";
import { effectiveSize, type DocPage, type OpenDoc } from "../lib/docState";
import { getThumbnail, peekThumbnail } from "../lib/pdf";
import { useDragReorder } from "../lib/useDragReorder";
import { ChevronDownIcon, ChevronUpIcon, PlusIcon, RotateCwIcon, TrashIcon } from "./Icons";

interface SidebarProps {
  doc: OpenDoc;
  onSelectPage: (index: number, mode: "single" | "toggle" | "range") => void;
  onJumpToPage: (index: number) => void;
  onReorder: (fromIndices: number[], targetIndex: number) => void;
  onMoveSelected: (delta: -1 | 1) => void;
  onDeleteSelected: () => void;
  onRotateSelected: (delta: number) => void;
  onOpenInsert: () => void;
}

export function ThumbnailImage({ page }: { page: DocPage }) {
  const [srcUrl, setSrcUrl] = useState<string | undefined>(() =>
    page.spec.kind === "pdf"
      ? peekThumbnail(page.spec.source, page.spec.index, page.spec.rotation)
      : undefined,
  );

  useEffect(() => {
    if (page.spec.kind !== "pdf") {
      setSrcUrl(undefined);
      return;
    }
    let alive = true;
    const { source, index, rotation } = page.spec;
    const cached = peekThumbnail(source, index, rotation);
    if (cached) {
      setSrcUrl(cached);
      return;
    }
    setSrcUrl(undefined);
    getThumbnail(source, index, rotation)
      .then((url) => {
        if (alive) setSrcUrl(url);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [page.spec]);

  const { width, height } = effectiveSize(page);
  const aspect = `${width} / ${height}`;

  if (page.spec.kind === "blank") {
    return (
      <div className="thumb-blank" style={{ aspectRatio: aspect }}>
        <span>Blank</span>
      </div>
    );
  }

  return (
    <div className="thumb-frame" style={{ aspectRatio: aspect }}>
      {srcUrl ? (
        <img src={srcUrl} alt="" draggable={false} />
      ) : (
        <div className="thumb-skeleton" />
      )}
    </div>
  );
}

export function Sidebar({
  doc,
  onSelectPage,
  onJumpToPage,
  onReorder,
  onMoveSelected,
  onDeleteSelected,
  onRotateSelected,
  onOpenInsert,
}: SidebarProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const { dragIndices, dropTarget, dragPos, startPointerDrag } = useDragReorder({
    axis: "vertical",
    selected: doc.selected,
    pageCount: doc.pages.length,
    containerRef: listRef,
    onReorder,
  });

  // Keep active page thumbnail visible when navigating from viewport.
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-reorder-index="${doc.currentPage}"]`);
    el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [doc.currentPage]);

  const selectedSet = new Set(doc.selected);
  const canDelete = doc.selected.length > 0 && doc.selected.length < doc.pages.length;
  const minSel = doc.selected.length ? Math.min(...doc.selected) : -1;
  const maxSel = doc.selected.length ? Math.max(...doc.selected) : -1;
  const canMoveUp = doc.selected.length > 0 && minSel > 0;
  const canMoveDown = doc.selected.length > 0 && maxSel >= 0 && maxSel < doc.pages.length - 1;

  return (
    <aside className="sidebar" aria-label="Page Thumbnails">
      <div className="sidebar-header">
        <div className="sidebar-title">
          <span>Pages</span>
          {doc.selected.length > 1 && (
            <span className="pill pill-accent">{doc.selected.length} selected</span>
          )}
        </div>
        <div className="sidebar-actions">
          <button
            type="button"
            className="btn btn-icon btn-sm"
            onClick={() => onMoveSelected(-1)}
            disabled={!canMoveUp}
            title="Move selected earlier (Alt+Up)"
          >
            <ChevronUpIcon />
          </button>
          <button
            type="button"
            className="btn btn-icon btn-sm"
            onClick={() => onMoveSelected(1)}
            disabled={!canMoveDown}
            title="Move selected later (Alt+Down)"
          >
            <ChevronDownIcon />
          </button>
          <button
            type="button"
            className="btn btn-icon btn-sm"
            onClick={onOpenInsert}
            title="Insert pages before/after selection"
          >
            <PlusIcon />
          </button>
          <button
            type="button"
            className="btn btn-icon btn-sm"
            onClick={() => onRotateSelected(90)}
            disabled={doc.selected.length === 0}
            title="Rotate selected 90° clockwise"
          >
            <RotateCwIcon />
          </button>
          <button
            type="button"
            className="btn btn-icon btn-sm btn-danger-ghost"
            onClick={onDeleteSelected}
            disabled={!canDelete}
            title={
              doc.selected.length >= doc.pages.length
                ? "Cannot delete all pages"
                : "Delete selected pages (Del)"
            }
          >
            <TrashIcon />
          </button>
        </div>
      </div>

      <div ref={listRef} className={`thumb-list ${dragIndices ? "is-reordering" : ""}`}>
        {doc.pages.map((page, idx) => {
          const isSelected = selectedSet.has(idx);
          const isCurrent = doc.currentPage === idx;
          const isDragging = dragIndices?.includes(idx) ?? false;
          const isDropBefore = dropTarget === idx;
          const isDropAfter = dropTarget === doc.pages.length && idx === doc.pages.length - 1;

          return (
            <div
              key={page.uid}
              data-reorder-index={idx}
              className={`thumb-item ${isSelected ? "is-selected" : ""} ${
                isCurrent ? "is-current" : ""
              } ${isDragging ? "is-dragging" : ""} ${isDropBefore ? "drop-before" : ""} ${
                isDropAfter ? "drop-after" : ""
              }`}
              onPointerDown={(e) => startPointerDrag(idx, e)}
              onClick={(e) => {
                const mode = e.shiftKey
                  ? "range"
                  : e.metaKey || e.ctrlKey
                    ? "toggle"
                    : "single";
                onSelectPage(idx, mode);
                if (mode === "single") onJumpToPage(idx);
              }}
            >
              <ThumbnailImage page={page} />
              <div className="thumb-label">
                <span className="thumb-num">{idx + 1}</span>
                {page.spec.rotation !== 0 && (
                  <span className="thumb-badge">{page.spec.rotation}°</span>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {dragIndices && dragPos && (
        <div className="drag-ghost-pill" style={{ left: dragPos.x + 14, top: dragPos.y + 14 }}>
          {dragIndices.length === 1
            ? `Moving page ${dragIndices[0] + 1}`
            : `Moving ${dragIndices.length} pages`}
        </div>
      )}
    </aside>
  );
}
