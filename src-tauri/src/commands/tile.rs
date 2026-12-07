//! Tauri command handlers for Poster / Tile Printing.

use std::collections::HashMap;

use serde::Serialize;
use tauri::{AppHandle, State};

use super::document::{compose_with_progress, source_ids};
use crate::pdf::annotate::FormValue;
use crate::pdf::compose::{serialize, PageSpec};
use crate::pdf::tile::{generate_tiled_pdf as build_tiled_doc, TileOptions, TileSummary};
use crate::state::{blocking, write_atomic, AppState};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TiledPdfResult {
    pub path: String,
    pub size: u64,
    pub summary: TileSummary,
}

/// Composes the active document, splits selected pages into an A4 tiled PDF,
/// and saves the result atomically to `output`.
#[tauri::command]
pub async fn generate_tiled_pdf(
    pages: Vec<PageSpec>,
    form_values: Option<HashMap<String, FormValue>>,
    form_font_size: Option<f64>,
    form_font_sizes: Option<HashMap<String, f64>>,
    options: TileOptions,
    output: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<TiledPdfResult, String> {
    let sources = state.sources_for(source_ids(&pages).iter())?;
    let form_values = form_values.unwrap_or_default();
    let form_font_size = form_font_size.unwrap_or(12.0);
    let form_font_sizes = form_font_sizes.unwrap_or_default();

    blocking(move || {
        let doc = compose_with_progress(
            &app,
            "tile",
            &sources,
            &pages,
            &form_values,
            form_font_size,
            &form_font_sizes,
        )?;
        let (mut tiled, summary) = build_tiled_doc(&doc, &options)?;
        let bytes = serialize(&mut tiled)?;
        write_atomic(&output, &bytes)?;
        Ok(TiledPdfResult {
            path: output,
            size: bytes.len() as u64,
            summary,
        })
    })
    .await
}

/// Composes and tiles selected pages into an in-memory A4 PDF for direct printing.
#[tauri::command]
pub async fn generate_tiled_pdf_bytes(
    pages: Vec<PageSpec>,
    form_values: Option<HashMap<String, FormValue>>,
    form_font_size: Option<f64>,
    form_font_sizes: Option<HashMap<String, f64>>,
    options: TileOptions,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<tauri::ipc::Response, String> {
    let sources = state.sources_for(source_ids(&pages).iter())?;
    let form_values = form_values.unwrap_or_default();
    let form_font_size = form_font_size.unwrap_or(12.0);
    let form_font_sizes = form_font_sizes.unwrap_or_default();

    let bytes = blocking(move || {
        let doc = compose_with_progress(
            &app,
            "tile",
            &sources,
            &pages,
            &form_values,
            form_font_size,
            &form_font_sizes,
        )?;
        let (mut tiled, _summary) = build_tiled_doc(&doc, &options)?;
        serialize(&mut tiled)
    })
    .await?;

    Ok(tauri::ipc::Response::new(bytes))
}
