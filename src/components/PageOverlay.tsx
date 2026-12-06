import { useEffect, useRef, useState } from "react";
import { nextUid, type DocPage, type UserAnnotation } from "../lib/docState";
import type { FormValue, SignatureItem, StampItem } from "../lib/ipc";
import { blankPageViewport, getPageOverlayData, type PdfWidget } from "../lib/pdf";
import { rgbToCss, type AnnotStyle, type AnnotTool } from "./AnnotateBar";

/** Detects Thaana (Divehi) characters (U+0780–U+07BF). */
function hasDivehi(text: string): boolean {
  return /[\u0780-\u07BF]/.test(text);
}

interface ViewportLike {
  convertToViewportPoint(x: number, y: number): [number, number];
  convertToPdfPoint(x: number, y: number): [number, number];
  convertToViewportRectangle(rect: [number, number, number, number]): [number, number, number, number];
}

interface PageOverlayProps {
  page: DocPage;
  pdfScale: number;
  annotateActive: boolean;
  tool: AnnotTool;
  annotStyle: AnnotStyle;
  selectedAnnotId: string | null;
  onSelectAnnot: (id: string | null) => void;
  signatures: SignatureItem[];
  activeSignatureId: string | null;
  stamps: StampItem[];
  activeStampId: string | null;
  formValues: Record<string, FormValue>;
  formFontSize: number;
  formFontSizes: Record<string, number>;
  onFormChange: (fieldName: string, value: FormValue) => void;
  onFocusFormField: (fieldName: string) => void;
  onWidgetsDetected: (count: number) => void;
  onAddAnnotation: (annot: UserAnnotation) => void;
  onUpdateAnnotation: (id: string, updater: (a: UserAnnotation) => UserAnnotation) => void;
  onDeleteAnnotation: (id: string) => void;
}

export function PageOverlay({
  page,
  pdfScale,
  annotateActive,
  tool,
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
}: PageOverlayProps) {
  const layerRef = useRef<HTMLDivElement>(null);
  const [vp, setVp] = useState<ViewportLike | null>(null);
  const [widgets, setWidgets] = useState<PdfWidget[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const selectedId = selectedAnnotId;
  const setSelectedId = onSelectAnnot;

  // Live drawing state
  const [draftBox, setDraftBox] = useState<[number, number, number, number] | null>(null);
  const [draftInk, setDraftInk] = useState<Array<[number, number]> | null>(null);
  const dragRef = useRef<{
    startPdf: [number, number];
    pts: Array<[number, number]>;
  } | null>(null);

  // Live move/resize state for text boxes
  const [boxPreview, setBoxPreview] = useState<{
    id: string;
    rect: [number, number, number, number];
  } | null>(null);
  const boxDragRef = useRef<{
    id: string;
    mode: "move" | "resize";
    startPdf: [number, number];
    startClient: [number, number];
    origRect: [number, number, number, number];
    moved: boolean;
    curRect: [number, number, number, number];
  } | null>(null);

  useEffect(() => {
    let alive = true;
    if (page.spec.kind === "blank") {
      setVp(blankPageViewport(page.width, page.height, page.spec.rotation, pdfScale));
      setWidgets([]);
      return;
    }
    const { source, index, rotation } = page.spec;
    getPageOverlayData(source, index, rotation, pdfScale)
      .then((res) => {
        if (!alive || !res) return;
        setVp(res.viewport as unknown as ViewportLike);
        setWidgets(res.widgets);
        if (res.widgets.length > 0) onWidgetsDetected(res.widgets.length);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [page.spec, page.width, page.height, pdfScale]);

  if (!vp) return null;

  const toPdf = (clientX: number, clientY: number): [number, number] => {
    const r = layerRef.current!.getBoundingClientRect();
    return vp.convertToPdfPoint(clientX - r.left, clientY - r.top);
  };

  const toCssBox = (pdfRect: [number, number, number, number]) => {
    const [x1, y1, x2, y2] = vp.convertToViewportRectangle(pdfRect);
    const left = Math.min(x1, x2);
    const top = Math.min(y1, y2);
    const width = Math.abs(x2 - x1);
    const height = Math.abs(y2 - y1);
    return { left, top, width, height };
  };

  const strokeW = annotStyle.size === "sm" ? 1.5 : annotStyle.size === "md" ? 3 : 5.5;
  const fontSz = annotStyle.fontSize;

  const isDrawingTool =
    annotateActive &&
    tool !== "select" &&
    tool !== "eraser" &&
    tool !== "text" &&
    tool !== "note" &&
    tool !== "signature" &&
    tool !== "stamp";

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!annotateActive || e.button !== 0) return;
    if (e.target !== layerRef.current && tool !== "ink" && tool !== "highlight" && tool !== "rect" && tool !== "whiteout") {
      return;
    }

    if (tool === "select") {
      setSelectedId(null);
      setEditingId(null);
      return;
    }

    const pt = toPdf(e.clientX, e.clientY);

    if (tool === "text") {
      e.preventDefault();
      const id = nextUid();
      const w = 180;
      const h = fontSz * 2.2;
      onAddAnnotation({
        id,
        kind: "text",
        rect: [pt[0], pt[1] - h / 2, pt[0] + w, pt[1] + h / 2],
        text: "",
        font_size: fontSz,
        color: annotStyle.color,
        fill_color: null,
      });
      setEditingId(id);
      setSelectedId(id);
      return;
    }

    if (tool === "note") {
      e.preventDefault();
      const id = nextUid();
      onAddAnnotation({
        id,
        kind: "note",
        rect: [pt[0] - 10, pt[1] - 10, pt[0] + 10, pt[1] + 10],
        text: "",
        color: annotStyle.color,
      });
      setEditingId(id);
      setSelectedId(id);
      return;
    }

    if (tool === "signature") {
      e.preventDefault();
      const sig = signatures.find((s) => s.id === activeSignatureId) ?? signatures[0];
      if (!sig) return;
      const id = nextUid();
      const w = 140;
      const h = 56;
      onAddAnnotation({
        id,
        kind: "signature",
        rect: [pt[0] - w / 2, pt[1] - h / 2, pt[0] + w / 2, pt[1] + h / 2],
        signature_id: sig.id,
      });
      setSelectedId(id);
      return;
    }

    if (tool === "stamp") {
      e.preventDefault();
      const st = stamps.find((s) => s.id === activeStampId) ?? stamps[0];
      if (!st) return;
      const id = nextUid();
      const w = Math.max(110, st.text.length * 11 + 28);
      const h = 40;
      onAddAnnotation({
        id,
        kind: "stamp",
        rect: [pt[0] - w / 2, pt[1] - h / 2, pt[0] + w / 2, pt[1] + h / 2],
        text: st.text,
        color: st.color,
        rounded_border: st.roundedBorder,
      });
      setSelectedId(id);
      return;
    }

    if (isDrawingTool) {
      e.currentTarget.setPointerCapture(e.pointerId);
      dragRef.current = { startPdf: pt, pts: [pt] };
      if (tool === "ink") setDraftInk([pt]);
      else setDraftBox([pt[0], pt[1], pt[0], pt[1]]);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const bd = boxDragRef.current;
    if (bd) {
      const pt = toPdf(e.clientX, e.clientY);
      const dx = pt[0] - bd.startPdf[0];
      const dy = pt[1] - bd.startPdf[1];
      if (!bd.moved && Math.abs(e.clientX - bd.startClient[0]) + Math.abs(e.clientY - bd.startClient[1]) < 4) {
        return;
      }
      bd.moved = true;
      let nextRect: [number, number, number, number];
      if (bd.mode === "move") {
        const [ox1, oy1, ox2, oy2] = bd.origRect;
        nextRect = [ox1 + dx, oy1 + dy, ox2 + dx, oy2 + dy];
      } else {
        // Resize in CSS viewport space so the bottom-right handle works at any page rotation.
        const [vx1, vy1, vx2, vy2] = vp.convertToViewportRectangle(bd.origRect);
        const left = Math.min(vx1, vx2);
        const top = Math.min(vy1, vy2);
        const right = Math.max(left + 48, Math.max(vx1, vx2) + (e.clientX - bd.startClient[0]));
        const bottom = Math.max(top + 22, Math.max(vy1, vy2) + (e.clientY - bd.startClient[1]));
        const p1 = vp.convertToPdfPoint(left, top);
        const p2 = vp.convertToPdfPoint(right, bottom);
        nextRect = [
          Math.min(p1[0], p2[0]),
          Math.min(p1[1], p2[1]),
          Math.max(p1[0], p2[0]),
          Math.max(p1[1], p2[1]),
        ];
      }
      bd.curRect = nextRect;
      setBoxPreview({ id: bd.id, rect: nextRect });
      return;
    }

    const d = dragRef.current;
    if (!d) return;
    const pt = toPdf(e.clientX, e.clientY);
    if (tool === "ink") {
      d.pts.push(pt);
      setDraftInk([...d.pts]);
    } else {
      setDraftBox([d.startPdf[0], d.startPdf[1], pt[0], pt[1]]);
    }
  };

  const handlePointerUp = () => {
    const bd = boxDragRef.current;
    if (bd) {
      boxDragRef.current = null;
      setBoxPreview(null);
      if (bd.moved) {
        const finalRect = bd.curRect;
        onUpdateAnnotation(bd.id, (prev) =>
          prev.kind === "text" || prev.kind === "signature" || prev.kind === "stamp"
            ? { ...prev, rect: finalRect }
            : prev,
        );
      }
      return;
    }

    const d = dragRef.current;
    if (!d) return;
    dragRef.current = null;

    if (tool === "ink" && d.pts.length >= 1) {
      onAddAnnotation({
        id: nextUid(),
        kind: "ink",
        paths: [d.pts],
        color: annotStyle.color,
        stroke_width: strokeW,
      });
    } else if (draftBox) {
      const [x1, y1, x2, y2] = draftBox;
      if (Math.abs(x2 - x1) >= 4 && Math.abs(y2 - y1) >= 4) {
        if (tool === "highlight") {
          onAddAnnotation({
            id: nextUid(),
            kind: "highlight",
            rect: draftBox,
            color: annotStyle.color,
            opacity: 0.35,
          });
        } else if (tool === "rect") {
          onAddAnnotation({
            id: nextUid(),
            kind: "rect",
            rect: draftBox,
            color: annotStyle.color,
            stroke_width: strokeW,
            fill_color: null,
          });
        } else if (tool === "whiteout") {
          onAddAnnotation({
            id: nextUid(),
            kind: "rect",
            rect: draftBox,
            color: [1, 1, 1],
            stroke_width: 0.5,
            fill_color: [1, 1, 1],
          });
        }
      }
    }
    setDraftBox(null);
    setDraftInk(null);
  };

  const renderSvgAnnot = (annot: UserAnnotation) => {
    if (annot.kind === "highlight") {
      const b = toCssBox(annot.rect);
      return (
        <rect
          key={annot.id}
          x={b.left}
          y={b.top}
          width={b.width}
          height={b.height}
          fill={rgbToCss(annot.color, annot.opacity ?? 0.35)}
          className={`annot-shape ${selectedId === annot.id ? "is-selected" : ""}`}
          onClick={(e) => {
            if (!annotateActive) return;
            e.stopPropagation();
            if (tool === "eraser") onDeleteAnnotation(annot.id);
            else setSelectedId(annot.id);
          }}
        />
      );
    }
    if (annot.kind === "rect") {
      const b = toCssBox(annot.rect);
      return (
        <rect
          key={annot.id}
          x={b.left}
          y={b.top}
          width={b.width}
          height={b.height}
          fill={annot.fill_color ? rgbToCss(annot.fill_color) : "none"}
          stroke={rgbToCss(annot.color)}
          strokeWidth={annot.stroke_width * pdfScale}
          className={`annot-shape ${selectedId === annot.id ? "is-selected" : ""}`}
          onClick={(e) => {
            if (!annotateActive) return;
            e.stopPropagation();
            if (tool === "eraser") onDeleteAnnotation(annot.id);
            else setSelectedId(annot.id);
          }}
        />
      );
    }
    if (annot.kind === "ink") {
      return (
        <g
          key={annot.id}
          className={`annot-shape ${selectedId === annot.id ? "is-selected" : ""}`}
          onClick={(e) => {
            if (!annotateActive) return;
            e.stopPropagation();
            if (tool === "eraser") onDeleteAnnotation(annot.id);
            else setSelectedId(annot.id);
          }}
        >
          {annot.paths.map((path, pi) => {
            const d = path
              .map(([px, py], i) => {
                const [vx, vy] = vp.convertToViewportPoint(px, py);
                return `${i === 0 ? "M" : "L"}${vx.toFixed(1)},${vy.toFixed(1)}`;
              })
              .join(" ");
            return (
              <path
                key={pi}
                d={d}
                fill="none"
                stroke={rgbToCss(annot.color)}
                strokeWidth={annot.stroke_width * pdfScale}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            );
          })}
        </g>
      );
    }
    return null;
  };

  return (
    <div
      ref={layerRef}
      className={`page-overlay ${annotateActive ? `tool-${tool}` : ""}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
    >
      {/* Interactive AcroForm Widgets */}
      {!isDrawingTool &&
        widgets.map((w) => {
          const box = toCssBox(w.rect);
          const stored = formValues[w.fieldName];
          const fieldPt = formFontSizes[w.fieldName] ?? formFontSize;
          const rawFontSize = Math.max(6, fieldPt * pdfScale);
          const fontSize = w.multiLine
            ? rawFontSize
            : Math.min(rawFontSize, Math.max(8, box.height - 4));
          const initialText = Array.isArray(w.fieldValue)
            ? String(w.fieldValue[0] ?? "")
            : w.fieldValue != null
              ? String(w.fieldValue)
              : "";

          if (w.fieldType === "Btn" && w.checkBox) {
            const checked =
              typeof stored === "boolean"
                ? stored
                : Boolean(w.fieldValue && w.fieldValue !== "Off");
            return (
              <input
                key={w.id}
                type="checkbox"
                className="pdf-widget pdf-checkbox"
                style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
                checked={checked}
                disabled={w.readOnly}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => onFormChange(w.fieldName, e.target.checked)}
                title={w.fieldName}
              />
            );
          }

          if (w.fieldType === "Btn" && w.radioButton) {
            const val = typeof stored === "string" ? stored : initialText;
            const checked = Boolean(w.buttonValue && val === w.buttonValue);
            return (
              <input
                key={w.id}
                type="radio"
                name={`pdf-radio-${w.fieldName}`}
                className="pdf-widget pdf-radio"
                style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
                checked={checked}
                disabled={w.readOnly}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={() => {
                  if (w.buttonValue) onFormChange(w.fieldName, w.buttonValue);
                }}
                title={w.fieldName}
              />
            );
          }

          if (w.fieldType === "Ch" && w.options?.length) {
            const val = typeof stored === "string" ? stored : initialText;
            const isFilled = val.length > 0;
            const hasValOption =
              !val || w.options.some((o) => o.exportValue === val || o.displayValue === val);
            const resolvedVal =
              w.options.find((o) => o.exportValue === val)?.exportValue ??
              w.options.find((o) => o.displayValue === val)?.exportValue ??
              val;
            const divehi =
              hasDivehi(resolvedVal) || w.options.some((o) => hasDivehi(o.displayValue));
            return (
              <select
                key={w.id}
                className={`pdf-widget pdf-select ${isFilled ? "is-filled" : ""} ${
                  divehi ? "is-divehi" : ""
                }`}
                style={{
                  left: box.left,
                  top: box.top,
                  width: Math.max(24, box.width),
                  height: Math.max(16, box.height),
                  fontSize,
                }}
                value={resolvedVal}
                disabled={w.readOnly}
                onPointerDown={(e) => e.stopPropagation()}
                onFocus={() => onFocusFormField(w.fieldName)}
                onChange={(e) => onFormChange(w.fieldName, e.target.value)}
                title={w.fieldName}
              >
                <option value="" />
                {!hasValOption && <option value={val}>{val}</option>}
                {w.options.map((opt, oi) => (
                  <option key={`${opt.exportValue}-${oi}`} value={opt.exportValue}>
                    {opt.displayValue}
                  </option>
                ))}
              </select>
            );
          }

          if (w.fieldType === "Tx") {
            const val = typeof stored === "string" ? stored : initialText;
            const isFilled = val.length > 0;
            const divehi = hasDivehi(val);
            if (w.multiLine) {
              return (
                <textarea
                  key={w.id}
                  className={`pdf-widget pdf-text ${isFilled ? "is-filled" : ""} ${
                    divehi ? "is-divehi" : ""
                  }`}
                  style={{
                    left: box.left,
                    top: box.top,
                    width: box.width,
                    height: box.height,
                    fontSize,
                  }}
                  value={val}
                  readOnly={w.readOnly}
                  onPointerDown={(e) => e.stopPropagation()}
                  onFocus={() => onFocusFormField(w.fieldName)}
                  onChange={(e) => onFormChange(w.fieldName, e.target.value)}
                  title={w.fieldName}
                />
              );
            }
            return (
              <input
                key={w.id}
                type="text"
                className={`pdf-widget pdf-text ${isFilled ? "is-filled" : ""} ${
                  divehi ? "is-divehi" : ""
                }`}
                style={{
                  left: box.left,
                  top: box.top,
                  width: box.width,
                  height: box.height,
                  fontSize,
                }}
                value={val}
                readOnly={w.readOnly}
                onPointerDown={(e) => e.stopPropagation()}
                onFocus={() => onFocusFormField(w.fieldName)}
                onChange={(e) => onFormChange(w.fieldName, e.target.value)}
                title={w.fieldName}
              />
            );
          }
          return null;
        })}

      {/* SVG Annotations (Highlight, Ink, Rect) */}
      <svg className="annot-svg">
        {page.annotations.map(renderSvgAnnot)}

        {draftBox && tool === "highlight" && (() => {
          const b = toCssBox(draftBox);
          return (
            <rect
              x={b.left}
              y={b.top}
              width={b.width}
              height={b.height}
              fill={rgbToCss(annotStyle.color, 0.35)}
              pointerEvents="none"
            />
          );
        })()}
        {draftBox && (tool === "rect" || tool === "whiteout") && (() => {
          const b = toCssBox(draftBox);
          return (
            <rect
              x={b.left}
              y={b.top}
              width={b.width}
              height={b.height}
              fill={tool === "whiteout" ? "#ffffff" : "none"}
              stroke={tool === "whiteout" ? "#cbd5e1" : rgbToCss(annotStyle.color)}
              strokeWidth={strokeW * pdfScale}
              pointerEvents="none"
            />
          );
        })()}
        {draftInk && draftInk.length > 0 && (
          <path
            d={draftInk
              .map(([px, py], i) => {
                const [vx, vy] = vp.convertToViewportPoint(px, py);
                return `${i === 0 ? "M" : "L"}${vx.toFixed(1)},${vy.toFixed(1)}`;
              })
              .join(" ")}
            fill="none"
            stroke={rgbToCss(annotStyle.color)}
            strokeWidth={strokeW * pdfScale}
            strokeLinecap="round"
            strokeLinejoin="round"
            pointerEvents="none"
          />
        )}
      </svg>

      {/* FreeText & Sticky Note Annotations */}
      {page.annotations.map((annot) => {
        if (annot.kind === "text") {
          const activeRect = boxPreview?.id === annot.id ? boxPreview.rect : annot.rect;
          const b = toCssBox(activeRect);
          const isEditing = editingId === annot.id;
          const isSelected = selectedId === annot.id;
          const divehi = hasDivehi(annot.text);
          const beginBoxDrag = (mode: "move" | "resize", e: React.PointerEvent) => {
            if (e.button !== 0 || tool === "eraser") return;
            e.stopPropagation();
            e.preventDefault();
            layerRef.current?.setPointerCapture(e.pointerId);
            const pt = toPdf(e.clientX, e.clientY);
            boxDragRef.current = {
              id: annot.id,
              mode,
              startPdf: pt,
              startClient: [e.clientX, e.clientY],
              origRect: annot.rect,
              moved: false,
              curRect: annot.rect,
            };
            setSelectedId(annot.id);
          };

          return (
            <div
              key={annot.id}
              className={`annot-text-box ${isSelected ? "is-selected" : ""} ${
                divehi ? "is-divehi" : ""
              }`}
              style={{
                left: b.left,
                top: b.top,
                width: Math.max(60, b.width),
                height: Math.max(24, b.height),
                color: rgbToCss(annot.color),
                fontSize: annot.font_size * pdfScale,
              }}
              onPointerDown={(e) => {
                if (isEditing) {
                  e.stopPropagation();
                  return;
                }
                if (tool === "eraser") {
                  e.stopPropagation();
                  return;
                }
                beginBoxDrag("move", e);
              }}
              onClick={(e) => {
                e.stopPropagation();
                if (tool === "eraser") {
                  onDeleteAnnotation(annot.id);
                } else {
                  setSelectedId(annot.id);
                }
              }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                if (tool !== "eraser") {
                  setSelectedId(annot.id);
                  setEditingId(annot.id);
                }
              }}
            >
              {isSelected && (
                <div
                  className="annot-move-handle"
                  onPointerDown={(e) => beginBoxDrag("move", e)}
                  title="Drag to move"
                >
                  ⋮⋮
                </div>
              )}
              {isEditing ? (
                <textarea
                  autoFocus
                  className={`annot-textarea ${divehi ? "is-divehi" : ""}`}
                  style={{
                    color: rgbToCss(annot.color),
                    fontSize: annot.font_size * pdfScale,
                  }}
                  value={annot.text}
                  placeholder="Type text…"
                  onPointerDown={(e) => e.stopPropagation()}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.currentTarget.blur();
                    }
                  }}
                  onChange={(e) =>
                    onUpdateAnnotation(annot.id, (prev) =>
                      prev.kind === "text" ? { ...prev, text: e.target.value } : prev,
                    )
                  }
                  onBlur={() => {
                    setEditingId(null);
                    if (!annot.text.trim()) onDeleteAnnotation(annot.id);
                  }}
                />
              ) : (
                <div className="annot-text-read">{annot.text || "Double-click to edit"}</div>
              )}
              {isSelected && (
                <>
                  <button
                    type="button"
                    className="annot-del-btn"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      onDeleteAnnotation(annot.id);
                    }}
                    title="Delete text"
                  >
                    ×
                  </button>
                  <div
                    className="annot-resize-handle"
                    onPointerDown={(e) => beginBoxDrag("resize", e)}
                    title="Drag to resize"
                  />
                </>
              )}
            </div>
          );
        }

        if (annot.kind === "note") {
          const b = toCssBox(annot.rect);
          const isEditing = editingId === annot.id;
          return (
            <div
              key={annot.id}
              className="annot-note-pin"
              style={{
                left: b.left,
                top: b.top,
                backgroundColor: rgbToCss(annot.color),
              }}
              onClick={(e) => {
                e.stopPropagation();
                if (tool === "eraser") onDeleteAnnotation(annot.id);
                else setEditingId(isEditing ? null : annot.id);
              }}
              title={annot.text || "Sticky Note"}
            >
              <span>✎</span>
              {isEditing && (
                <div className="annot-note-popover" onClick={(e) => e.stopPropagation()}>
                  <textarea
                    autoFocus
                    value={annot.text}
                    placeholder="Add note…"
                    onChange={(e) =>
                      onUpdateAnnotation(annot.id, (prev) =>
                        prev.kind === "note" ? { ...prev, text: e.target.value } : prev,
                      )
                    }
                  />
                  <div className="annot-note-actions">
                    <button
                      type="button"
                      className="btn btn-sm btn-danger-ghost"
                      onClick={() => onDeleteAnnotation(annot.id)}
                    >
                      Delete
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() => setEditingId(null)}
                    >
                      Done
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        }

        if (annot.kind === "signature") {
          const sig = signatures.find((s) => s.id === annot.signature_id);
          if (!sig) return null;
          const activeRect = boxPreview?.id === annot.id ? boxPreview.rect : annot.rect;
          const b = toCssBox(activeRect);
          const isSelected = selectedId === annot.id;
          const beginSigDrag = (mode: "move" | "resize", e: React.PointerEvent) => {
            if (e.button !== 0 || tool === "eraser") return;
            e.stopPropagation();
            e.preventDefault();
            layerRef.current?.setPointerCapture(e.pointerId);
            const pt = toPdf(e.clientX, e.clientY);
            boxDragRef.current = {
              id: annot.id,
              mode,
              startPdf: pt,
              startClient: [e.clientX, e.clientY],
              origRect: annot.rect,
              moved: false,
              curRect: annot.rect,
            };
            setSelectedId(annot.id);
          };
          return (
            <div
              key={annot.id}
              className={`annot-signature-box ${isSelected ? "is-selected" : ""}`}
              style={{
                left: b.left,
                top: b.top,
                width: Math.max(24, b.width),
                height: Math.max(16, b.height),
              }}
              onPointerDown={(e) => beginSigDrag("move", e)}
              onClick={(e) => {
                e.stopPropagation();
                if (tool === "eraser") onDeleteAnnotation(annot.id);
                else setSelectedId(annot.id);
              }}
            >
              <img
                src={`data:image/png;base64,${sig.base64Png}`}
                alt={sig.name}
                draggable={false}
              />
              {isSelected && (
                <>
                  <button
                    type="button"
                    className="annot-del-btn"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      onDeleteAnnotation(annot.id);
                    }}
                    title="Delete signature"
                  >
                    ×
                  </button>
                  <div
                    className="annot-resize-handle"
                    onPointerDown={(e) => beginSigDrag("resize", e)}
                    title="Drag to resize"
                  />
                </>
              )}
            </div>
          );
        }

        if (annot.kind === "stamp") {
          const activeRect = boxPreview?.id === annot.id ? boxPreview.rect : annot.rect;
          const b = toCssBox(activeRect);
          const isSelected = selectedId === annot.id;
          const cssColor = rgbToCss(annot.color);
          const divehi = hasDivehi(annot.text);
          const estFs = Math.max(
            9,
            Math.min(b.height * 0.52, (b.width * 0.82) / (Math.max(1, annot.text.length) * 0.56)),
          );
          const beginStampDrag = (mode: "move" | "resize", e: React.PointerEvent) => {
            if (e.button !== 0 || tool === "eraser") return;
            e.stopPropagation();
            e.preventDefault();
            layerRef.current?.setPointerCapture(e.pointerId);
            const pt = toPdf(e.clientX, e.clientY);
            boxDragRef.current = {
              id: annot.id,
              mode,
              startPdf: pt,
              startClient: [e.clientX, e.clientY],
              origRect: annot.rect,
              moved: false,
              curRect: annot.rect,
            };
            setSelectedId(annot.id);
          };
          return (
            <div
              key={annot.id}
              className={`annot-stamp-box ${annot.rounded_border ? "has-border" : ""} ${
                isSelected ? "is-selected" : ""
              } ${divehi ? "is-divehi" : ""}`}
              style={{
                left: b.left,
                top: b.top,
                width: Math.max(24, b.width),
                height: Math.max(16, b.height),
                color: cssColor,
                borderColor: annot.rounded_border ? cssColor : undefined,
                fontSize: estFs,
              }}
              onPointerDown={(e) => beginStampDrag("move", e)}
              onClick={(e) => {
                e.stopPropagation();
                if (tool === "eraser") onDeleteAnnotation(annot.id);
                else setSelectedId(annot.id);
              }}
            >
              <span className="annot-stamp-text">{annot.text}</span>
              {isSelected && (
                <>
                  <button
                    type="button"
                    className="annot-del-btn"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      onDeleteAnnotation(annot.id);
                    }}
                    title="Delete stamp"
                  >
                    ×
                  </button>
                  <div
                    className="annot-resize-handle"
                    onPointerDown={(e) => beginStampDrag("resize", e)}
                    title="Drag to resize"
                  />
                </>
              )}
            </div>
          );
        }

        return null;
      })}
    </div>
  );
}
