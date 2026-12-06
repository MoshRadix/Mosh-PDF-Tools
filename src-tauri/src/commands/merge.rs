//! Merging multiple PDF files into one.

use std::collections::HashMap;

use lopdf::Document;
use rayon::prelude::*;
use std::sync::atomic::{AtomicU32, Ordering};
use tauri::AppHandle;

use crate::pdf::compose::{all_pages, compose, load_document, serialize, PageSpec};
use crate::state::{blocking, emit_progress, file_name, write_atomic, SaveResult};

/// Merges `paths` (in order) into a single PDF written to `output`.
#[tauri::command]
pub async fn merge_pdfs(paths: Vec<String>, output: String, app: AppHandle) -> Result<SaveResult, String> {
    if paths.len() < 2 {
        return Err("Add at least two PDF files to merge.".into());
    }
    blocking(move || {
        let total = paths.len() as u32;
        let loaded = AtomicU32::new(0);
        emit_progress(&app, "merge", "Reading files", 0, total);

        // Parse all inputs in parallel.
        let docs: Vec<Document> = paths
            .par_iter()
            .map(|p| {
                let doc = load_document(p).map_err(|e| format!("{}: {e}", file_name(p)));
                let n = loaded.fetch_add(1, Ordering::Relaxed) + 1;
                emit_progress(&app, "merge", "Reading files", n, total);
                doc
            })
            .collect::<Result<_, _>>()?;

        let keys: Vec<String> = (0..docs.len()).map(|i| format!("f{i}")).collect();
        let mut pages: Vec<PageSpec> = Vec::new();
        let mut sources: HashMap<String, &Document> = HashMap::new();
        for (key, doc) in keys.iter().zip(&docs) {
            pages.extend(all_pages(key, doc.get_pages().len()));
            sources.insert(key.clone(), doc);
        }

        let step = (pages.len() as u32 / 50).max(1);
        let mut merged = compose(&sources, &pages, &|c, t| {
            if c % step == 0 || c == t {
                emit_progress(&app, "merge", "Combining pages", c, t);
            }
        })?;
        emit_progress(&app, "merge", "Writing PDF", 0, 0);
        let bytes = serialize(&mut merged)?;
        write_atomic(&output, &bytes)?;
        Ok(SaveResult { path: output, size: bytes.len() as u64, page_count: pages.len() as u32 })
    })
    .await
}
