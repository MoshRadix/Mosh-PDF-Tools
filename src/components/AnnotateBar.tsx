export type AnnotTool =
  | "select"
  | "highlight"
  | "ink"
  | "text"
  | "rect"
  | "whiteout"
  | "note"
  | "signature"
  | "stamp"
  | "eraser";

export interface AnnotStyle {
  color: [number, number, number];
  size: "sm" | "md" | "lg";
  fontSize: number;
}

export const PALETTE: Array<{ name: string; rgb: [number, number, number]; hex: string }> = [
  { name: "Yellow", rgb: [0.98, 0.8, 0.08], hex: "#facc15" },
  { name: "Red", rgb: [0.93, 0.27, 0.27], hex: "#ef4444" },
  { name: "Blue", rgb: [0.23, 0.51, 0.96], hex: "#3b82f6" },
  { name: "Green", rgb: [0.13, 0.77, 0.37], hex: "#22c55e" },
  { name: "Black", rgb: [0.1, 0.1, 0.12], hex: "#18181b" },
];

export function rgbToCss(rgb: [number, number, number], alpha = 1): string {
  const r = Math.round(rgb[0] * 255);
  const g = Math.round(rgb[1] * 255);
  const b = Math.round(rgb[2] * 255);
  return alpha < 1 ? `rgba(${r}, ${g}, ${b}, ${alpha})` : `rgb(${r}, ${g}, ${b})`;
}

const TOOLS: Array<{ id: AnnotTool; label: string }> = [
  { id: "select", label: "Select" },
  { id: "highlight", label: "Highlight" },
  { id: "ink", label: "Draw" },
  { id: "text", label: "Text" },
  { id: "rect", label: "Box" },
  { id: "whiteout", label: "Whiteout" },
  { id: "note", label: "Note" },
  { id: "signature", label: "Sign" },
  { id: "stamp", label: "Stamp" },
  { id: "eraser", label: "Eraser" },
];

interface AnnotateBarProps {
  tool: AnnotTool;
  style: AnnotStyle;
  hasSelectedText: boolean;
  selectedTextColor?: [number, number, number];
  selectedTextFontSize?: number;
  signatureCount: number;
  stampCount: number;
  onToolChange: (tool: AnnotTool) => void;
  onColorChange: (color: [number, number, number]) => void;
  onSizeChange: (size: "sm" | "md" | "lg") => void;
  onFontSizeChange: (fontSize: number) => void;
  onOpenSignatures: () => void;
  onOpenStamps: () => void;
}

export function AnnotateBar({
  tool,
  style,
  hasSelectedText,
  selectedTextColor,
  selectedTextFontSize,
  signatureCount,
  stampCount,
  onToolChange,
  onColorChange,
  onSizeChange,
  onFontSizeChange,
  onOpenSignatures,
  onOpenStamps,
}: AnnotateBarProps) {
  const activeColor = hasSelectedText && selectedTextColor ? selectedTextColor : style.color;
  const activeFontSize =
    hasSelectedText && selectedTextFontSize !== undefined ? selectedTextFontSize : style.fontSize;
  const showFontSize = tool === "text" || hasSelectedText;

  return (
    <div className="annotate-bar" role="toolbar" aria-label="Annotation Tools">
      <div className="annotate-tools">
        {TOOLS.map((t) => (
          <button
            key={t.id}
            type="button"
            className={`btn btn-sm ${tool === t.id ? "btn-primary" : "btn-secondary"}`}
            onClick={() => {
              if (t.id === "signature" && signatureCount === 0) {
                onOpenSignatures();
              } else if (t.id === "stamp" && stampCount === 0) {
                onOpenStamps();
              } else {
                onToolChange(t.id);
              }
            }}
          >
            {t.label}
          </button>
        ))}
        <button
          type="button"
          className="btn btn-sm btn-secondary"
          onClick={onOpenSignatures}
          title="Manage PNG signatures (max 10)"
        >
          Signatures ({signatureCount}/10)
        </button>
        <button
          type="button"
          className="btn btn-sm btn-secondary"
          onClick={onOpenStamps}
          title="Manage custom stamps (max 10)"
        >
          Stamps ({stampCount}/10)
        </button>
      </div>

      <div className="annotate-options">
        {hasSelectedText && <span className="pill pill-accent">Text Selected</span>}

        <div className="swatch-row" role="group" aria-label="Color">
          {PALETTE.map((c) => {
            const active =
              Math.abs(activeColor[0] - c.rgb[0]) < 0.02 &&
              Math.abs(activeColor[1] - c.rgb[1]) < 0.02 &&
              Math.abs(activeColor[2] - c.rgb[2]) < 0.02;
            return (
              <button
                key={c.name}
                type="button"
                className={`swatch ${active ? "is-active" : ""}`}
                style={{ backgroundColor: c.hex }}
                onClick={() => onColorChange(c.rgb)}
                title={c.name}
              />
            );
          })}
        </div>

        {showFontSize ? (
          <div className="font-size-stepper" role="group" aria-label="Text Font Size">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => onFontSizeChange(Math.max(6, Math.round(activeFontSize - 1)))}
              disabled={activeFontSize <= 6}
              title="Decrease font size"
            >
              −
            </button>
            <input
              type="number"
              min={6}
              max={72}
              value={Math.round(activeFontSize)}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v >= 6 && v <= 72) onFontSizeChange(v);
              }}
              aria-label="Font size in pt"
            />
            <span className="font-size-unit">pt</span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => onFontSizeChange(Math.min(72, Math.round(activeFontSize + 1)))}
              disabled={activeFontSize >= 72}
              title="Increase font size"
            >
              +
            </button>
          </div>
        ) : (
          <div className="segmented segmented-sm size-seg" role="group" aria-label="Stroke Size">
            {(["sm", "md", "lg"] as const).map((sz) => (
              <button
                key={sz}
                type="button"
                className={style.size === sz ? "is-active" : ""}
                onClick={() => onSizeChange(sz)}
                title={sz === "sm" ? "Small" : sz === "md" ? "Medium" : "Large"}
              >
                {sz.toUpperCase()}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
