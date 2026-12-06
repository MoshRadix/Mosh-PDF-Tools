import { dismissToast, useBusy, useToasts } from "../lib/stores";
import { CloseIcon } from "./Icons";

export function ToastStack() {
  const toasts = useToasts();
  if (!toasts.length) return null;

  return (
    <div className="toast-stack" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.kind}`}>
          <div className="toast-content">
            <div className="toast-title">{t.title}</div>
            {t.message && <div className="toast-msg">{t.message}</div>}
          </div>
          {t.action && (
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              onClick={() => {
                t.action!.run();
                dismissToast(t.id);
              }}
            >
              {t.action.label}
            </button>
          )}
          <button
            type="button"
            className="btn btn-icon btn-sm"
            onClick={() => dismissToast(t.id)}
            aria-label="Dismiss"
          >
            <CloseIcon width={14} height={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

export function BusyOverlay() {
  const b = useBusy();
  if (!b || b.inline) return null;

  const pct =
    b.progress && b.progress.total > 0
      ? Math.round((b.progress.current / b.progress.total) * 100)
      : null;

  return (
    <div className="busy-overlay" role="status" aria-live="polite">
      <div className="busy-card">
        <div className="spinner spinner-lg" />
        <div className="busy-label">{b.progress?.phase || b.label}</div>
        {pct !== null && (
          <div className="busy-bar-wrap">
            <div className="busy-bar" style={{ width: `${pct}%` }} />
          </div>
        )}
      </div>
    </div>
  );
}

interface ConfirmDeleteProps {
  count: number;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDeleteModal({ count, onConfirm, onCancel }: ConfirmDeleteProps) {
  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal-card modal-sm" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="modal-header">
          <h2>Delete {count === 1 ? "Page" : `${count} Pages`}?</h2>
        </div>
        <div className="modal-body">
          <p className="confirm-text">
            Remove {count === 1 ? "the selected page" : `${count} selected pages`} from this document?
            You can undo this action anytime with Undo.
          </p>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="btn btn-danger" onClick={onConfirm} autoFocus>
            Delete {count === 1 ? "Page" : `${count} Pages`}
          </button>
        </div>
      </div>
    </div>
  );
}
