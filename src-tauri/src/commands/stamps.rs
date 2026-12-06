//! Persistent storage for up to 10 custom stamps.

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

pub const MAX_STAMPS: usize = 10;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StampItem {
    pub id: String,
    pub text: String,
    pub color: [f64; 3],
    pub rounded_border: bool,
}

#[derive(Default, Serialize, Deserialize)]
struct StampStore {
    items: Vec<StampItem>,
}

fn manifest_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Cannot resolve app data dir: {e}"))?
        .join("stamps");
    fs::create_dir_all(&dir).map_err(|e| format!("Cannot create stamps dir: {e}"))?;
    Ok(dir.join("manifest.json"))
}

fn read_store(app: &AppHandle) -> Result<StampStore, String> {
    let path = manifest_path(app)?;
    if !path.exists() {
        return Ok(StampStore::default());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("Cannot read stamps: {e}"))?;
    serde_json::from_str(&raw).map_err(|e| format!("Corrupt stamps manifest: {e}"))
}

fn write_store(app: &AppHandle, store: &StampStore) -> Result<(), String> {
    let path = manifest_path(app)?;
    let json = serde_json::to_string_pretty(store).map_err(|e| format!("Serialize error: {e}"))?;
    fs::write(path, json).map_err(|e| format!("Cannot save stamps: {e}"))
}

#[tauri::command]
pub fn list_stamps(app: AppHandle) -> Result<Vec<StampItem>, String> {
    Ok(read_store(&app)?.items)
}

#[tauri::command]
pub fn add_stamp(
    text: String,
    color: [f64; 3],
    rounded_border: bool,
    app: AppHandle,
) -> Result<Vec<StampItem>, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("Stamp text cannot be empty.".into());
    }
    let mut store = read_store(&app)?;
    if store.items.len() >= MAX_STAMPS {
        return Err(format!("Maximum of {MAX_STAMPS} custom stamps reached. Delete one first."));
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let id = format!("stamp-{stamp}-{}", store.items.len() + 1);
    store.items.push(StampItem {
        id,
        text: trimmed.to_string(),
        color,
        rounded_border,
    });
    write_store(&app, &store)?;
    Ok(store.items)
}

#[tauri::command]
pub fn delete_stamp(id: String, app: AppHandle) -> Result<Vec<StampItem>, String> {
    let mut store = read_store(&app)?;
    store.items.retain(|s| s.id != id);
    write_store(&app, &store)?;
    Ok(store.items)
}
