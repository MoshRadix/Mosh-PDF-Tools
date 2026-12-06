//! OS integration: launch-file handling and Default PDF Viewer registration.

use std::path::PathBuf;
use std::sync::Mutex;

use serde::Serialize;
use tauri::State;

/// Holds `.pdf` paths passed via command-line arguments at launch.
#[derive(Default)]
pub struct LaunchFiles(pub Mutex<Vec<String>>);

impl LaunchFiles {
    pub fn from_args() -> Self {
        let files = std::env::args()
            .skip(1)
            .filter(|a| a.to_lowercase().ends_with(".pdf"))
            .filter_map(|a| {
                let p = PathBuf::from(&a);
                if p.exists() {
                    Some(p.canonicalize().unwrap_or(p).to_string_lossy().into_owned())
                } else {
                    None
                }
            })
            .collect();
        Self(Mutex::new(files))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DefaultViewerStatus {
    pub is_default: bool,
    pub can_auto_set: bool,
    pub note: String,
}

/// Returns and clears any PDF files passed on the command line at startup.
#[tauri::command]
pub fn take_launch_files(launch: State<'_, LaunchFiles>) -> Vec<String> {
    launch
        .0
        .lock()
        .map(|mut g| std::mem::take(&mut *g))
        .unwrap_or_default()
}

#[tauri::command]
pub fn default_pdf_status() -> DefaultViewerStatus {
    #[cfg(target_os = "windows")]
    {
        let out = std::process::Command::new("reg")
            .args([
                "query",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.pdf\UserChoice",
                "/v",
                "ProgId",
            ])
            .output();
        let is_default = out
            .map(|o| String::from_utf8_lossy(&o.stdout).contains("MoshPdfTools.pdf"))
            .unwrap_or(false);
        return DefaultViewerStatus {
            is_default,
            can_auto_set: true,
            note: if is_default {
                "Mosh PDF Tools is your default PDF viewer.".into()
            } else {
                "Registers Mosh PDF Tools and opens Windows Default Apps to confirm.".into()
            },
        };
    }

    #[cfg(target_os = "linux")]
    {
        let out = std::process::Command::new("xdg-mime")
            .args(["query", "default", "application/pdf"])
            .output();
        let is_default = out
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().contains("mosh-pdf-tools"))
            .unwrap_or(false);
        return DefaultViewerStatus {
            is_default,
            can_auto_set: true,
            note: if is_default {
                "Mosh PDF Tools is your default PDF viewer.".into()
            } else {
                "Sets Mosh PDF Tools as the default handler for application/pdf.".into()
            },
        };
    }

    #[cfg(target_os = "macos")]
    {
        DefaultViewerStatus {
            is_default: false,
            can_auto_set: false,
            note: "On macOS, right-click any PDF in Finder → Get Info → Open with → Mosh PDF Tools → Change All.".into(),
        }
    }
}

#[tauri::command]
pub fn set_default_pdf_viewer() -> Result<DefaultViewerStatus, String> {
    #[cfg(target_os = "windows")]
    {
        let exe = std::env::current_exe().map_err(|e| format!("Cannot locate executable: {e}"))?;
        // Strip Windows verbatim prefix \\?\ if present.
        let exe_str = exe.to_string_lossy();
        let exe_clean = exe_str.strip_prefix(r"\\?\").unwrap_or(&exe_str);
        let open_cmd = format!("\"{exe_clean}\" \"%1\"");
        let icon_val = format!("\"{exe_clean}\",0");

        let reg_add = |args: &[&str]| -> Result<(), String> {
            let status = std::process::Command::new("reg")
                .arg("add")
                .args(args)
                .arg("/f")
                .status()
                .map_err(|e| format!("Failed to run reg.exe: {e}"))?;
            if !status.success() {
                return Err("Registry registration failed.".into());
            }
            Ok(())
        };

        reg_add(&[r"HKCU\Software\Classes\MoshPdfTools.pdf", "/ve", "/d", "PDF Document"])?;
        reg_add(&[r"HKCU\Software\Classes\MoshPdfTools.pdf\DefaultIcon", "/ve", "/d", &icon_val])?;
        reg_add(&[r"HKCU\Software\Classes\MoshPdfTools.pdf\shell\open\command", "/ve", "/d", &open_cmd])?;
        reg_add(&[r"HKCU\Software\Classes\.pdf\OpenWithProgids", "/v", "MoshPdfTools.pdf", "/t", "REG_NONE", "/d", ""])?;
        reg_add(&[r"HKCU\Software\MoshPdfTools\Capabilities", "/v", "ApplicationName", "/d", "Mosh PDF Tools"])?;
        reg_add(&[r"HKCU\Software\MoshPdfTools\Capabilities", "/v", "ApplicationDescription", "/d", "Preview, edit, merge, sign and compress PDFs"])?;
        reg_add(&[r"HKCU\Software\MoshPdfTools\Capabilities\FileAssociations", "/v", ".pdf", "/d", "MoshPdfTools.pdf"])?;
        reg_add(&[r"HKCU\Software\RegisteredApplications", "/v", "Mosh PDF Tools", "/d", r"Software\MoshPdfTools\Capabilities"])?;

        // Open Windows Default Apps settings so the user can confirm Mosh PDF Tools for .pdf.
        let _ = std::process::Command::new("cmd")
            .args(["/C", "start", "", "ms-settings:defaultapps"])
            .spawn();

        return Ok(DefaultViewerStatus {
            is_default: false,
            can_auto_set: true,
            note: "Registered Mosh PDF Tools. Select \"Mosh PDF Tools\" for .pdf in Windows Settings.".into(),
        });
    }

    #[cfg(target_os = "linux")]
    {
        let status = std::process::Command::new("xdg-mime")
            .args(["default", "mosh-pdf-tools.desktop", "application/pdf"])
            .status()
            .map_err(|e| format!("Failed to run xdg-mime: {e}"))?;
        if !status.success() {
            return Err("xdg-mime returned a non-zero exit code.".into());
        }
        return Ok(default_pdf_status());
    }

    #[cfg(target_os = "macos")]
    {
        Ok(default_pdf_status())
    }
}
