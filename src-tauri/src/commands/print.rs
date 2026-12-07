//! Native printing, printer enumeration, and print settings persistence.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::mpsc;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use super::document::{compose_with_progress, source_ids};
use crate::pdf::annotate::FormValue;
use crate::pdf::compose::{serialize, PageSpec};
use crate::state::{blocking, AppState};

fn default_center_mode() -> String {
    "both".into()
}

fn default_grid_mode() -> String {
    "off".into()
}

fn default_grid_count() -> u32 {
    2
}

fn default_grid_gap_mm() -> f64 {
    2.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintSettings {
    pub printer_name: Option<String>,
    /// "a4" | "a3" | "a5" | "letter" | "legal" | "auto"
    pub paper_size: String,
    /// "portrait" | "landscape" | "auto"
    pub orientation: String,
    /// "fit" | "shrink" | "actual" | "custom"
    pub fit_mode: String,
    pub custom_scale: u32,
    pub margin_mm: f64,
    /// "both" | "horizontal" | "vertical" | "none"
    #[serde(default = "default_center_mode")]
    pub center_mode: String,
    /// "off" | "auto" | "custom"
    #[serde(default = "default_grid_mode")]
    pub grid_mode: String,
    #[serde(default = "default_grid_count")]
    pub grid_cols: u32,
    #[serde(default = "default_grid_count")]
    pub grid_rows: u32,
    #[serde(default = "default_grid_gap_mm")]
    pub grid_gap_mm: f64,
    pub copies: u32,
    /// "simplex" | "long" | "short"
    pub duplex: String,
    /// "color" | "grayscale"
    pub color_mode: String,
    pub collate: bool,
}

impl Default for PrintSettings {
    fn default() -> Self {
        Self {
            printer_name: None,
            paper_size: "a4".into(),
            orientation: "portrait".into(),
            fit_mode: "fit".into(),
            custom_scale: 100,
            margin_mm: 0.0,
            center_mode: default_center_mode(),
            grid_mode: default_grid_mode(),
            grid_cols: default_grid_count(),
            grid_rows: default_grid_count(),
            grid_gap_mm: default_grid_gap_mm(),
            copies: 1,
            duplex: "simplex".into(),
            color_mode: "color".into(),
            collate: true,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrinterList {
    pub printers: Vec<String>,
    pub default_printer: Option<String>,
}

pub enum PrintMsg {
    Page {
        png_bytes: Vec<u8>,
        page_width_pt: f64,
        page_height_pt: f64,
        reply: mpsc::Sender<Result<(), String>>,
    },
    Finish {
        reply: mpsc::Sender<Result<(), String>>,
    },
    Cancel,
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Cannot resolve app data dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("Cannot create app data dir: {e}"))?;
    Ok(dir.join("print_settings.json"))
}

#[tauri::command]
pub fn get_print_settings(app: AppHandle) -> Result<PrintSettings, String> {
    let path = settings_path(&app)?;
    if !path.exists() {
        return Ok(PrintSettings::default());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("Cannot read print settings: {e}"))?;
    match serde_json::from_str(&raw) {
        Ok(s) => Ok(s),
        Err(_) => Ok(PrintSettings::default()),
    }
}

#[tauri::command]
pub fn save_print_settings(settings: PrintSettings, app: AppHandle) -> Result<(), String> {
    let path = settings_path(&app)?;
    let json =
        serde_json::to_string_pretty(&settings).map_err(|e| format!("Serialize error: {e}"))?;
    fs::write(path, json).map_err(|e| format!("Cannot save print settings: {e}"))
}

#[tauri::command]
pub async fn compose_print_pdf(
    pages: Vec<PageSpec>,
    form_values: Option<HashMap<String, FormValue>>,
    form_font_size: Option<f64>,
    form_font_sizes: Option<HashMap<String, f64>>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<tauri::ipc::Response, String> {
    let sources = state.sources_for(source_ids(&pages).iter())?;
    let form_values = form_values.unwrap_or_default();
    let form_font_size = form_font_size.unwrap_or(12.0);
    let form_font_sizes = form_font_sizes.unwrap_or_default();
    let bytes = blocking(move || {
        let mut doc = compose_with_progress(
            &app,
            "print",
            &sources,
            &pages,
            &form_values,
            form_font_size,
            &form_font_sizes,
        )?;
        serialize(&mut doc)
    })
    .await?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn list_printers() -> Result<PrinterList, String> {
    blocking(enumerate_printers).await
}

#[tauri::command]
pub async fn begin_print_job(
    job_title: String,
    settings: PrintSettings,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let job_id = state.next_id("print");
    let sender = spawn_print_worker(job_title, settings)?;
    let mut jobs = state.print_jobs.lock().map_err(|_| "State lock poisoned")?;
    jobs.insert(job_id.clone(), sender);
    Ok(job_id)
}

#[tauri::command]
pub async fn print_job_page(
    request: tauri::ipc::Request<'_>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let png_bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        _ => return Err("Expected raw binary page image payload".into()),
    };
    let header_str = |name: &str| -> Result<String, String> {
        request
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string())
            .ok_or_else(|| format!("Missing header '{name}'"))
    };
    let job_id = header_str("x-job-id")?;
    let page_width_pt: f64 = header_str("x-page-width")?
        .parse()
        .map_err(|_| "Invalid x-page-width header")?;
    let page_height_pt: f64 = header_str("x-page-height")?
        .parse()
        .map_err(|_| "Invalid x-page-height header")?;

    let sender = {
        let jobs = state.print_jobs.lock().map_err(|_| "State lock poisoned")?;
        jobs.get(&job_id)
            .cloned()
            .ok_or_else(|| format!("Print job '{job_id}' not found"))?
    };
    blocking(move || {
        let (tx, rx) = mpsc::channel();
        sender
            .send(PrintMsg::Page {
                png_bytes,
                page_width_pt,
                page_height_pt,
                reply: tx,
            })
            .map_err(|_| "Print worker terminated unexpectedly".to_string())?;
        rx.recv()
            .map_err(|_| "Print worker closed before replying".to_string())?
    })
    .await
}

#[tauri::command]
pub async fn end_print_job(job_id: String, state: State<'_, AppState>) -> Result<(), String> {
    let sender = {
        let mut jobs = state.print_jobs.lock().map_err(|_| "State lock poisoned")?;
        jobs.remove(&job_id)
            .ok_or_else(|| format!("Print job '{job_id}' not found"))?
    };
    blocking(move || {
        let (tx, rx) = mpsc::channel();
        sender
            .send(PrintMsg::Finish { reply: tx })
            .map_err(|_| "Print worker terminated unexpectedly".to_string())?;
        rx.recv()
            .map_err(|_| "Print worker closed before finishing".to_string())?
    })
    .await
}

#[tauri::command]
pub fn cancel_print_job(job_id: String, state: State<'_, AppState>) -> Result<(), String> {
    let sender = {
        let mut jobs = state.print_jobs.lock().map_err(|_| "State lock poisoned")?;
        jobs.remove(&job_id)
    };
    if let Some(s) = sender {
        let _ = s.send(PrintMsg::Cancel);
    }
    Ok(())
}

// ============================================================================
// Windows GDI / Winspool Native Printing
// ============================================================================

#[cfg(windows)]
mod win_print {
    use std::ffi::c_void;
    use std::ptr;

    use super::{PrintMsg, PrintSettings, PrinterList};

    const PRINTER_ENUM_LOCAL: u32 = 0x0000_0002;
    const PRINTER_ENUM_CONNECTIONS: u32 = 0x0000_0004;

    const DM_OUT_BUFFER: u32 = 2;
    const DM_IN_BUFFER: u32 = 8;

    const DM_ORIENTATION: u32 = 0x0000_0001;
    const DM_PAPERSIZE: u32 = 0x0000_0002;
    const DM_COPIES: u32 = 0x0000_0100;
    const DM_COLOR: u32 = 0x0000_0800;
    const DM_DUPLEX: u32 = 0x0000_1000;
    const DM_COLLATE: u32 = 0x0000_8000;

    const DMORIENT_PORTRAIT: i16 = 1;
    const DMORIENT_LANDSCAPE: i16 = 2;

    const DMPAPER_LETTER: i16 = 1;
    const DMPAPER_LEGAL: i16 = 5;
    const DMPAPER_A3: i16 = 8;
    const DMPAPER_A4: i16 = 9;
    const DMPAPER_A5: i16 = 11;

    const DMCOLOR_MONOCHROME: i16 = 1;
    const DMCOLOR_COLOR: i16 = 2;

    const DMDUP_SIMPLEX: i16 = 1;
    const DMDUP_VERTICAL: i16 = 2;
    const DMDUP_HORIZONTAL: i16 = 3;

    const DMCOLLATE_FALSE: i16 = 0;
    const DMCOLLATE_TRUE: i16 = 1;

    const HORZRES: i32 = 8;
    const VERTRES: i32 = 10;
    const LOGPIXELSX: i32 = 88;
    const LOGPIXELSY: i32 = 90;
    const PHYSICALWIDTH: i32 = 110;
    const PHYSICALHEIGHT: i32 = 111;
    const PHYSICALOFFSETX: i32 = 112;
    const PHYSICALOFFSETY: i32 = 113;

    const HALFTONE: i32 = 4;
    const DIB_RGB_COLORS: u32 = 0;
    const SRCCOPY: u32 = 0x00CC_0020;

    #[repr(C)]
    struct PRINTER_INFO_4W {
        p_printer_name: *mut u16,
        p_server_name: *mut u16,
        attributes: u32,
    }

    #[repr(C)]
    struct DEVMODEW {
        dm_device_name: [u16; 32],
        dm_spec_version: u16,
        dm_driver_version: u16,
        dm_size: u16,
        dm_driver_extra: u16,
        dm_fields: u32,
        dm_orientation: i16,
        dm_paper_size: i16,
        dm_paper_length: i16,
        dm_paper_width: i16,
        dm_scale: i16,
        dm_copies: i16,
        dm_default_source: i16,
        dm_print_quality: i16,
        dm_color: i16,
        dm_duplex: i16,
        dm_y_resolution: i16,
        dm_tt_option: i16,
        dm_collate: i16,
        dm_form_name: [u16; 32],
        dm_log_pixels: u16,
        dm_bits_per_pel: u32,
        dm_pels_width: u32,
        dm_pels_height: u32,
        dm_display_flags: u32,
        dm_display_frequency: u32,
        dm_icm_method: u32,
        dm_icm_intent: u32,
        dm_media_type: u32,
        dm_dither_type: u32,
        dm_reserved1: u32,
        dm_reserved2: u32,
        dm_panning_width: u32,
        dm_panning_height: u32,
    }

    #[repr(C)]
    struct DOCINFOW {
        cb_size: i32,
        lpsz_doc_name: *const u16,
        lpsz_output: *const u16,
        lpsz_datatype: *const u16,
        fw_type: u32,
    }

    #[repr(C)]
    struct BITMAPINFOHEADER {
        bi_size: u32,
        bi_width: i32,
        bi_height: i32,
        bi_planes: u16,
        bi_bit_count: u16,
        bi_compression: u32,
        bi_size_image: u32,
        bi_x_pels_per_meter: i32,
        bi_y_pels_per_meter: i32,
        bi_clr_used: u32,
        bi_clr_important: u32,
    }

    #[repr(C)]
    struct BITMAPINFO {
        bmi_header: BITMAPINFOHEADER,
        bmi_colors: [u32; 1],
    }

    #[link(name = "winspool")]
    extern "system" {
        fn EnumPrintersW(
            flags: u32,
            name: *const u16,
            level: u32,
            p_printer_enum: *mut u8,
            cb_buf: u32,
            pcb_needed: *mut u32,
            pc_returned: *mut u32,
        ) -> i32;
        fn GetDefaultPrinterW(psz_buffer: *mut u16, pcch_buffer: *mut u32) -> i32;
        fn OpenPrinterW(
            p_printer_name: *const u16,
            ph_printer: *mut isize,
            p_default: *const c_void,
        ) -> i32;
        fn ClosePrinter(h_printer: isize) -> i32;
        fn DocumentPropertiesW(
            h_wnd: isize,
            h_printer: isize,
            p_device_name: *const u16,
            p_dev_mode_output: *mut u8,
            p_dev_mode_input: *const u8,
            f_mode: u32,
        ) -> i32;
    }

    #[link(name = "gdi32")]
    extern "system" {
        fn CreateDCW(
            pwsz_driver: *const u16,
            pwsz_device: *const u16,
            psz_port: *const u16,
            pdm: *const u8,
        ) -> isize;
        fn ResetDCW(hdc: isize, lpdm: *const u8) -> isize;
        fn DeleteDC(hdc: isize) -> i32;
        fn StartDocW(hdc: isize, lpdi: *const DOCINFOW) -> i32;
        fn EndDoc(hdc: isize) -> i32;
        fn AbortDoc(hdc: isize) -> i32;
        fn StartPage(hdc: isize) -> i32;
        fn EndPage(hdc: isize) -> i32;
        fn GetDeviceCaps(hdc: isize, index: i32) -> i32;
        fn SetStretchBltMode(hdc: isize, mode: i32) -> i32;
        fn SetBrushOrgEx(hdc: isize, x: i32, y: i32, lppt: *mut c_void) -> i32;
        fn StretchDIBits(
            hdc: isize,
            x_dest: i32,
            y_dest: i32,
            dest_width: i32,
            dest_height: i32,
            x_src: i32,
            y_src: i32,
            src_width: i32,
            src_height: i32,
            lp_bits: *const c_void,
            lpbmi: *const BITMAPINFO,
            i_usage: u32,
            rop: u32,
        ) -> i32;
    }

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe fn from_wide_ptr(p: *const u16) -> String {
        if p.is_null() {
            return String::new();
        }
        let mut len = 0usize;
        while *p.add(len) != 0 {
            len += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(p, len))
    }

    fn default_printer_name() -> Option<String> {
        unsafe {
            let mut len: u32 = 0;
            GetDefaultPrinterW(ptr::null_mut(), &mut len);
            if len == 0 {
                return None;
            }
            let mut buf = vec![0u16; len as usize];
            if GetDefaultPrinterW(buf.as_mut_ptr(), &mut len) != 0 {
                let s = String::from_utf16_lossy(&buf[..buf.len().saturating_sub(1)]);
                if !s.is_empty() {
                    return Some(s);
                }
            }
            None
        }
    }

    pub fn enumerate_printers() -> Result<PrinterList, String> {
        let default_printer = default_printer_name();
        let mut printers = Vec::new();
        unsafe {
            let flags = PRINTER_ENUM_LOCAL | PRINTER_ENUM_CONNECTIONS;
            let mut needed: u32 = 0;
            let mut returned: u32 = 0;
            EnumPrintersW(flags, ptr::null(), 4, ptr::null_mut(), 0, &mut needed, &mut returned);
            if needed > 0 {
                let mut buf = vec![0u8; needed as usize];
                if EnumPrintersW(
                    flags,
                    ptr::null(),
                    4,
                    buf.as_mut_ptr(),
                    needed,
                    &mut needed,
                    &mut returned,
                ) != 0
                {
                    let infos = buf.as_ptr() as *const PRINTER_INFO_4W;
                    for i in 0..returned as usize {
                        let name = from_wide_ptr((*infos.add(i)).p_printer_name);
                        if !name.is_empty() {
                            printers.push(name);
                        }
                    }
                }
            }
        }
        Ok(PrinterList {
            printers,
            default_printer,
        })
    }

    fn paper_size_code(paper: &str, page_w_pt: f64, page_h_pt: f64) -> i16 {
        match paper {
            "a3" => DMPAPER_A3,
            "a4" => DMPAPER_A4,
            "a5" => DMPAPER_A5,
            "letter" => DMPAPER_LETTER,
            "legal" => DMPAPER_LEGAL,
            "auto" => {
                // Match closest standard size based on short/long edge in points.
                let short_pt = page_w_pt.min(page_h_pt);
                let long_pt = page_w_pt.max(page_h_pt);
                let candidates: [(i16, f64, f64); 5] = [
                    (DMPAPER_A5, 419.53, 595.28),
                    (DMPAPER_A4, 595.28, 841.89),
                    (DMPAPER_A3, 841.89, 1190.55),
                    (DMPAPER_LETTER, 612.0, 792.0),
                    (DMPAPER_LEGAL, 612.0, 1008.0),
                ];
                let mut best = DMPAPER_A4;
                let mut best_diff = f64::MAX;
                for (code, cw, ch) in candidates {
                    let diff = (short_pt - cw).abs() + (long_pt - ch).abs();
                    if diff < best_diff {
                        best_diff = diff;
                        best = code;
                    }
                }
                best
            }
            _ => DMPAPER_A4,
        }
    }

    fn apply_devmode_settings(
        dm: &mut DEVMODEW,
        settings: &PrintSettings,
        page_w_pt: f64,
        page_h_pt: f64,
    ) {
        let paper = paper_size_code(&settings.paper_size, page_w_pt, page_h_pt);
        dm.dm_paper_size = paper;
        dm.dm_fields |= DM_PAPERSIZE;

        let orient = match settings.orientation.as_str() {
            "landscape" => DMORIENT_LANDSCAPE,
            "auto" => {
                if page_w_pt > page_h_pt {
                    DMORIENT_LANDSCAPE
                } else {
                    DMORIENT_PORTRAIT
                }
            }
            _ => DMORIENT_PORTRAIT,
        };
        dm.dm_orientation = orient;
        dm.dm_fields |= DM_ORIENTATION;

        let copies = settings.copies.clamp(1, 999) as i16;
        dm.dm_copies = copies;
        dm.dm_fields |= DM_COPIES;

        dm.dm_collate = if settings.collate {
            DMCOLLATE_TRUE
        } else {
            DMCOLLATE_FALSE
        };
        dm.dm_fields |= DM_COLLATE;

        dm.dm_color = if settings.color_mode == "grayscale" {
            DMCOLOR_MONOCHROME
        } else {
            DMCOLOR_COLOR
        };
        dm.dm_fields |= DM_COLOR;

        dm.dm_duplex = match settings.duplex.as_str() {
            "long" => DMDUP_VERTICAL,
            "short" => DMDUP_HORIZONTAL,
            _ => DMDUP_SIMPLEX,
        };
        dm.dm_fields |= DM_DUPLEX;
    }

    pub fn spawn_print_worker(
        job_title: String,
        settings: PrintSettings,
    ) -> Result<std::sync::mpsc::SyncSender<PrintMsg>, String> {
        let (tx, rx) = std::sync::mpsc::sync_channel::<PrintMsg>(1);
        let (init_tx, init_rx) = std::sync::mpsc::channel::<Result<(), String>>();

        std::thread::spawn(move || {
            let printer_name = settings
                .printer_name
                .clone()
                .filter(|s| !s.trim().is_empty())
                .or_else(default_printer_name);
            let Some(printer_name) = printer_name else {
                let _ = init_tx.send(Err("No printer selected and no default printer found.".into()));
                return;
            };

            let printer_wide = to_wide(&printer_name);
            let mut h_printer: isize = 0;
            let opened = unsafe { OpenPrinterW(printer_wide.as_ptr(), &mut h_printer, ptr::null()) };
            if opened == 0 || h_printer == 0 {
                let _ = init_tx.send(Err(format!("Could not open printer '{printer_name}'.")));
                return;
            }

            let dm_size = unsafe {
                DocumentPropertiesW(0, h_printer, printer_wide.as_ptr(), ptr::null_mut(), ptr::null(), 0)
            };
            if dm_size <= 0 {
                unsafe { ClosePrinter(h_printer) };
                let _ = init_tx.send(Err("Could not query printer capabilities.".into()));
                return;
            }

            let mut dm_buf = vec![0u8; dm_size as usize];
            let got = unsafe {
                DocumentPropertiesW(
                    0,
                    h_printer,
                    printer_wide.as_ptr(),
                    dm_buf.as_mut_ptr(),
                    ptr::null(),
                    DM_OUT_BUFFER,
                )
            };
            if got < 0 {
                unsafe { ClosePrinter(h_printer) };
                let _ = init_tx.send(Err("Could not read printer DEVMODE.".into()));
                return;
            }

            {
                let dm = unsafe { &mut *(dm_buf.as_mut_ptr() as *mut DEVMODEW) };
                apply_devmode_settings(dm, &settings, 595.28, 841.89);
            }
            unsafe {
                DocumentPropertiesW(
                    0,
                    h_printer,
                    printer_wide.as_ptr(),
                    dm_buf.as_mut_ptr(),
                    dm_buf.as_ptr(),
                    DM_IN_BUFFER | DM_OUT_BUFFER,
                );
            }

            let hdc = unsafe { CreateDCW(ptr::null(), printer_wide.as_ptr(), ptr::null(), dm_buf.as_ptr()) };
            if hdc == 0 {
                unsafe { ClosePrinter(h_printer) };
                let _ = init_tx.send(Err(format!("Could not create print DC for '{printer_name}'.")));
                return;
            }

            let doc_title_wide = to_wide(&job_title);
            let doc_info = DOCINFOW {
                cb_size: std::mem::size_of::<DOCINFOW>() as i32,
                lpsz_doc_name: doc_title_wide.as_ptr(),
                lpsz_output: ptr::null(),
                lpsz_datatype: ptr::null(),
                fw_type: 0,
            };
            let doc_id = unsafe { StartDocW(hdc, &doc_info) };
            if doc_id <= 0 {
                unsafe {
                    DeleteDC(hdc);
                    ClosePrinter(h_printer);
                }
                let _ = init_tx.send(Err("StartDoc failed on printer.".into()));
                return;
            }

            let _ = init_tx.send(Ok(()));

            let dynamic_page_layout =
                settings.orientation == "auto" || settings.paper_size == "auto";

            while let Ok(msg) = rx.recv() {
                match msg {
                    PrintMsg::Page {
                        png_bytes,
                        page_width_pt,
                        page_height_pt,
                        reply,
                    } => {
                        let res = (|| -> Result<(), String> {
                            let img = image::load_from_memory(&png_bytes)
                                .map_err(|e| format!("Failed to decode page image: {e}"))?
                                .to_rgba8();
                            let img_w = img.width() as i32;
                            let img_h = img.height() as i32;
                            if img_w <= 0 || img_h <= 0 {
                                return Err("Empty rendered page".into());
                            }

                            if dynamic_page_layout {
                                let dm = unsafe { &mut *(dm_buf.as_mut_ptr() as *mut DEVMODEW) };
                                apply_devmode_settings(dm, &settings, page_width_pt, page_height_pt);
                                unsafe {
                                    DocumentPropertiesW(
                                        0,
                                        h_printer,
                                        printer_wide.as_ptr(),
                                        dm_buf.as_mut_ptr(),
                                        dm_buf.as_ptr(),
                                        DM_IN_BUFFER | DM_OUT_BUFFER,
                                    );
                                    ResetDCW(hdc, dm_buf.as_ptr());
                                }
                            }

                            if unsafe { StartPage(hdc) } <= 0 {
                                return Err("StartPage failed on printer.".into());
                            }

                            let dpi_x = unsafe { GetDeviceCaps(hdc, LOGPIXELSX) }.max(72) as f64;
                            let dpi_y = unsafe { GetDeviceCaps(hdc, LOGPIXELSY) }.max(72) as f64;
                            let horz_res = unsafe { GetDeviceCaps(hdc, HORZRES) }.max(1) as f64;
                            let vert_res = unsafe { GetDeviceCaps(hdc, VERTRES) }.max(1) as f64;
                            let phys_w = unsafe { GetDeviceCaps(hdc, PHYSICALWIDTH) }.max(1) as f64;
                            let phys_h = unsafe { GetDeviceCaps(hdc, PHYSICALHEIGHT) }.max(1) as f64;
                            let off_x = unsafe { GetDeviceCaps(hdc, PHYSICALOFFSETX) }.max(0) as f64;
                            let off_y = unsafe { GetDeviceCaps(hdc, PHYSICALOFFSETY) }.max(0) as f64;

                            let margin_x = (settings.margin_mm.max(0.0) / 25.4) * dpi_x;
                            let margin_y = (settings.margin_mm.max(0.0) / 25.4) * dpi_y;

                            let left = (margin_x - off_x).max(0.0);
                            let top = (margin_y - off_y).max(0.0);
                            let right = (phys_w - margin_x - off_x).min(horz_res);
                            let bottom = (phys_h - margin_y - off_y).min(vert_res);
                            let avail_w = (right - left).max(1.0);
                            let avail_h = (bottom - top).max(1.0);

                            let actual_w = (page_width_pt / 72.0) * dpi_x;
                            let actual_h = (page_height_pt / 72.0) * dpi_y;

                            let gap_x = (settings.grid_gap_mm.max(0.0) / 25.4) * dpi_x;
                            let gap_y = (settings.grid_gap_mm.max(0.0) / 25.4) * dpi_y;

                            let (cols, rows) = match settings.grid_mode.as_str() {
                                "auto" => {
                                    let ref_scale = if settings.fit_mode == "custom" {
                                        (settings.custom_scale.clamp(10, 400) as f64) / 100.0
                                    } else {
                                        1.0
                                    };
                                    let item_w = (actual_w * ref_scale).max(1.0);
                                    let item_h = (actual_h * ref_scale).max(1.0);
                                    let c = ((avail_w + gap_x) / (item_w + gap_x)).floor().max(1.0) as u32;
                                    let r = ((avail_h + gap_y) / (item_h + gap_y)).floor().max(1.0) as u32;
                                    (c.min(20), r.min(20))
                                }
                                "custom" => (
                                    settings.grid_cols.clamp(1, 20),
                                    settings.grid_rows.clamp(1, 20),
                                ),
                                _ => (1, 1),
                            };

                            let total_gap_x = gap_x * (cols.saturating_sub(1) as f64);
                            let total_gap_y = gap_y * (rows.saturating_sub(1) as f64);
                            let cell_w = ((avail_w - total_gap_x) / (cols as f64)).max(1.0);
                            let cell_h = ((avail_h - total_gap_y) / (rows as f64)).max(1.0);

                            let scale = match settings.fit_mode.as_str() {
                                "shrink" => (cell_w / actual_w).min(cell_h / actual_h).min(1.0),
                                "actual" => 1.0,
                                "custom" => (settings.custom_scale.clamp(10, 400) as f64) / 100.0,
                                _ => (cell_w / actual_w).min(cell_h / actual_h), // "fit"
                            };

                            let dest_w = (actual_w * scale).round() as i32;
                            let dest_h = (actual_h * scale).round() as i32;
                            let center_h = matches!(
                                settings.center_mode.as_str(),
                                "both" | "horizontal"
                            );
                            let center_v = matches!(
                                settings.center_mode.as_str(),
                                "both" | "vertical"
                            );

                            // Convert RGBA -> BGRA (and grayscale if requested) for Win32 DIB.
                            let grayscale = settings.color_mode == "grayscale";
                            let mut bgra = img.into_raw();
                            for px in bgra.chunks_exact_mut(4) {
                                let (r, g, b) = (px[0], px[1], px[2]);
                                if grayscale {
                                    let lum = (0.299 * r as f32 + 0.587 * g as f32 + 0.114 * b as f32)
                                        .round()
                                        .clamp(0.0, 255.0) as u8;
                                    px[0] = lum;
                                    px[1] = lum;
                                    px[2] = lum;
                                } else {
                                    px[0] = b;
                                    px[1] = g;
                                    px[2] = r;
                                }
                            }

                            let bmi = BITMAPINFO {
                                bmi_header: BITMAPINFOHEADER {
                                    bi_size: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                                    bi_width: img_w,
                                    bi_height: -img_h, // top-down DIB
                                    bi_planes: 1,
                                    bi_bit_count: 32,
                                    bi_compression: 0, // BI_RGB
                                    bi_size_image: 0,
                                    bi_x_pels_per_meter: 0,
                                    bi_y_pels_per_meter: 0,
                                    bi_clr_used: 0,
                                    bi_clr_important: 0,
                                },
                                bmi_colors: [0],
                            };

                            unsafe {
                                SetStretchBltMode(hdc, HALFTONE);
                                SetBrushOrgEx(hdc, 0, 0, ptr::null_mut());
                                for r in 0..rows {
                                    for c in 0..cols {
                                        let cell_left = left + (c as f64) * (cell_w + gap_x);
                                        let cell_top = top + (r as f64) * (cell_h + gap_y);
                                        let dest_x = if center_h {
                                            (cell_left + (cell_w - dest_w as f64) / 2.0).round() as i32
                                        } else {
                                            cell_left.round() as i32
                                        };
                                        let dest_y = if center_v {
                                            (cell_top + (cell_h - dest_h as f64) / 2.0).round() as i32
                                        } else {
                                            cell_top.round() as i32
                                        };
                                        StretchDIBits(
                                            hdc,
                                            dest_x,
                                            dest_y,
                                            dest_w,
                                            dest_h,
                                            0,
                                            0,
                                            img_w,
                                            img_h,
                                            bgra.as_ptr() as *const c_void,
                                            &bmi,
                                            DIB_RGB_COLORS,
                                            SRCCOPY,
                                        );
                                    }
                                }
                                EndPage(hdc);
                            }
                            Ok(())
                        })();
                        let _ = reply.send(res);
                    }
                    PrintMsg::Finish { reply } => {
                        unsafe {
                            EndDoc(hdc);
                            DeleteDC(hdc);
                            ClosePrinter(h_printer);
                        }
                        let _ = reply.send(Ok(()));
                        break;
                    }
                    PrintMsg::Cancel => {
                        unsafe {
                            AbortDoc(hdc);
                            DeleteDC(hdc);
                            ClosePrinter(h_printer);
                        }
                        break;
                    }
                }
            }
        });

        init_rx
            .recv()
            .map_err(|_| "Print worker failed to start.".to_string())??;
        Ok(tx)
    }
}

#[cfg(not(windows))]
mod unix_print {
    use super::{PrintMsg, PrintSettings, PrinterList};

    pub fn enumerate_printers() -> Result<PrinterList, String> {
        let mut printers = Vec::new();
        if let Ok(out) = std::process::Command::new("lpstat").arg("-p").output() {
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines() {
                if let Some(rest) = line.strip_prefix("printer ") {
                    if let Some(name) = rest.split_whitespace().next() {
                        printers.push(name.to_string());
                    }
                }
            }
        }
        let mut default_printer = None;
        if let Ok(out) = std::process::Command::new("lpstat").arg("-d").output() {
            let text = String::from_utf8_lossy(&out.stdout);
            if let Some((_, name)) = text.split_once(':') {
                let n = name.trim();
                if !n.is_empty() {
                    default_printer = Some(n.to_string());
                }
            }
        }
        Ok(PrinterList {
            printers,
            default_printer,
        })
    }

    pub fn spawn_print_worker(
        _job_title: String,
        _settings: PrintSettings,
    ) -> Result<std::sync::mpsc::SyncSender<PrintMsg>, String> {
        Err("Direct printing is currently supported on Windows.".into())
    }
}

#[cfg(windows)]
use win_print::{enumerate_printers, spawn_print_worker};

#[cfg(not(windows))]
use unix_print::{enumerate_printers, spawn_print_worker};
