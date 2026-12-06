//! Mosh PDF Tools — Tauri v2 backend.
//!
//! All PDF parsing, mutation, compression and file I/O happens here in Rust.
//! The web frontend only renders pages (PDF.js) and sends page lists back.

mod commands;
mod pdf;
mod state;

use commands::system::LaunchFiles;
use serde::Serialize;
use state::AppState;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeInfo {
    pub os: &'static str,
    pub arch: &'static str,
}

#[tauri::command]
fn app_runtime_info() -> RuntimeInfo {
    RuntimeInfo {
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_process::init());

    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());

    builder
        .manage(AppState::default())
        .manage(LaunchFiles::from_args())
        .invoke_handler(tauri::generate_handler![
            app_runtime_info,
            commands::system::take_launch_files,
            commands::system::default_pdf_status,
            commands::system::set_default_pdf_viewer,
            commands::document::open_pdf,
            commands::document::read_pdf_bytes,
            commands::document::pdf_info,
            commands::document::pdf_properties,
            commands::document::close_sources,
            commands::document::save_document,
            commands::pages::delete_pages,
            commands::pages::insert_pages,
            commands::merge::merge_pdfs,
            commands::compress::compress_document,
            commands::compress::save_compressed,
            commands::compress::discard_compressed,
            commands::signatures::list_signatures,
            commands::signatures::add_signature,
            commands::signatures::delete_signature,
            commands::stamps::list_stamps,
            commands::stamps::add_stamp,
            commands::stamps::delete_stamp,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Mosh PDF Tools");
}
