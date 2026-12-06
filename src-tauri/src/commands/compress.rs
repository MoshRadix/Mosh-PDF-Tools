//! Compression: estimate in memory first, then save on demand.

use std::collections::HashMap;

use serde::Serialize;
use tauri::{AppHandle, State};

use super::document::{compose_with_progress, source_ids};
use crate::pdf::annotate::FormValue;
use crate::pdf::compose::{serialize, serialized_size, PageSpec};
use crate::pdf::compress::{compress, CompressStats, Preset};
use crate::state::{blocking, emit_progress, write_atomic, AppState, CompressedJob, SaveResult};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompressEstimate {
    pub job_id: String,
    pub preset: Preset,
    pub original_size: u64,
    pub compressed_size: u64,
    pub saved_bytes: u64,
    pub saved_percent: f64,
    pub stats: CompressStats,
}

/// Compresses the current document (as described by `pages`) in memory and
/// reports original vs. resulting size. The result is kept until it is saved
/// with [`save_compressed`] or dropped with [`discard_compressed`].
#[tauri::command]
pub async fn compress_document(
    pages: Vec<PageSpec>,
    form_values: Option<HashMap<String, FormValue>>,
    form_font_size: Option<f64>,
    form_font_sizes: Option<HashMap<String, f64>>,
    preset: Preset,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<CompressEstimate, String> {
    let sources = state.sources_for(source_ids(&pages).iter())?;
    let job_id = state.next_id("job");
    let form_values = form_values.unwrap_or_default();
    let form_font_size = form_font_size.unwrap_or(12.0);
    let form_font_sizes = form_font_sizes.unwrap_or_default();

    let (job, original_size, stats) = blocking(move || {
        // If the page list is exactly one untouched source file, its size on disk is the baseline.
        let untouched = if form_values.is_empty() && pages.iter().all(|p| p.annotations().is_empty()) {
            match pages.first() {
                Some(PageSpec::Pdf { source, .. }) => sources.get(source).filter(|src| {
                    pages.len() == src.doc.get_pages().len()
                        && pages.iter().enumerate().all(|(i, p)| {
                            matches!(p, PageSpec::Pdf { source: s, index, rotation, .. }
                                if s == source && *index as usize == i && rotation % 360 == 0)
                        })
                }),
                _ => None,
            }
        } else {
            None
        };

        let mut doc = compose_with_progress(
            &app,
            "compress",
            &sources,
            &pages,
            &form_values,
            form_font_size,
            &form_font_sizes,
        )?;
        let original_size = match untouched {
            Some(src) => src.size,
            None => {
                emit_progress(&app, "compress", "Measuring original", 0, 0);
                serialized_size(&mut doc)?
            }
        };

        let stats = compress(&mut doc, preset, &|phase, c, t| emit_progress(&app, "compress", phase, c, t));
        emit_progress(&app, "compress", "Writing PDF", 0, 0);
        let mut bytes = serialize(&mut doc)?;

        // Never hand back something larger than an untouched original.
        if let Some(src) = untouched {
            if bytes.len() as u64 >= src.size {
                if let Ok(orig) = std::fs::read(&src.path) {
                    bytes = orig;
                }
            }
        }
        Ok((CompressedJob { bytes, page_count: pages.len() as u32 }, original_size, stats))
    })
    .await?;

    let compressed_size = job.bytes.len() as u64;
    let saved_bytes = original_size.saturating_sub(compressed_size);
    let saved_percent = if original_size > 0 { saved_bytes as f64 * 100.0 / original_size as f64 } else { 0.0 };
    state.jobs.lock().map_err(|_| "State lock poisoned")?.insert(job_id.clone(), job);

    Ok(CompressEstimate { job_id, preset, original_size, compressed_size, saved_bytes, saved_percent, stats })
}

/// Writes a previously computed compression result to disk.
#[tauri::command]
pub async fn save_compressed(job_id: String, output: String, state: State<'_, AppState>) -> Result<SaveResult, String> {
    let job = state
        .jobs
        .lock()
        .map_err(|_| "State lock poisoned")?
        .remove(&job_id)
        .ok_or("This compression result has expired. Please run it again.")?;
    blocking(move || {
        write_atomic(&output, &job.bytes)?;
        Ok(SaveResult { path: output, size: job.bytes.len() as u64, page_count: job.page_count })
    })
    .await
}

#[tauri::command]
pub fn discard_compressed(job_id: String, state: State<'_, AppState>) -> Result<(), String> {
    state.jobs.lock().map_err(|_| "State lock poisoned")?.remove(&job_id);
    Ok(())
}
