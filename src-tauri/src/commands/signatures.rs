//! Persistent storage for up to 10 transparent PNG signatures.

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use image::ImageFormat;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

pub const MAX_SIGNATURES: usize = 10;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureItem {
    pub id: String,
    pub name: String,
    /// PNG bytes encoded as base64 for instant preview in the webview.
    pub base64_png: String,
}

#[derive(Default, Serialize, Deserialize)]
struct SignatureStore {
    items: Vec<SignatureItem>,
}

fn store_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Cannot resolve app data dir: {e}"))?
        .join("signatures");
    fs::create_dir_all(&dir).map_err(|e| format!("Cannot create signatures dir: {e}"))?;
    Ok(dir)
}

fn manifest_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(store_dir(app)?.join("manifest.json"))
}

fn read_store(app: &AppHandle) -> Result<SignatureStore, String> {
    let path = manifest_path(app)?;
    if !path.exists() {
        return Ok(SignatureStore::default());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("Cannot read signatures: {e}"))?;
    serde_json::from_str(&raw).map_err(|e| format!("Corrupt signatures manifest: {e}"))
}

fn write_store(app: &AppHandle, store: &SignatureStore) -> Result<(), String> {
    let path = manifest_path(app)?;
    let json = serde_json::to_string_pretty(store).map_err(|e| format!("Serialize error: {e}"))?;
    fs::write(path, json).map_err(|e| format!("Cannot save signatures: {e}"))
}

pub fn load_signature_png(app: &AppHandle, id: &str) -> Result<Vec<u8>, String> {
    let store = read_store(app)?;
    let item = store
        .items
        .into_iter()
        .find(|s| s.id == id)
        .ok_or_else(|| format!("Signature '{id}' was not found."))?;
    decode_base64(&item.base64_png)
}

#[tauri::command]
pub fn list_signatures(app: AppHandle) -> Result<Vec<SignatureItem>, String> {
    Ok(read_store(&app)?.items)
}

#[tauri::command]
pub fn add_signature(path: String, name: Option<String>, app: AppHandle) -> Result<Vec<SignatureItem>, String> {
    let mut store = read_store(&app)?;
    if store.items.len() >= MAX_SIGNATURES {
        return Err(format!("Maximum of {MAX_SIGNATURES} signatures reached. Delete one first."));
    }
    let bytes = fs::read(&path).map_err(|e| format!("Cannot read PNG file: {e}"))?;
    // Validate it is a real PNG image.
    image::load_from_memory_with_format(&bytes, ImageFormat::Png)
        .map_err(|e| format!("Selected file is not a valid PNG image: {e}"))?;

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let id = format!("sig-{stamp}-{}", store.items.len() + 1);
    let label = name.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| {
        std::path::Path::new(&path)
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| format!("Signature {}", store.items.len() + 1))
    });

    store.items.push(SignatureItem {
        id,
        name: label,
        base64_png: encode_base64(&bytes),
    });
    write_store(&app, &store)?;
    Ok(store.items)
}

#[tauri::command]
pub fn delete_signature(id: String, app: AppHandle) -> Result<Vec<SignatureItem>, String> {
    let mut store = read_store(&app)?;
    store.items.retain(|s| s.id != id);
    write_store(&app, &store)?;
    Ok(store.items)
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn encode_base64(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64[((n >> 18) & 63) as usize] as char);
        out.push(B64[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { B64[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64[(n & 63) as usize] as char } else { '=' });
    }
    out
}

fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let mut table = [255u8; 256];
    for (i, &c) in B64.iter().enumerate() {
        table[c as usize] = i as u8;
    }
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if clean.len() % 4 != 0 {
        return Err("Invalid base64 signature data".into());
    }
    let mut out = Vec::with_capacity(clean.len() * 3 / 4);
    for chunk in clean.chunks(4) {
        let vals: Vec<u8> = chunk
            .iter()
            .map(|&b| if b == b'=' { 0 } else { table[b as usize] })
            .collect();
        if vals.contains(&255) {
            return Err("Invalid base64 character".into());
        }
        let n = ((vals[0] as u32) << 18)
            | ((vals[1] as u32) << 12)
            | ((vals[2] as u32) << 6)
            | (vals[3] as u32);
        out.push(((n >> 16) & 0xff) as u8);
        if chunk[2] != b'=' {
            out.push(((n >> 8) & 0xff) as u8);
        }
        if chunk[3] != b'=' {
            out.push((n & 0xff) as u8);
        }
    }
    Ok(out)
}
