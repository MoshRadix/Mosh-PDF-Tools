//! Opening documents and saving the edited page list.

use std::collections::HashMap;
use std::sync::Arc;

use lopdf::{decode_text_string, Document, Object};
use serde::Serialize;
use tauri::{AppHandle, State};

use super::signatures::load_signature_png;
use crate::pdf::annotate::{apply_forms, FormValue, PageAnnotation};
use crate::pdf::compose::{compose_with_signatures, load_document, serialize, PageSpec};
use crate::pdf::metadata::apply_audit_metadata;
use crate::state::{blocking, emit_progress, file_name, write_atomic, AppState, SaveResult, SourceDoc};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfInfo {
    pub id: String,
    pub path: String,
    pub name: String,
    pub size: u64,
    pub page_count: u32,
}

fn ensure_pdf_path(path: &str) -> Result<(), String> {
    let lower = path.to_lowercase();
    if lower.ends_with(".pdf") {
        Ok(())
    } else {
        Err(format!("'{}' is not a PDF file.", file_name(path)))
    }
}

/// Parses a PDF with lopdf and registers it as an editing source.
#[tauri::command]
pub async fn open_pdf(path: String, state: State<'_, AppState>) -> Result<PdfInfo, String> {
    ensure_pdf_path(&path)?;
    let p = path.clone();
    let src = blocking(move || {
        let size = std::fs::metadata(&p).map_err(|e| format!("Cannot read '{p}': {e}"))?.len();
        let doc = load_document(&p)?;
        Ok(SourceDoc { path: p, size, doc })
    })
    .await?;

    let id = state.next_id("src");
    let info = PdfInfo {
        id: id.clone(),
        name: file_name(&src.path),
        path: src.path.clone(),
        size: src.size,
        page_count: src.doc.get_pages().len() as u32,
    };
    state.sources.lock().map_err(|_| "State lock poisoned")?.insert(id, Arc::new(src));
    Ok(info)
}

/// Returns the raw bytes of a PDF for client-side rendering with PDF.js.
/// Uses a binary IPC response (no JSON/base64 overhead).
#[tauri::command]
pub async fn read_pdf_bytes(path: String) -> Result<tauri::ipc::Response, String> {
    ensure_pdf_path(&path)?;
    let bytes = blocking(move || std::fs::read(&path).map_err(|e| format!("Cannot read file: {e}"))).await?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Lightweight metadata (page count and size) without fully loading the file.
#[tauri::command]
pub async fn pdf_info(path: String) -> Result<PdfInfo, String> {
    ensure_pdf_path(&path)?;
    blocking(move || {
        let size = std::fs::metadata(&path).map_err(|e| format!("Cannot read file: {e}"))?.len();
        let page_count = match Document::load_metadata(&path) {
            Ok(meta) if meta.page_count > 0 => meta.page_count,
            _ => load_document(&path)?.get_pages().len() as u32,
        };
        Ok(PdfInfo { id: String::new(), name: file_name(&path), path, size, page_count })
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataEntry {
    pub key: String,
    pub value: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfProperties {
    pub name: String,
    pub path: String,
    pub size: u64,
    pub page_count: u32,
    pub pdf_version: String,
    pub has_forms: bool,
    pub annotation_count: u32,
    pub title: Option<String>,
    pub author: Option<String>,
    pub subject: Option<String>,
    pub keywords: Option<String>,
    pub creator: Option<String>,
    pub producer: Option<String>,
    pub creation_date: Option<String>,
    pub mod_date: Option<String>,
    pub custom_metadata: Vec<MetadataEntry>,
}

/// Returns file, structure, and /Info metadata (including custom/audit entries).
/// Reads from `path` on disk when provided (so freshly saved metadata is shown),
/// otherwise from the loaded `source_id`.
#[tauri::command]
pub async fn pdf_properties(
    source_id: Option<String>,
    path: Option<String>,
    state: State<'_, AppState>,
) -> Result<PdfProperties, String> {
    if let Some(p) = path {
        return blocking(move || {
            let size = std::fs::metadata(&p).map_err(|e| format!("Cannot read '{p}': {e}"))?.len();
            let doc = load_document(&p)?;
            Ok(extract_properties(&doc, &p, size))
        })
        .await;
    }

    let sid = source_id.ok_or("Provide either sourceId or path.")?;
    let map = state.sources.lock().map_err(|_| "State lock poisoned")?;
    let src = map
        .get(&sid)
        .ok_or_else(|| format!("Source '{sid}' is not loaded."))?;
    Ok(extract_properties(&src.doc, &src.path, src.size))
}

fn extract_properties(doc: &Document, path: &str, size: u64) -> PdfProperties {
    let pages = doc.get_pages();

    let has_forms = doc
        .catalog()
        .map(|c| c.has(b"AcroForm"))
        .unwrap_or(false);

    let mut annotation_count = 0u32;
    for &pid in pages.values() {
        if let Ok(pdict) = doc.get_dictionary(pid) {
            if let Ok(arr) = pdict.get_deref(b"Annots", doc).and_then(Object::as_array) {
                annotation_count += arr.len() as u32;
            }
        }
    }

    let mut title = None;
    let mut author = None;
    let mut subject = None;
    let mut keywords = None;
    let mut creator = None;
    let mut producer = None;
    let mut creation_date = None;
    let mut mod_date = None;
    let mut custom_metadata = Vec::new();

    if let Ok(info_obj) = doc.trailer.get_deref(b"Info", doc) {
        if let Ok(info) = info_obj.as_dict() {
            for (k, v) in info.iter() {
                let key = String::from_utf8_lossy(k).into_owned();
                let val = decode_text_string(v).unwrap_or_else(|_| match v {
                    Object::Name(n) => String::from_utf8_lossy(n).into_owned(),
                    Object::Integer(i) => i.to_string(),
                    Object::Boolean(b) => b.to_string(),
                    _ => String::new(),
                });
                if val.is_empty() {
                    continue;
                }
                match key.as_str() {
                    "Title" => title = Some(val),
                    "Author" => author = Some(val),
                    "Subject" => subject = Some(val),
                    "Keywords" => keywords = Some(val),
                    "Creator" => creator = Some(val),
                    "Producer" => producer = Some(val),
                    "CreationDate" => creation_date = Some(val),
                    "ModDate" => mod_date = Some(val),
                    _ => custom_metadata.push(MetadataEntry { key, value: val }),
                }
            }
        }
    }

    PdfProperties {
        name: file_name(path),
        path: path.to_string(),
        size,
        page_count: pages.len() as u32,
        pdf_version: doc.version.clone(),
        has_forms,
        annotation_count,
        title,
        author,
        subject,
        keywords,
        creator,
        producer,
        creation_date,
        mod_date,
        custom_metadata,
    }
}

/// Releases sources that are no longer referenced by any open document.
#[tauri::command]
pub fn close_sources(ids: Vec<String>, state: State<'_, AppState>) -> Result<(), String> {
    let mut map = state.sources.lock().map_err(|_| "State lock poisoned")?;
    for id in ids {
        map.remove(&id);
    }
    Ok(())
}

/// Resolves all signature PNGs referenced by `pages` and returns `(sig_map, has_signature)`.
pub(crate) fn resolve_signatures(
    app: &AppHandle,
    pages: &[PageSpec],
) -> Result<(HashMap<String, Vec<u8>>, bool), String> {
    let mut map = HashMap::new();
    let mut has_sig = false;
    for page in pages {
        for annot in page.annotations() {
            if let PageAnnotation::Signature { signature_id, .. } = annot {
                has_sig = true;
                if !map.contains_key(signature_id) {
                    let bytes = load_signature_png(app, signature_id)?;
                    map.insert(signature_id.clone(), bytes);
                }
            }
        }
    }
    Ok((map, has_sig))
}

/// Composes `pages` from the given loaded sources, reporting progress for `task`.
pub(crate) fn compose_with_progress(
    app: &AppHandle,
    task: &str,
    sources: &HashMap<String, Arc<SourceDoc>>,
    pages: &[PageSpec],
    form_values: &HashMap<String, FormValue>,
    form_font_size: f64,
    form_font_sizes: &HashMap<String, f64>,
) -> Result<Document, String> {
    let (signatures, has_sig) = resolve_signatures(app, pages)?;
    let docs: HashMap<String, &Document> = sources.iter().map(|(k, v)| (k.clone(), &v.doc)).collect();
    let step = (pages.len() as u32 / 50).max(1);
    let mut doc = compose_with_signatures(&docs, pages, &signatures, &|c, t| {
        if c % step == 0 || c == t {
            emit_progress(app, task, "Assembling pages", c, t);
        }
    })?;
    apply_forms(&mut doc, &docs, form_values, form_font_size, form_font_sizes);
    apply_audit_metadata(&mut doc, has_sig);
    Ok(doc)
}

pub(crate) fn source_ids(pages: &[PageSpec]) -> Vec<String> {
    let mut ids: Vec<String> = pages
        .iter()
        .filter_map(|p| match p {
            PageSpec::Pdf { source, .. } => Some(source.clone()),
            PageSpec::Blank { .. } => None,
        })
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

/// Saves the edited document (deletions, insertions, reordering, rotation,
/// annotations, and filled form fields) to `output`.
#[tauri::command]
pub async fn save_document(
    pages: Vec<PageSpec>,
    form_values: Option<HashMap<String, FormValue>>,
    form_font_size: Option<f64>,
    form_font_sizes: Option<HashMap<String, f64>>,
    output: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<SaveResult, String> {
    let sources = state.sources_for(source_ids(&pages).iter())?;
    let form_values = form_values.unwrap_or_default();
    let form_font_size = form_font_size.unwrap_or(12.0);
    let form_font_sizes = form_font_sizes.unwrap_or_default();
    blocking(move || {
        let mut doc = compose_with_progress(
            &app,
            "save",
            &sources,
            &pages,
            &form_values,
            form_font_size,
            &form_font_sizes,
        )?;
        emit_progress(&app, "save", "Writing PDF", 0, 0);
        let bytes = serialize(&mut doc)?;
        write_atomic(&output, &bytes)?;
        Ok(SaveResult { path: output, size: bytes.len() as u64, page_count: pages.len() as u32 })
    })
    .await
}
