import { useState } from "react";
import { errorMessage, ipc, type StampItem } from "../lib/ipc";
import { toast } from "../lib/stores";
import { PALETTE, rgbToCss } from "./AnnotateBar";
import { CloseIcon, PlusIcon, TrashIcon } from "./Icons";

const STAMP_COLORS: Array<{ name: string; rgb: [number, number, number]; hex: string }> = [
  ...PALETTE.filter((c) => c.name !== "Yellow"),
  { name: "Orange", rgb: [0.92, 0.35, 0.05], hex: "#ea580c" },
  { name: "Purple", rgb: [0.58, 0.2, 0.92], hex: "#9333ea" },
];

interface StampModalProps {
  stamps: StampItem[];
  activeStampId: string | null;
  onUpdateStamps: (items: StampItem[]) => void;
  onSelectForPlacement: (id: string) => void;
  onClose: () => void;
}

export function StampModal({
  stamps,
  activeStampId,
  onUpdateStamps,
  onSelectForPlacement,
  onClose,
}: StampModalProps) {
  const [text, setText] = useState("APPROVED");
  const [color, setColor] = useState<[number, number, number]>(STAMP_COLORS[0].rgb);
  const [roundedBorder, setRoundedBorder] = useState(true);

  const handleSaveStamp = async () => {
    if (stamps.length >= 10) {
      toast("info", "Limit reached", "You can save up to 10 custom stamps.");
      return;
    }
    if (!text.trim()) {
      toast("info", "Enter stamp text", "Type the label for your custom stamp.");
      return;
    }
    try {
      const next = await ipc.addStamp(text.trim(), color, roundedBorder);
      onUpdateStamps(next);
      const newest = next[next.length - 1];
      if (newest) onSelectForPlacement(newest.id);
      toast("success", "Custom stamp saved", `${next.length}/10 stamps saved.`);
    } catch (e) {
      toast("error", "Could not save stamp", errorMessage(e));
    }
  };

  const handleDelete = async (id: string) => {
    try {
      const next = await ipc.deleteStamp(id);
      onUpdateStamps(next);
    } catch (e) {
      toast("error", "Delete failed", errorMessage(e));
    }
  };

  const cssColor = rgbToCss(color);
  const divehi = /[\u0780-\u07BF]/.test(text);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-lg" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="modal-header">
          <div className="modal-title-row">
            <h2>Custom Stamps</h2>
            <span className="pill">{stamps.length} / 10</span>
          </div>
          <button type="button" className="btn btn-icon btn-sm" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>

        <div className="modal-body">
          <div className="stamp-builder">
            <div className="stamp-builder-row">
              <div className="form-row" style={{ flex: 1 }}>
                <label htmlFor="stamp-text">Stamp Text</label>
                <input
                  id="stamp-text"
                  type="text"
                  className={divehi ? "is-divehi" : ""}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder="APPROVED, CONFIDENTIAL…"
                />
              </div>
              <div className="form-row">
                <label>Border</label>
                <label className="stamp-check-label">
                  <input
                    type="checkbox"
                    checked={roundedBorder}
                    onChange={(e) => setRoundedBorder(e.target.checked)}
                  />
                  <span>Rounded border</span>
                </label>
              </div>
            </div>

            <div className="stamp-builder-row">
              <div className="swatch-row">
                {STAMP_COLORS.map((c) => {
                  const active =
                    Math.abs(color[0] - c.rgb[0]) < 0.02 &&
                    Math.abs(color[1] - c.rgb[1]) < 0.02 &&
                    Math.abs(color[2] - c.rgb[2]) < 0.02;
                  return (
                    <button
                      key={c.name}
                      type="button"
                      className={`swatch ${active ? "is-active" : ""}`}
                      style={{ backgroundColor: c.hex }}
                      onClick={() => setColor(c.rgb)}
                      title={c.name}
                    />
                  );
                })}
              </div>

              <div
                className={`stamp-chip ${roundedBorder ? "has-border" : ""} ${divehi ? "is-divehi" : ""}`}
                style={{ color: cssColor, borderColor: cssColor }}
              >
                {text.trim() || "STAMP"}
              </div>

              <button
                type="button"
                className="btn btn-primary"
                onClick={handleSaveStamp}
                disabled={stamps.length >= 10 || !text.trim()}
              >
                <PlusIcon />
                <span>Save Stamp</span>
              </button>
            </div>
          </div>

          {stamps.length === 0 ? (
            <div className="empty-box">
              <p>No custom stamps saved yet. Create and save up to 10 stamps above.</p>
            </div>
          ) : (
            <div className="sig-grid">
              {stamps.map((st) => {
                const sc = rgbToCss(st.color);
                const stDivehi = /[\u0780-\u07BF]/.test(st.text);
                return (
                  <div
                    key={st.id}
                    className={`sig-card ${activeStampId === st.id ? "is-selected" : ""}`}
                    onClick={() => {
                      onSelectForPlacement(st.id);
                      onClose();
                    }}
                    title="Click to place this stamp on the PDF"
                  >
                    <div className="sig-preview">
                      <div
                        className={`stamp-chip ${st.roundedBorder ? "has-border" : ""} ${
                          stDivehi ? "is-divehi" : ""
                        }`}
                        style={{ color: sc, borderColor: sc }}
                      >
                        {st.text}
                      </div>
                    </div>
                    <div className="sig-footer">
                      <span className="sig-name">{st.roundedBorder ? "Rounded" : "Plain"}</span>
                      <button
                        type="button"
                        className="btn btn-icon btn-sm btn-danger-ghost"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDelete(st.id);
                        }}
                        title="Delete stamp"
                      >
                        <TrashIcon />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
