import { useEffect, useState } from "react";
import type { OpenDoc } from "../lib/docState";
import { formatBytes } from "../lib/format";
import { errorMessage, ipc, type PdfProperties } from "../lib/ipc";
import { CloseIcon, InfoIcon } from "./Icons";

interface InfoModalProps {
  doc: OpenDoc;
  onClose: () => void;
}

const AUDIT_LABELS: Record<string, string> = {
  MachineName: "Machine Name",
  UserName: "User Name",
  IPAddress: "IP Address",
  SavedAt: "Saved At",
  SignatureInserted: "Signature Inserted",
};

function formatPdfDate(raw?: string | null): string {
  if (!raw) return "—";
  const m = /^D:(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?(Z|[+-]\d{2}'?\d{2}'?)?/.exec(raw);
  if (!m) return raw;
  const [, y, mo, d, hh = "00", mm = "00", ss = "00", tz = ""] = m;
  return `${y}-${mo}-${d} ${hh}:${mm}:${ss}${tz ? ` ${tz}` : ""}`;
}

export function InfoModal({ doc, onClose }: InfoModalProps) {
  const [props, setProps] = useState<PdfProperties | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const primarySourceId = doc.pages.find((p) => p.spec.kind === "pdf")?.spec;
  const sourceId = primarySourceId?.kind === "pdf" ? primarySourceId.source : null;

  useEffect(() => {
    const diskPath = !doc.dirty && doc.path ? doc.path : null;
    if (!sourceId && !diskPath) return;
    let alive = true;
    ipc
      .pdfProperties(sourceId, diskPath)
      .then((res) => {
        if (alive) setProps(res);
      })
      .catch((e) => {
        if (alive) setErr(errorMessage(e));
      });
    return () => {
      alive = false;
    };
  }, [sourceId, doc.dirty, doc.path]);

  const userSigCount = doc.pages.reduce(
    (sum, p) => sum + p.annotations.filter((a) => a.kind === "signature").length,
    0,
  );
  const userAnnotCount = doc.pages.reduce((sum, p) => sum + p.annotations.length, 0);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-lg" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="modal-header">
          <div className="modal-title-row">
            <InfoIcon />
            <h2>PDF Information &amp; Metadata</h2>
          </div>
          <button type="button" className="btn btn-icon btn-sm" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>

        <div className="modal-body">
          {err && <div className="inline-progress">{err}</div>}

          <section className="info-section">
            <h3>File &amp; Document</h3>
            <dl className="info-grid">
              <dt>File Name</dt>
              <dd>{doc.title}</dd>
              <dt>Location</dt>
              <dd className="info-mono">{doc.path ?? "Unsaved document"}</dd>
              <dt>File Size</dt>
              <dd>{doc.diskSize !== null ? formatBytes(doc.diskSize) : "—"}</dd>
              <dt>Pages</dt>
              <dd>{doc.pages.length}</dd>
              <dt>PDF Version</dt>
              <dd>{props?.pdfVersion ?? "—"}</dd>
              <dt>Fillable Forms</dt>
              <dd>{props ? (props.hasForms ? "Yes" : "No") : "—"}</dd>
              <dt>Annotations</dt>
              <dd>
                {(props?.annotationCount ?? 0) + userAnnotCount}
                {userSigCount > 0 ? ` (${userSigCount} new signature${userSigCount > 1 ? "s" : ""})` : ""}
              </dd>
            </dl>
          </section>

          {props && (
            <>
              <section className="info-section">
                <h3>Standard PDF Metadata</h3>
                <dl className="info-grid">
                  <dt>Title</dt>
                  <dd>{props.title || "—"}</dd>
                  <dt>Author</dt>
                  <dd>{props.author || "—"}</dd>
                  <dt>Subject</dt>
                  <dd>{props.subject || "—"}</dd>
                  <dt>Keywords</dt>
                  <dd>{props.keywords || "—"}</dd>
                  <dt>Creator</dt>
                  <dd>{props.creator || "—"}</dd>
                  <dt>Producer</dt>
                  <dd>{props.producer || "—"}</dd>
                  <dt>Created</dt>
                  <dd>{formatPdfDate(props.creationDate)}</dd>
                  <dt>Modified</dt>
                  <dd>{formatPdfDate(props.modDate)}</dd>
                </dl>
              </section>

              <section className="info-section">
                <h3>Audit &amp; Custom Metadata</h3>
                {props.customMetadata.length === 0 ? (
                  <p className="info-empty">No custom or audit metadata recorded in this PDF yet. Save the document to embed audit metadata.</p>
                ) : (
                  <dl className="info-grid">
                    {props.customMetadata.map((entry) => (
                      <div key={entry.key} className="info-pair-contents">
                        <dt>{AUDIT_LABELS[entry.key] ?? entry.key}</dt>
                        <dd className="info-mono">{entry.value}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </section>
            </>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-primary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
