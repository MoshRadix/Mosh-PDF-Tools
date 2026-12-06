import { useRef } from "react";
import type { OpenDoc } from "../lib/docState";
import { useDragReorder } from "../lib/useDragReorder";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  PlusIcon,
  ReverseIcon,
  RotateCwIcon,
  TrashIcon,
} from "./Icons";
import { ThumbnailImage } from "./Sidebar";

interface OrganizeGridProps {
  doc: OpenDoc;
  onSelectPage: (index: number, mode: "single" | "toggle" | "range") => void;
  onReorder: (fromIndices: number[], targetIndex: number) => void;
  onMoveSelected: (delta: -1 | 1) => void;
  onReverseOrder: () => void;
  onRotateSelected: (delta: number) => void;
  onDeleteSelected: () => void;
  onOpenInsert: () => void;
  onOpenInReader: (index: number) => void;
}

export function OrganizeGrid({
  doc,
  onSelectPage,
  onReorder,
  onMoveSelected,
  onReverseOrder,
  onRotateSelected,
  onDeleteSelected,
  onOpenInsert,
  onOpenInReader,
}: OrganizeGridProps) {
  const gridRef = useRef<HTMLDivElement>(null);
  const { dragIndices, dropTarget, dragPos, startPointerDrag } = useDragReorder({
    axis: "horizontal",
    selected: doc.selected,
    pageCount: doc.pages.length,
    containerRef: gridRef,
    onReorder,
  });

  const selectedSet = new Set(doc.selected);
  const minSel = doc.selected.length ? Math.min(...doc.selected) : -1;
  const maxSel = doc.selected.length ? Math.max(...doc.selected) : -1;
  const canMoveLeft = doc.selected.length > 0 && minSel > 0;
  const canMoveRight = doc.selected.length > 0 && maxSel >= 0 && maxSel < doc.pages.length - 1;
  const canDelete = doc.selected.length > 0 && doc.selected.length < doc.pages.length;

  return (
    <main className="organize-wrap" aria-label="Organize and Sort Pages">
      <div className="organize-bar">
        <div className="organize-bar-left">
          <span className="organize-title">Organize Pages</span>
          <span className="pill">
            {doc.selected.length > 1
              ? `${doc.selected.length} of ${doc.pages.length} selected`
              : `${doc.pages.length} ${doc.pages.length === 1 ? "page" : "pages"}`}
          </span>
          <span className="organize-hint">Drag cards to rearrange, or double-click a page to view</span>
        </div>

        <div className="organize-bar-actions">
          <div className="btn-pair">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => onMoveSelected(-1)}
              disabled={!canMoveLeft}
              title="Move selected earlier (Alt+Up)"
            >
              <ArrowLeftIcon />
              <span>Move Earlier</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => onMoveSelected(1)}
              disabled={!canMoveRight}
              title="Move selected later (Alt+Down)"
            >
              <span>Move Later</span>
              <ArrowRightIcon />
            </button>
          </div>

          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onReverseOrder}
            disabled={doc.pages.length < 2}
            title={
              doc.selected.length > 1
                ? "Reverse order of selected pages"
                : "Reverse order of all pages"
            }
          >
            <ReverseIcon />
            <span>{doc.selected.length > 1 ? "Reverse Selected" : "Reverse All"}</span>
          </button>

          <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenInsert}>
            <PlusIcon />
            <span>Insert</span>
          </button>

          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => onRotateSelected(90)}
            disabled={doc.selected.length === 0}
            title="Rotate selected 90° clockwise"
          >
            <RotateCwIcon />
            <span>Rotate</span>
          </button>

          <button
            type="button"
            className="btn btn-secondary btn-sm btn-danger-ghost"
            onClick={onDeleteSelected}
            disabled={!canDelete}
            title="Delete selected pages (Del)"
          >
            <TrashIcon />
            <span>Delete</span>
          </button>
        </div>
      </div>

      <div ref={gridRef} className={`organize-grid ${dragIndices ? "is-reordering" : ""}`}>
        {doc.pages.map((page, idx) => {
          const isSelected = selectedSet.has(idx);
          const isDragging = dragIndices?.includes(idx) ?? false;
          const isDropBefore = dropTarget === idx;
          const isDropAfter = dropTarget === doc.pages.length && idx === doc.pages.length - 1;

          return (
            <div
              key={page.uid}
              data-reorder-index={idx}
              className={`organize-card ${isSelected ? "is-selected" : ""} ${
                isDragging ? "is-dragging" : ""
              } ${isDropBefore ? "drop-left" : ""} ${isDropAfter ? "drop-right" : ""}`}
              onPointerDown={(e) => startPointerDrag(idx, e)}
              onClick={(e) => {
                const mode = e.shiftKey
                  ? "range"
                  : e.metaKey || e.ctrlKey
                    ? "toggle"
                    : "single";
                onSelectPage(idx, mode);
              }}
              onDoubleClick={() => onOpenInReader(idx)}
            >
              <ThumbnailImage page={page} />
              <div className="thumb-label">
                <span className="thumb-num">Page {idx + 1}</span>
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
    </main>
  );
}
