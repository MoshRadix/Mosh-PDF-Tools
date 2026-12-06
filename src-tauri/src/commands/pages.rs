//! File-level page commands: delete pages from / insert pages into a PDF on
//! disk in a single call.
//!
//! The interactive editor batches edits in the UI (for instant undo/redo) and
//! commits them with `save_document`; these commands expose the same Rust
//! composition engine for one-shot operations and scripting.

use std::collections::{HashMap, HashSet};

use lopdf::Document;
use serde::Deserialize;
use tauri::AppHandle;

use crate::pdf::compose::{compose, load_document, serialize, PageSpec, A4};
use crate::state::{blocking, emit_progress, write_atomic, SaveResult};

fn finish(
    app: &AppHandle,
    task: &str,
    sources: &HashMap<String, &Document>,
    pages: &[PageSpec],
    output: &str,
) -> Result<SaveResult, String> {
    let mut doc = compose(sources, pages, &|c, t| emit_progress(app, task, "Assembling pages", c, t))?;
    emit_progress(app, task, "Writing PDF", 0, 0);
    let bytes = serialize(&mut doc)?;
    write_atomic(output, &bytes)?;
    Ok(SaveResult { path: output.to_string(), size: bytes.len() as u64, page_count: pages.len() as u32 })
}

/// Deletes the given 1-based page numbers from `input` and writes `output`.
#[tauri::command]
pub async fn delete_pages(input: String, pages: Vec<u32>, output: String, app: AppHandle) -> Result<SaveResult, String> {
    blocking(move || {
        let doc = load_document(&input)?;
        let count = doc.get_pages().len() as u32;
        let remove: HashSet<u32> = pages.into_iter().collect();
        let keep: Vec<PageSpec> = (1..=count)
            .filter(|n| !remove.contains(n))
            .map(|n| PageSpec::Pdf { source: "in".into(), index: n - 1, rotation: 0, annotations: vec![] })
            .collect();
        if keep.is_empty() {
            return Err("You cannot delete every page of a document.".into());
        }
        let sources = HashMap::from([("in".to_string(), &doc)]);
        finish(&app, "delete", &sources, &keep, &output)
    })
    .await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlankSpec {
    pub count: u32,
    pub width: Option<f32>,
    pub height: Option<f32>,
}

/// Inserts pages into `input` at 0-based position `at` (0 = before the first
/// page, page count = append) and writes `output`.
///
/// Inserted pages come either from `source` (all pages, or the 1-based
/// `sourcePages` subset) or are `blank` pages.
#[tauri::command]
pub async fn insert_pages(
    input: String,
    output: String,
    at: u32,
    source: Option<String>,
    source_pages: Option<Vec<u32>>,
    blank: Option<BlankSpec>,
    app: AppHandle,
) -> Result<SaveResult, String> {
    blocking(move || {
        let target = load_document(&input)?;
        let other = match &source {
            Some(p) => Some(load_document(p)?),
            None => None,
        };
        let count = target.get_pages().len() as u32;
        let at = at.min(count);

        let mut inserted: Vec<PageSpec> = Vec::new();
        if let Some(other) = &other {
            let n = other.get_pages().len() as u32;
            let wanted = source_pages.unwrap_or_else(|| (1..=n).collect());
            for p in wanted {
                if p == 0 || p > n {
                    return Err(format!("Source page {p} is out of range (1-{n})."));
                }
                inserted.push(PageSpec::Pdf { source: "src".into(), index: p - 1, rotation: 0, annotations: vec![] });
            }
        }
        if let Some(b) = blank {
            for _ in 0..b.count.max(1) {
                inserted.push(PageSpec::Blank {
                    width: b.width.unwrap_or(A4.0),
                    height: b.height.unwrap_or(A4.1),
                    rotation: 0,
                    annotations: vec![],
                });
            }
        }
        if inserted.is_empty() {
            return Err("Nothing to insert: provide a source PDF or blank pages.".into());
        }

        let mut pages: Vec<PageSpec> = (0..at)
            .map(|i| PageSpec::Pdf { source: "in".into(), index: i, rotation: 0, annotations: vec![] })
            .collect();
        pages.extend(inserted);
        pages.extend((at..count).map(|i| PageSpec::Pdf { source: "in".into(), index: i, rotation: 0, annotations: vec![] }));

        let mut sources = HashMap::from([("in".to_string(), &target)]);
        if let Some(other) = &other {
            sources.insert("src".to_string(), other);
        }
        finish(&app, "insert", &sources, &pages, &output)
    })
    .await
}
