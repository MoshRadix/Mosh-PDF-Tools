import { formatBytes, modKey } from "../lib/format";
import type { OpenDoc } from "../lib/docState";
import {
  CloseIcon,
  CompressIcon,
  FilePdfIcon,
  FolderOpenIcon,
  GridIcon,
  InfoIcon,
  MergeIcon,
  PrintIcon,
  RedoIcon,
  SaveIcon,
  SidebarIcon,
  UndoIcon,
} from "./Icons";

interface ToolbarProps {
  docs: OpenDoc[];
  activeDoc: OpenDoc | null;
  sidebarOpen: boolean;
  organizeMode: boolean;
  annotateMode: boolean;
  onToggleSidebar: () => void;
  onToggleOrganize: () => void;
  onToggleAnnotate: () => void;
  onSelectDoc: (id: string) => void;
  onCloseDoc: (id: string) => void;
  onOpen: () => void;
  onSave: (saveAs?: boolean) => void;
  onUndo: () => void;
  onRedo: () => void;
  onOpenMerge: () => void;
  onOpenCompress: () => void;
  onOpenPrint: () => void;
  onOpenTile: () => void;
  onOpenInfo: () => void;
  onOpenAbout: () => void;
}

export function Toolbar({
  docs,
  activeDoc,
  sidebarOpen,
  organizeMode,
  annotateMode,
  onToggleSidebar,
  onToggleOrganize,
  onToggleAnnotate,
  onSelectDoc,
  onCloseDoc,
  onOpen,
  onSave,
  onUndo,
  onRedo,
  onOpenMerge,
  onOpenCompress,
  onOpenPrint,
  onOpenTile,
  onOpenInfo,
  onOpenAbout,
}: ToolbarProps) {
  return (
    <header className="toolbar">
      <div className="toolbar-group">
        <button
          type="button"
          className={`btn btn-icon ${sidebarOpen && !organizeMode ? "is-active" : ""}`}
          onClick={onToggleSidebar}
          disabled={!activeDoc || organizeMode}
          title="Toggle Thumbnails Sidebar"
        >
          <SidebarIcon />
        </button>

        <button
          type="button"
          className={`btn btn-secondary ${organizeMode ? "is-active-pill" : ""}`}
          onClick={onToggleOrganize}
          disabled={!activeDoc}
          title="Organize & Sort Pages Grid"
        >
          <GridIcon />
          <span>Organize</span>
        </button>

        <button
          type="button"
          className={`btn btn-secondary ${annotateMode && !organizeMode ? "is-active-pill" : ""}`}
          onClick={onToggleAnnotate}
          disabled={!activeDoc}
          title="Edit, Annotate, Highlight & Draw"
        >
          <span>Annotate</span>
        </button>

        <button
          type="button"
          className="btn btn-secondary"
          onClick={onOpen}
          title={`Open PDF (${modKey}+O)`}
        >
          <FolderOpenIcon />
          <span>Open</span>
        </button>

        {activeDoc && (
          <div className="btn-pair">
            <button
              type="button"
              className="btn btn-icon"
              onClick={onUndo}
              disabled={activeDoc.past.length === 0}
              title={`Undo (${modKey}+Z)`}
            >
              <UndoIcon />
            </button>
            <button
              type="button"
              className="btn btn-icon"
              onClick={onRedo}
              disabled={activeDoc.future.length === 0}
              title={`Redo (${modKey}+Shift+Z)`}
            >
              <RedoIcon />
            </button>
          </div>
        )}
      </div>

      {/* Document tabs / title */}
      <div className="toolbar-center">
        {docs.length > 0 ? (
          <div className="tab-strip" role="tablist">
            {docs.map((doc) => {
              const isActive = doc.id === activeDoc?.id;
              return (
                <div
                  key={doc.id}
                  role="tab"
                  aria-selected={isActive}
                  className={`doc-tab ${isActive ? "is-active" : ""}`}
                  onClick={() => onSelectDoc(doc.id)}
                  title={doc.path ?? doc.title}
                >
                  <FilePdfIcon className="doc-tab-icon" />
                  <span className="doc-tab-title">{doc.title}</span>
                  {doc.dirty && <span className="dirty-dot" title="Unsaved changes" />}
                  <button
                    type="button"
                    className="doc-tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseDoc(doc.id);
                    }}
                    title="Close document"
                    aria-label={`Close ${doc.title}`}
                  >
                    <CloseIcon width={12} height={12} />
                  </button>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="app-brand">Mosh PDF Tools</div>
        )}
      </div>

      {/* Right actions */}
      <div className="toolbar-group">
        {activeDoc && (
          <div className="meta-pills">
            <span className="pill">{activeDoc.pages.length} {activeDoc.pages.length === 1 ? "page" : "pages"}</span>
            {activeDoc.diskSize !== null && (
              <span className="pill">{formatBytes(activeDoc.diskSize)}</span>
            )}
          </div>
        )}

        <button
          type="button"
          className="btn btn-secondary"
          onClick={onOpenMerge}
          title="Merge multiple PDFs"
        >
          <MergeIcon />
          <span>Merge</span>
        </button>

        <button
          type="button"
          className="btn btn-secondary"
          onClick={onOpenCompress}
          disabled={!activeDoc}
          title="Compress PDF"
        >
          <CompressIcon />
          <span>Compress</span>
        </button>

        <div className="btn-split">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onOpenPrint}
            disabled={!activeDoc}
            title={`Print PDF (${modKey}+P)`}
          >
            <PrintIcon />
            <span>Print</span>
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-split-menu"
            onClick={onOpenTile}
            disabled={!activeDoc}
            title="Poster / Tile Print across multiple A4 sheets"
          >
            Tile…
          </button>
        </div>

        <button
          type="button"
          className="btn btn-secondary"
          onClick={onOpenInfo}
          disabled={!activeDoc}
          title={`PDF Information & Metadata (${modKey}+I)`}
        >
          <InfoIcon />
          <span>Info</span>
        </button>

        <button
          type="button"
          className="btn btn-secondary"
          onClick={onOpenAbout}
          title="About Mosh PDF Tools & Updates"
        >
          <span>About</span>
        </button>

        {activeDoc && (
          <div className="btn-split">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => onSave(false)}
              title={`Save (${modKey}+S)`}
            >
              <SaveIcon />
              <span>{activeDoc.dirty || !activeDoc.path ? "Save" : "Saved"}</span>
            </button>
            <button
              type="button"
              className="btn btn-primary btn-split-menu"
              onClick={() => onSave(true)}
              title={`Save As (${modKey}+Shift+S)`}
            >
              As…
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
