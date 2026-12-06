import { useEffect, useRef, useState } from "react";

interface DragState {
  indices: number[];
  target: number | null;
  x: number;
  y: number;
}

interface UseDragReorderOptions {
  axis: "vertical" | "horizontal";
  selected: number[];
  pageCount: number;
  containerRef: React.RefObject<HTMLElement | null>;
  onReorder: (fromIndices: number[], targetIndex: number) => void;
}

/**
 * Pointer-based drag-to-reorder hook.
 * Works reliably in Tauri v2 WebView2 even when native OS file dragDropEnabled is true.
 */
export function useDragReorder({
  axis,
  selected,
  pageCount,
  containerRef,
  onReorder,
}: UseDragReorderOptions) {
  const [drag, setDrag] = useState<DragState | null>(null);
  const stateRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    indices: number[];
    target: number | null;
  } | null>(null);

  // Keep latest callbacks/props accessible inside window listeners.
  const latestRef = useRef({ axis, pageCount, onReorder });
  latestRef.current = { axis, pageCount, onReorder };

  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const st = stateRef.current;
      if (!st) return;

      if (!st.active) {
        const dx = e.clientX - st.startX;
        const dy = e.clientY - st.startY;
        if (dx * dx + dy * dy < 36) return; // 6px drag threshold
        st.active = true;
      }

      // Auto-scroll container near top/bottom edges.
      const container = containerRef.current;
      if (container) {
        const rect = container.getBoundingClientRect();
        if (e.clientY < rect.top + 48) {
          container.scrollTop -= 12;
        } else if (e.clientY > rect.bottom - 48) {
          container.scrollTop += 12;
        }
      }

      // Hit-test item under cursor.
      const el = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>(
        "[data-reorder-index]",
      );
      let nextTarget = st.target;
      if (el) {
        const idx = Number(el.dataset.reorderIndex);
        if (Number.isFinite(idx)) {
          const r = el.getBoundingClientRect();
          const after =
            latestRef.current.axis === "vertical"
              ? e.clientY > r.top + r.height / 2
              : e.clientX > r.left + r.width / 2;
          nextTarget = after ? idx + 1 : idx;
        }
      } else if (container) {
        const r = container.getBoundingClientRect();
        if (e.clientY <= r.top + 20) nextTarget = 0;
        else if (e.clientY >= r.bottom - 20) nextTarget = latestRef.current.pageCount;
      }

      st.target = nextTarget;
      setDrag({
        indices: st.indices,
        target: nextTarget,
        x: e.clientX,
        y: e.clientY,
      });
    };

    const onPointerUp = () => {
      const st = stateRef.current;
      if (!st) return;
      stateRef.current = null;
      if (st.active && st.target !== null) {
        latestRef.current.onReorder(st.indices, st.target);
      }
      setDrag(null);
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
    };
  }, [containerRef]);

  const startPointerDrag = (idx: number, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const selSet = new Set(selected);
    const moving = selSet.has(idx) ? [...selected].sort((a, b) => a - b) : [idx];
    stateRef.current = {
      active: false,
      startX: e.clientX,
      startY: e.clientY,
      indices: moving,
      target: null,
    };
  };

  return {
    dragIndices: drag?.indices ?? null,
    dropTarget: drag?.target ?? null,
    dragPos: drag ? { x: drag.x, y: drag.y } : null,
    startPointerDrag,
  };
}
