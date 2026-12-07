//! Shared application state and helpers used by the command handlers.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};

use lopdf::Document;
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::commands::print::PrintMsg;

/// A PDF loaded into memory and kept around so edits can be composed without
/// re-parsing the file on every save.
pub struct SourceDoc {
    pub path: String,
    pub size: u64,
    pub doc: Document,
}

/// A finished compression job waiting for the user to pick a save location.
pub struct CompressedJob {
    pub bytes: Vec<u8>,
    pub page_count: u32,
}

#[derive(Default)]
pub struct AppState {
    pub sources: Mutex<HashMap<String, Arc<SourceDoc>>>,
    pub jobs: Mutex<HashMap<String, CompressedJob>>,
    pub print_jobs: Mutex<HashMap<String, mpsc::SyncSender<PrintMsg>>>,
    counter: AtomicU64,
}

impl AppState {
    pub fn next_id(&self, prefix: &str) -> String {
        format!("{prefix}-{}", self.counter.fetch_add(1, Ordering::Relaxed) + 1)
    }

    /// Looks up all sources referenced by `ids`.
    pub fn sources_for<'a, I>(&self, ids: I) -> Result<HashMap<String, Arc<SourceDoc>>, String>
    where
        I: IntoIterator<Item = &'a String>,
    {
        let map = self.sources.lock().map_err(|_| "State lock poisoned")?;
        let mut out = HashMap::new();
        for id in ids {
            if !out.contains_key(id) {
                let src = map.get(id).ok_or_else(|| format!("Source '{id}' is no longer loaded."))?;
                out.insert(id.clone(), src.clone());
            }
        }
        Ok(out)
    }
}

/// Progress payload emitted on the `pdf://progress` channel.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressEvent {
    pub task: String,
    pub phase: String,
    pub current: u32,
    pub total: u32,
}

pub const PROGRESS_EVENT: &str = "pdf://progress";

/// Emits a progress event (throttled by the caller as appropriate).
pub fn emit_progress(app: &AppHandle, task: &str, phase: &str, current: u32, total: u32) {
    let _ = app.emit(
        PROGRESS_EVENT,
        ProgressEvent { task: task.into(), phase: phase.into(), current, total },
    );
}

/// Result of any command that writes a PDF to disk.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveResult {
    pub path: String,
    pub size: u64,
    pub page_count: u32,
}

/// Writes `bytes` to `path` atomically (temp file + rename) so a failed write
/// can never leave a truncated PDF — important when overwriting the file that
/// is currently open.
pub fn write_atomic(path: &str, bytes: &[u8]) -> Result<(), String> {
    let target = Path::new(path);
    let dir = target.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let file_name = target.file_name().ok_or("Invalid output path")?.to_string_lossy();
    let tmp = dir.join(format!(".{file_name}.mosh-tmp"));
    std::fs::write(&tmp, bytes).map_err(|e| format!("Could not write '{}': {e}", tmp.display()))?;
    std::fs::rename(&tmp, target).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Could not save '{path}' (is it open in another program?): {e}")
    })
}

pub fn file_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string())
}

/// Runs blocking work on Tauri's blocking thread pool and flattens join errors.
pub async fn blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("Background task failed: {e}"))?
}
