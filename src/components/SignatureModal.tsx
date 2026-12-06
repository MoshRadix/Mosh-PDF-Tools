import { open } from "@tauri-apps/plugin-dialog";
import { errorMessage, ipc, type SignatureItem } from "../lib/ipc";
import { toast } from "../lib/stores";
import { CloseIcon, PlusIcon, TrashIcon } from "./Icons";

interface SignatureModalProps {
  signatures: SignatureItem[];
  activeSignatureId: string | null;
  onUpdateSignatures: (items: SignatureItem[]) => void;
  onSelectForPlacement: (id: string) => void;
  onClose: () => void;
}

export function SignatureModal({
  signatures,
  activeSignatureId,
  onUpdateSignatures,
  onSelectForPlacement,
  onClose,
}: SignatureModalProps) {
  const handleAdd = async () => {
    if (signatures.length >= 10) {
      toast("info", "Limit reached", "You can store a maximum of 10 PNG signatures.");
      return;
    }
    const selected = await open({
      multiple: false,
      filters: [{ name: "PNG Signature", extensions: ["png"] }],
    });
    if (!selected || Array.isArray(selected)) return;
    try {
      const next = await ipc.addSignature(selected);
      onUpdateSignatures(next);
      const newest = next[next.length - 1];
      if (newest) onSelectForPlacement(newest.id);
      toast("success", "Signature added", `${next.length}/10 signatures saved.`);
    } catch (e) {
      toast("error", "Could not add signature", errorMessage(e));
    }
  };

  const handleDelete = async (id: string) => {
    try {
      const next = await ipc.deleteSignature(id);
      onUpdateSignatures(next);
    } catch (e) {
      toast("error", "Delete failed", errorMessage(e));
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-lg" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="modal-header">
          <div className="modal-title-row">
            <h2>PNG Signatures</h2>
            <span className="pill">{signatures.length} / 10</span>
          </div>
          <button type="button" className="btn btn-icon btn-sm" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>

        <div className="modal-body">
          <div className="merge-toolbar">
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleAdd}
              disabled={signatures.length >= 10}
            >
              <PlusIcon />
              <span>Add PNG Signature…</span>
            </button>
            <span className="organize-hint">
              Click a signature to place it on the PDF with a transparent background
            </span>
          </div>

          {signatures.length === 0 ? (
            <div className="empty-box">
              <p>No signatures saved yet. Add up to 10 transparent PNG signatures.</p>
            </div>
          ) : (
            <div className="sig-grid">
              {signatures.map((sig) => (
                <div
                  key={sig.id}
                  className={`sig-card ${activeSignatureId === sig.id ? "is-selected" : ""}`}
                  onClick={() => {
                    onSelectForPlacement(sig.id);
                    onClose();
                  }}
                >
                  <div className="sig-preview sig-checker">
                    <img src={`data:image/png;base64,${sig.base64Png}`} alt={sig.name} />
                  </div>
                  <div className="sig-footer">
                    <span className="sig-name" title={sig.name}>{sig.name}</span>
                    <button
                      type="button"
                      className="btn btn-icon btn-sm btn-danger-ghost"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDelete(sig.id);
                      }}
                      title="Delete signature"
                    >
                      <TrashIcon />
                    </button>
                  </div>
                </div>
              ))}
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
