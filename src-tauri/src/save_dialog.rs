use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::Manager;

const MAX_SAVE_DIALOG_BYTES: usize = 512 * 1024 * 1024; // 512 MB ceiling

const KNOWN_DOC_EXTS: &[&str] = &[
    "ink", "inkproj", "sora", "psd", "psb", "clip", "csp", "lip", "png", "jpg", "jpeg", "webp", "bmp", "gif",
    "svg",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativeSaveDialogResult {
    pub saved: bool,
    pub canceled: bool,
    pub file_name: String,
    pub path: Option<String>,
    pub directory: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SaveFilterSpec {
    pub name: String,
    pub extensions: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativePickSavePathResult {
    pub canceled: bool,
    pub file_name: Option<String>,
    pub path: Option<String>,
    pub directory: Option<String>,
    pub extension: Option<String>,
    pub filter_index: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativePickOpenPathResult {
    pub canceled: bool,
    pub file_name: Option<String>,
    pub path: Option<String>,
    pub directory: Option<String>,
    pub extension: Option<String>,
}

/// Sanitizes a suggested filename (strips directory separators and filesystem-illegal chars,
/// while preserving Unicode characters, spaces, dots in version numbers, etc.).
pub fn sanitize_suggested_filename(raw: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("export");
    let cleaned: String = base
        .chars()
        .filter(|&c| {
            !matches!(
                c,
                '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' | '\0'..='\x1f'
            )
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "export".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Strips trailing chained known document/image extensions (e.g. `"art.ink.ink.png.ink"` -> `"art"`),
/// preserving version dots like `"Chapter 1.2"`.
pub fn strip_known_doc_extensions(raw: &str) -> String {
    let mut current = sanitize_suggested_filename(raw);
    loop {
        let Some(dot) = current.rfind('.') else {
            break;
        };
        if dot == 0 {
            break;
        }
        let ext = current[dot + 1..].to_ascii_lowercase();
        if KNOWN_DOC_EXTS.contains(&ext.as_str()) {
            let next = current[..dot].trim_end_matches([' ', '.']);
            if next.is_empty() {
                break;
            }
            current = next.to_string();
        } else {
            break;
        }
    }
    current
}

/// Normalizes a chosen Save As path to prevent chained/doubled extensions such as
/// `foo.ink.ink`, `foo.ink.png`, or `foo.png.ink` produced when switching filters or re-saving.
pub fn normalize_chosen_save_path(chosen: &Path, expected_extensions: &[String]) -> PathBuf {
    let Some(file_name_os) = chosen.file_name() else {
        return chosen.to_path_buf();
    };
    let file_name = file_name_os.to_string_lossy();

    let clean_expected: Vec<String> = expected_extensions
        .iter()
        .map(|e| e.trim().trim_start_matches('.').to_ascii_lowercase())
        .filter(|e| !e.is_empty())
        .collect();

    // Determine final extension: prefer the path's own trailing extension if it matches
    // the expected list or is a known document ext; otherwise append the first expected ext.
    let current_ext = chosen
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase());

    let final_ext = match current_ext.as_deref() {
        Some(ext) if clean_expected.is_empty() || clean_expected.iter().any(|e| e == ext) => {
            Some(ext.to_string())
        }
        Some(ext) if KNOWN_DOC_EXTS.contains(&ext) => {
            // If expected_extensions specifies a concrete format (e.g. user selected PNG filter),
            // prefer the expected format; otherwise keep the known extension.
            clean_expected
                .first()
                .cloned()
                .or_else(|| Some(ext.to_string()))
        }
        _ => clean_expected.first().cloned(),
    };

    let Some(target_ext) = final_ext else {
        return chosen.to_path_buf();
    };

    // Strip any chained known document extensions or duplicate expected extensions from the stem
    let mut stem = strip_known_doc_extensions(&file_name);
    loop {
        let Some(dot) = stem.rfind('.') else {
            break;
        };
        if dot == 0 {
            break;
        }
        let tail = stem[dot + 1..].to_ascii_lowercase();
        if tail == target_ext || clean_expected.iter().any(|e| e == &tail) {
            let next = stem[..dot].trim_end_matches([' ', '.']);
            if next.is_empty() {
                break;
            }
            stem = next.to_string();
        } else {
            break;
        }
    }

    let clean_stem = stem.trim().trim_end_matches('.');
    let final_name = if clean_stem.is_empty() {
        format!("Untitled.{}", target_ext)
    } else {
        format!("{}.{}", clean_stem, target_ext)
    };

    match chosen.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(final_name),
        _ => PathBuf::from(final_name),
    }
}

/// Atomically writes `data` to `target` using a sibling temporary file + flush + atomic replace,
/// ensuring an existing `.ink` or image file is never truncated or corrupted mid-save.
pub fn write_file_atomic(target: &Path, data: &[u8]) -> Result<(), String> {
    write_atomic(target, data, None)
}

/// Like [`write_file_atomic`]; on Unix the new file can be read by the same people as `like`.
pub fn write_file_atomic_as(target: &Path, data: &[u8], like: &Path) -> Result<(), String> {
    write_atomic(target, data, Some(like))
}

fn write_atomic(target: &Path, data: &[u8], like: Option<&Path>) -> Result<(), String> {
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));

    let pid = std::process::id();
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);

    let mut tmp_path = parent.join(format!(".inkstudio_tmp_{}_{}.tmp", pid, nanos));
    let mut attempt: u32 = 0;
    let mut file = loop {
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
        {
            Ok(f) => break f,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && attempt < 16 => {
                attempt += 1;
                tmp_path = parent.join(format!(".inkstudio_tmp_{}_{}_{}.tmp", pid, nanos, attempt));
            }
            Err(e) => {
                return Err(format!(
                    "Failed to create temporary save file in \"{}\": {}",
                    parent.to_string_lossy(),
                    e
                ));
            }
        }
    };

    let write_res = (|| -> Result<(), String> {
        #[cfg(unix)]
        if let Some(like) = like {
            std::fs::metadata(like)
                .and_then(|m| file.set_permissions(m.permissions()))
                .map_err(|e| format!("Failed to set the file permissions: {}", e))?;
        }
        #[cfg(not(unix))]
        let _ = like;
        file.write_all(data)
            .map_err(|e| format!("Failed to write file data: {}", e))?;
        file.sync_all()
            .map_err(|e| format!("Failed to flush file data to disk: {}", e))?;
        Ok(())
    })();

    drop(file);

    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }

    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Storage::FileSystem::{
            MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        };
        let src_wide = to_utf16_null(&tmp_path.to_string_lossy());
        let dst_wide = to_utf16_null(&target.to_string_lossy());
        let moved = unsafe {
            MoveFileExW(
                src_wide.as_ptr(),
                dst_wide.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if moved == 0 {
            let err = std::io::Error::last_os_error();
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!(
                "Failed to replace \"{}\": {}",
                target.to_string_lossy(),
                err
            ));
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        if let Err(err) = std::fs::rename(&tmp_path, target) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!(
                "Failed to replace \"{}\": {}",
                target.to_string_lossy(),
                err
            ));
        }
        // Persist the rename itself (the directory entry) for crash consistency on
        // ext4/btrfs/xfs; the file data was already synced before the rename.
        #[cfg(unix)]
        if let Some(dir) = target.parent().filter(|p| !p.as_os_str().is_empty()) {
            if let Ok(dir_handle) = std::fs::File::open(dir) {
                let _ = dir_handle.sync_all();
            }
        }
    }

    Ok(())
}

/// Parses comma-separated extensions (e.g. `".inkb, .json"`) into clean lowercase alphanumeric tokens.
pub fn parse_filter_extensions(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    for part in raw.split(',') {
        let cleaned: String = part
            .trim()
            .trim_start_matches('*')
            .trim_start_matches('.')
            .to_ascii_lowercase()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        if !cleaned.is_empty() && cleaned.len() <= 24 && !out.contains(&cleaned) {
            out.push(cleaned);
        }
    }
    out
}

/// Builds a double-null-terminated UTF-16 Win32 OPENFILENAMEW filter string for a single filter group.
#[cfg(test)]
pub fn build_win32_filter_utf16(filter_name: &str, extensions: &[String]) -> Vec<u16> {
    let specs = if extensions.is_empty() {
        Vec::new()
    } else {
        vec![SaveFilterSpec {
            name: filter_name.to_string(),
            extensions: extensions.to_vec(),
        }]
    };
    build_win32_multi_filter_utf16(&specs)
}

/// Builds a double-null-terminated UTF-16 Win32 OPENFILENAMEW filter string for multiple filter groups.
pub fn build_win32_multi_filter_utf16(filters: &[SaveFilterSpec]) -> Vec<u16> {
    let mut wide: Vec<u16> = Vec::new();
    for spec in filters {
        let clean_exts: Vec<String> = spec
            .extensions
            .iter()
            .map(|e| {
                e.trim()
                    .trim_start_matches('*')
                    .trim_start_matches('.')
                    .to_ascii_lowercase()
            })
            .filter(|e| !e.is_empty() && e.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'))
            .collect();
        if clean_exts.is_empty() {
            continue;
        }
        let pattern = clean_exts
            .iter()
            .map(|e| format!("*.{}", e))
            .collect::<Vec<_>>()
            .join(";");
        let clean_name = spec.name.trim().replace('\0', "");
        let label = if clean_name.is_empty() {
            format!("Files ({})", pattern)
        } else if clean_name.contains("*.") {
            clean_name
        } else {
            format!("{} ({})", clean_name, pattern)
        };
        wide.extend(label.encode_utf16());
        wide.push(0);
        wide.extend(pattern.encode_utf16());
        wide.push(0);
    }
    wide.extend("All Files (*.*)".encode_utf16());
    wide.push(0);
    wide.extend("*.*".encode_utf16());
    wide.push(0);
    wide.push(0); // Double-null terminator
    wide
}

fn to_utf16_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn validate_existing_dir(raw: Option<&str>) -> Option<PathBuf> {
    let candidate = raw?.trim();
    if candidate.is_empty() || candidate.contains('\0') {
        return None;
    }
    let normalized = crate::file_open::normalize_display_path(Path::new(candidate));
    let p = PathBuf::from(&normalized);
    if p.is_dir() {
        Some(p)
    } else {
        None
    }
}

#[cfg(target_os = "windows")]
mod win_save_dialog {
    use super::*;
    use std::ffi::c_void;

    const OFN_OVERWRITEPROMPT: u32 = 0x0000_0002;
    const OFN_HIDEREADONLY: u32 = 0x0000_0004;
    const OFN_NOCHANGEDIR: u32 = 0x0000_0008;
    const OFN_PATHMUSTEXIST: u32 = 0x0000_0800;
    const OFN_FILEMUSTEXIST: u32 = 0x0000_1000;
    const OFN_EXPLORER: u32 = 0x0008_0000;

    #[repr(C)]
    struct OpenFileNameW {
        l_struct_size: u32,
        hwnd_owner: *mut c_void,
        h_instance: *mut c_void,
        lpstr_filter: *const u16,
        lpstr_custom_filter: *mut u16,
        n_max_cust_filter: u32,
        n_filter_index: u32,
        lpstr_file: *mut u16,
        n_max_file: u32,
        lpstr_file_title: *mut u16,
        n_max_file_title: u32,
        lpstr_initial_dir: *const u16,
        lpstr_title: *const u16,
        flags: u32,
        n_file_offset: u16,
        n_file_extension: u16,
        lpstr_def_ext: *const u16,
        l_cust_data: isize,
        lpfn_hook: *const c_void,
        lp_template_name: *const u16,
        pv_reserved: *mut c_void,
        dw_reserved: u32,
        flags_ex: u32,
    }

    #[link(name = "comdlg32")]
    extern "system" {
        fn GetOpenFileNameW(lpofn: *mut OpenFileNameW) -> i32;
        fn GetSaveFileNameW(lpofn: *mut OpenFileNameW) -> i32;
        fn CommDlgExtendedError() -> u32;
    }

    pub fn prompt_pick_folder(hwnd_raw: isize, title: Option<&str>) -> Result<Option<PathBuf>, String> {
        use windows::core::HSTRING;
        use windows::Win32::Foundation::{ERROR_CANCELLED, HWND};
        use windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_INPROC_SERVER};
        use windows::Win32::UI::Shell::{
            FileOpenDialog, IFileOpenDialog, FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR, FOS_PATHMUSTEXIST,
            FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
        };

        let pick = || unsafe {
            let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
            dialog.SetOptions(
                dialog.GetOptions()?
                    | FOS_PICKFOLDERS
                    | FOS_FORCEFILESYSTEM
                    | FOS_PATHMUSTEXIST
                    | FOS_NOCHANGEDIR,
            )?;
            if let Some(title) = title.map(str::trim).filter(|t| !t.is_empty()) {
                dialog.SetTitle(&HSTRING::from(title))?;
            }
            dialog.Show(Some(HWND(hwnd_raw as *mut c_void)))?;
            let name = dialog.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?;
            let path = name.to_string();
            CoTaskMemFree(Some(name.0 as *const c_void));
            Ok::<_, windows::core::Error>(PathBuf::from(path?))
        };
        match pick() {
            Ok(path) => Ok(Some(path)),
            Err(e) if e.code() == ERROR_CANCELLED.to_hresult() => Ok(None),
            Err(e) => Err(format!("Native folder dialog failed: {e}")),
        }
    }

    pub fn prompt_pick_open_path(
        hwnd_raw: isize,
        filters: &[SaveFilterSpec],
        default_filter_index: usize,
        title: Option<&str>,
        initial_dir: Option<&Path>,
    ) -> Result<NativePickOpenPathResult, String> {
        let filter_wide = build_win32_multi_filter_utf16(filters);
        let title_wide = title
            .map(|t| t.trim())
            .filter(|t| !t.is_empty())
            .map(to_utf16_null);
        let initial_dir_wide = initial_dir.map(|d| to_utf16_null(&d.to_string_lossy()));

        let clamped_idx = if filters.is_empty() {
            0
        } else {
            default_filter_index.min(filters.len() - 1)
        };

        let mut file_buf: Vec<u16> = vec![0u16; 4096];

        let mut ofn = OpenFileNameW {
            l_struct_size: std::mem::size_of::<OpenFileNameW>() as u32,
            hwnd_owner: hwnd_raw as *mut c_void,
            h_instance: std::ptr::null_mut(),
            lpstr_filter: filter_wide.as_ptr(),
            lpstr_custom_filter: std::ptr::null_mut(),
            n_max_cust_filter: 0,
            n_filter_index: (clamped_idx as u32) + 1,
            lpstr_file: file_buf.as_mut_ptr(),
            n_max_file: file_buf.len() as u32,
            lpstr_file_title: std::ptr::null_mut(),
            n_max_file_title: 0,
            lpstr_initial_dir: initial_dir_wide
                .as_ref()
                .map(|v| v.as_ptr())
                .unwrap_or(std::ptr::null()),
            lpstr_title: title_wide
                .as_ref()
                .map(|v| v.as_ptr())
                .unwrap_or(std::ptr::null()),
            flags: OFN_FILEMUSTEXIST
                | OFN_PATHMUSTEXIST
                | OFN_NOCHANGEDIR
                | OFN_EXPLORER
                | OFN_HIDEREADONLY,
            n_file_offset: 0,
            n_file_extension: 0,
            lpstr_def_ext: std::ptr::null(),
            l_cust_data: 0,
            lpfn_hook: std::ptr::null(),
            lp_template_name: std::ptr::null(),
            pv_reserved: std::ptr::null_mut(),
            dw_reserved: 0,
            flags_ex: 0,
        };

        let ok = unsafe { GetOpenFileNameW(&mut ofn) };
        if ok == 0 {
            let err_code = unsafe { CommDlgExtendedError() };
            if err_code == 0 {
                return Ok(NativePickOpenPathResult {
                    canceled: true,
                    file_name: None,
                    path: None,
                    directory: None,
                    extension: None,
                });
            }
            return Err(format!("Native Open dialog failed (code 0x{:X})", err_code));
        }

        let nul_pos = file_buf
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(file_buf.len());
        let raw_chosen_str = String::from_utf16_lossy(&file_buf[..nul_pos]);
        let chosen_path = PathBuf::from(&raw_chosen_str);
        let chosen_str = crate::file_open::normalize_display_path(&chosen_path);
        let display_path = Path::new(&chosen_str);
        let file_name = display_path
            .file_name()
            .and_then(|s| s.to_str())
            .map(|s| s.to_string());
        let directory = display_path
            .parent()
            .map(|p| p.to_string_lossy().to_string());
        let extension = display_path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| format!(".{}", e.to_ascii_lowercase()));

        Ok(NativePickOpenPathResult {
            canceled: false,
            file_name,
            path: Some(chosen_str),
            directory,
            extension,
        })
    }

    pub fn prompt_pick_path(
        hwnd_raw: isize,
        suggested_name: &str,
        filters: &[SaveFilterSpec],
        default_filter_index: usize,
        title: Option<&str>,
        initial_dir: Option<&Path>,
    ) -> Result<NativePickSavePathResult, String> {
        let safe_initial = sanitize_suggested_filename(suggested_name);
        let filter_wide = build_win32_multi_filter_utf16(filters);
        let title_wide = title
            .map(|t| t.trim())
            .filter(|t| !t.is_empty())
            .map(to_utf16_null);
        let initial_dir_wide = initial_dir.map(|d| to_utf16_null(&d.to_string_lossy()));

        let clamped_idx = if filters.is_empty() {
            0
        } else {
            default_filter_index.min(filters.len() - 1)
        };
        let def_ext = filters
            .get(clamped_idx)
            .and_then(|f| f.extensions.first())
            .map(|e| e.trim().trim_start_matches('.').to_ascii_lowercase())
            .filter(|e| !e.is_empty());
        let def_ext_wide = def_ext.as_deref().map(to_utf16_null);

        // 4096 UTF-16 code units buffer for returned path
        let mut file_buf: Vec<u16> = vec![0u16; 4096];
        let name_wide: Vec<u16> = safe_initial.encode_utf16().collect();
        let copy_len = name_wide.len().min(file_buf.len().saturating_sub(1));
        file_buf[..copy_len].copy_from_slice(&name_wide[..copy_len]);

        let mut ofn = OpenFileNameW {
            l_struct_size: std::mem::size_of::<OpenFileNameW>() as u32,
            hwnd_owner: hwnd_raw as *mut c_void,
            h_instance: std::ptr::null_mut(),
            lpstr_filter: filter_wide.as_ptr(),
            lpstr_custom_filter: std::ptr::null_mut(),
            n_max_cust_filter: 0,
            n_filter_index: (clamped_idx as u32) + 1, // 1-based for Win32
            lpstr_file: file_buf.as_mut_ptr(),
            n_max_file: file_buf.len() as u32,
            lpstr_file_title: std::ptr::null_mut(),
            n_max_file_title: 0,
            lpstr_initial_dir: initial_dir_wide
                .as_ref()
                .map(|v| v.as_ptr())
                .unwrap_or(std::ptr::null()),
            lpstr_title: title_wide
                .as_ref()
                .map(|v| v.as_ptr())
                .unwrap_or(std::ptr::null()),
            flags: OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR | OFN_EXPLORER,
            n_file_offset: 0,
            n_file_extension: 0,
            lpstr_def_ext: def_ext_wide
                .as_ref()
                .map(|v| v.as_ptr())
                .unwrap_or(std::ptr::null()),
            l_cust_data: 0,
            lpfn_hook: std::ptr::null(),
            lp_template_name: std::ptr::null(),
            pv_reserved: std::ptr::null_mut(),
            dw_reserved: 0,
            flags_ex: 0,
        };

        let ok = unsafe { GetSaveFileNameW(&mut ofn) };
        if ok == 0 {
            let err_code = unsafe { CommDlgExtendedError() };
            if err_code == 0 {
                return Ok(NativePickSavePathResult {
                    canceled: true,
                    file_name: None,
                    path: None,
                    directory: None,
                    extension: None,
                    filter_index: clamped_idx,
                });
            }
            return Err(format!("Native Save dialog failed (code 0x{:X})", err_code));
        }

        let nul_pos = file_buf
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(file_buf.len());
        let raw_chosen_str = String::from_utf16_lossy(&file_buf[..nul_pos]);
        let selected_filter_idx = ofn.n_filter_index.saturating_sub(1) as usize;
        let expected_exts: Vec<String> = filters
            .get(selected_filter_idx)
            .map(|f| f.extensions.clone())
            .unwrap_or_default();

        let normalized_path = normalize_chosen_save_path(Path::new(&raw_chosen_str), &expected_exts);
        let chosen_str = normalized_path.to_string_lossy().to_string();
        let file_name = normalized_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&safe_initial)
            .to_string();
        let directory = normalized_path
            .parent()
            .map(|p| p.to_string_lossy().to_string());
        let extension = normalized_path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| format!(".{}", e.to_ascii_lowercase()));

        Ok(NativePickSavePathResult {
            canceled: false,
            file_name: Some(file_name),
            path: Some(chosen_str),
            directory,
            extension,
            filter_index: selected_filter_idx,
        })
    }

    pub fn prompt_and_write(
        hwnd_raw: isize,
        suggested_name: &str,
        filter_name: &str,
        extensions: &[String],
        title: Option<&str>,
        initial_dir: Option<&Path>,
        data: &[u8],
    ) -> Result<NativeSaveDialogResult, String> {
        let filters = if extensions.is_empty() {
            Vec::new()
        } else {
            vec![SaveFilterSpec {
                name: filter_name.to_string(),
                extensions: extensions.to_vec(),
            }]
        };
        let picked = prompt_pick_path(hwnd_raw, suggested_name, &filters, 0, title, initial_dir)?;
        if picked.canceled {
            return Ok(NativeSaveDialogResult {
                saved: false,
                canceled: true,
                file_name: sanitize_suggested_filename(suggested_name),
                path: None,
                directory: None,
            });
        }
        let chosen_str = picked
            .path
            .ok_or_else(|| "Save dialog returned no path".to_string())?;
        let chosen_path = PathBuf::from(&chosen_str);

        write_file_atomic(&chosen_path, data)?;

        Ok(NativeSaveDialogResult {
            saved: true,
            canceled: false,
            file_name: picked
                .file_name
                .unwrap_or_else(|| sanitize_suggested_filename(suggested_name)),
            path: Some(chosen_str),
            directory: picked.directory,
        })
    }
}

#[cfg(target_os = "windows")]
async fn run_on_sta_thread<F, T>(f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};

    struct ComStaGuard(bool);
    impl Drop for ComStaGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("inkstudio-file-dialog".to_string())
        .spawn(move || {
            let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
            let _com_guard = ComStaGuard(hr.is_ok());
            let res = f();
            let _ = tx.send(res);
        })
        .map_err(|e| format!("Failed to spawn file dialog STA thread: {}", e))?;

    rx.await
        .map_err(|_| "File dialog worker thread terminated unexpectedly".to_string())?
}

// ---------------------------------------------------------------------------------------------
// Linux dialogs: pure helpers (compiled for tests on every OS) + the portal / GTK backends.
// ---------------------------------------------------------------------------------------------

/// Filter extensions as bare lowercase tokens (`".PNG"`, `"*.png"` → `"png"`), empties dropped.
#[cfg(any(target_os = "linux", target_os = "macos", test))]
fn clean_filter_extensions(extensions: &[String]) -> Vec<String> {
    extensions
        .iter()
        .map(|e| {
            e.trim()
                .trim_start_matches('*')
                .trim_start_matches('.')
                .to_ascii_lowercase()
                .chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .collect::<String>()
        })
        .filter(|e| !e.is_empty())
        .collect()
}

/// Filters cleaned for the portal / GTK: NUL-free names, bare extensions, no empty filters.
/// `index` keeps the position in the caller's list so `filter_index` maps back unchanged.
#[cfg(any(target_os = "linux", target_os = "macos", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct LinuxDialogFilter {
    index: usize,
    name: String,
    extensions: Vec<String>,
}

/// The caller's filters, default one first: XDG portals and GTK preselect the first filter, and
/// neither reports which filter was active, so the default must lead.
#[cfg(any(target_os = "linux", target_os = "macos", test))]
fn linux_dialog_filters(filters: &[SaveFilterSpec], default_filter_index: usize) -> Vec<LinuxDialogFilter> {
    let mut out: Vec<LinuxDialogFilter> = filters
        .iter()
        .enumerate()
        .filter_map(|(index, f)| {
            let extensions = clean_filter_extensions(&f.extensions);
            if extensions.is_empty() {
                return None;
            }
            let name = f.name.replace('\0', "").trim().to_string();
            let name = if name.is_empty() {
                extensions.iter().map(|e| format!("*.{e}")).collect::<Vec<_>>().join(", ")
            } else {
                name
            };
            Some(LinuxDialogFilter { index, name, extensions })
        })
        .collect();
    if let Some(pos) = out.iter().position(|f| f.index == default_filter_index) {
        let default = out.remove(pos);
        out.insert(0, default);
    }
    out
}

#[cfg(any(target_os = "linux", target_os = "macos", test))]
fn clamp_filter_index(filters: &[SaveFilterSpec], default_filter_index: usize) -> usize {
    if filters.is_empty() {
        0
    } else {
        default_filter_index.min(filters.len() - 1)
    }
}

/// Which filter a chosen path belongs to: the dialog's own answer when it has one (GTK), else
/// the default filter if it lists the path's extension, else the first filter that does, else
/// the default filter (the extension is then appended by `normalize_chosen_save_path`).
#[cfg(any(target_os = "linux", target_os = "macos", test))]
fn infer_filter_index(
    chosen: &Path,
    filters: &[SaveFilterSpec],
    default_filter_index: usize,
    reported: Option<usize>,
) -> usize {
    let clamped = clamp_filter_index(filters, default_filter_index);
    if let Some(idx) = reported.filter(|&i| i < filters.len()) {
        return idx;
    }
    let Some(ext) = chosen.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase())
    else {
        return clamped;
    };
    let lists_ext = |i: &usize| clean_filter_extensions(&filters[*i].extensions).contains(&ext);
    std::iter::once(clamped)
        .chain(0..filters.len())
        .filter(|i| *i < filters.len())
        .find(lists_ext)
        .unwrap_or(clamped)
}

/// Initial file name for a Save dialog: GTK and portals do not append a default extension the
/// way Win32 `lpstrDefExt` does, so it is shown up front (`"Untitled"` → `"Untitled.ink"`).
#[cfg(any(target_os = "linux", target_os = "macos", test))]
fn linux_suggested_save_name(
    suggested_name: &str,
    filters: &[SaveFilterSpec],
    default_filter_index: usize,
) -> String {
    let safe = sanitize_suggested_filename(suggested_name);
    let expected = filters
        .get(clamp_filter_index(filters, default_filter_index))
        .map(|f| clean_filter_extensions(&f.extensions))
        .unwrap_or_default();
    if expected.is_empty() {
        return safe;
    }
    normalize_chosen_save_path(Path::new(&safe), &expected)
        .to_string_lossy()
        .to_string()
}

#[cfg(any(target_os = "linux", target_os = "macos", test))]
fn path_parts(path: &Path) -> (Option<String>, Option<String>, Option<String>) {
    let file_name = path.file_name().and_then(|s| s.to_str()).map(str::to_string);
    let directory = path.parent().map(|p| p.to_string_lossy().to_string());
    let extension = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{}", e.to_ascii_lowercase()));
    (file_name, directory, extension)
}

/// Same contract as the Win32 Save path: normalized extension, `filter_index` into `filters`.
#[cfg(any(target_os = "linux", target_os = "macos", test))]
fn build_linux_save_result(
    chosen: Option<(PathBuf, Option<usize>)>,
    filters: &[SaveFilterSpec],
    default_filter_index: usize,
) -> NativePickSavePathResult {
    let clamped = clamp_filter_index(filters, default_filter_index);
    let Some((raw_path, reported)) = chosen else {
        return NativePickSavePathResult {
            canceled: true,
            file_name: None,
            path: None,
            directory: None,
            extension: None,
            filter_index: clamped,
        };
    };
    let filter_index = infer_filter_index(&raw_path, filters, default_filter_index, reported);
    let expected = filters
        .get(filter_index)
        .map(|f| clean_filter_extensions(&f.extensions))
        .unwrap_or_default();
    let normalized = normalize_chosen_save_path(&raw_path, &expected);
    let (file_name, directory, extension) = path_parts(&normalized);
    NativePickSavePathResult {
        canceled: false,
        file_name,
        path: Some(normalized.to_string_lossy().to_string()),
        directory,
        extension,
        filter_index,
    }
}

#[cfg(any(target_os = "linux", target_os = "macos", test))]
fn build_linux_open_result(chosen: Option<PathBuf>) -> NativePickOpenPathResult {
    match chosen {
        None => NativePickOpenPathResult {
            canceled: true,
            file_name: None,
            path: None,
            directory: None,
            extension: None,
        },
        Some(path) => {
            let (file_name, directory, extension) = path_parts(&path);
            NativePickOpenPathResult {
                canceled: false,
                file_name,
                path: Some(path.to_string_lossy().to_string()),
                directory,
                extension,
            }
        }
    }
}

/// Linux file dialogs. The XDG Desktop Portal (`rfd`, D-Bus, no gtk-sys) is used when its
/// FileChooser is reachable: native KDE/GNOME dialogs, sandbox-friendly. Without a portal
/// (minimal WMs such as i3/dwm) the already-linked GTK 3 `FileChooserNative` is shown on the GTK
/// main thread, non-blocking (`show` + `response`), so no nested main loop is spun.
#[cfg(target_os = "linux")]
mod linux_dialog {
    use super::LinuxDialogFilter;
    use std::path::PathBuf;
    use tauri::Manager;

    pub struct Request {
        /// `Some(initial name)` for Save, `None` for Open.
        pub save_name: Option<String>,
        /// Open: pick a folder instead of a file.
        pub is_folder: bool,
        pub filters: Vec<LinuxDialogFilter>,
        pub title: Option<String>,
        pub initial_dir: Option<PathBuf>,
    }

    /// `Ok(None)` = canceled. The `usize` is the caller's filter index when the dialog reports it.
    pub async fn run(
        app: &tauri::AppHandle,
        req: Request,
    ) -> Result<Option<(PathBuf, Option<usize>)>, String> {
        let portal = tokio::task::spawn_blocking(portal_file_chooser_available)
            .await
            .unwrap_or(false);
        if portal {
            tokio::task::spawn_blocking(move || run_portal(req))
                .await
                .map_err(|e| format!("File dialog worker failed: {e}"))
        } else {
            run_gtk(app, req).await
        }
    }

    /// Whether `org.freedesktop.portal.Desktop` answers for the FileChooser interface. Checked
    /// once per launch; a portal service without a FileChooser backend counts as absent.
    fn portal_file_chooser_available() -> bool {
        static AVAILABLE: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        *AVAILABLE.get_or_init(|| {
            use gio::glib::variant::ToVariant;
            let Ok(conn) = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE) else {
                return false;
            };
            let args = ("org.freedesktop.portal.FileChooser", "version").to_variant();
            conn.call_sync(
                Some("org.freedesktop.portal.Desktop"),
                "/org/freedesktop/portal/desktop",
                "org.freedesktop.DBus.Properties",
                "Get",
                Some(&args),
                None,
                gio::DBusCallFlags::NONE,
                5_000,
                gio::Cancellable::NONE,
            )
            .is_ok()
        })
    }

    fn run_portal(req: Request) -> Option<(PathBuf, Option<usize>)> {
        let mut dialog = rfd::FileDialog::new();
        if let Some(title) = req.title.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
            dialog = dialog.set_title(title.replace('\0', ""));
        }
        if let Some(dir) = &req.initial_dir {
            dialog = dialog.set_directory(dir);
        }
        for f in &req.filters {
            dialog = dialog.add_filter(f.name.clone(), f.extensions.as_slice());
        }
        // Intentionally omit `dialog.set_parent(&window)` here: `run_portal` runs on a
        // blocking worker thread where calling `window.window_handle()` touches GTK/GDK off
        // the main thread, and `rfd`'s Wayland `WaylandWindowIdentifier` spawns another
        // thread that runs `wl_display` roundtrips on GDK's live foreign display concurrently
        // with GTK's event loop (causing Wayland / UI crashes on KDE Plasma).
        let chosen = match req.save_name {
            Some(name) => dialog.set_file_name(name.replace('\0', "")).save_file(),
            None if req.is_folder => dialog.pick_folder(),
            None => dialog.pick_file(),
        };
        // Portals do not report the active filter.
        chosen.map(|p| (p, None))
    }

    type Reply = Option<(PathBuf, Option<usize>)>;

    async fn run_gtk(app: &tauri::AppHandle, req: Request) -> Result<Reply, String> {
        let (tx, rx) = tokio::sync::oneshot::channel::<Reply>();
        let window = app.get_webview_window("main");
        app.run_on_main_thread(move || show_gtk_dialog(window, req, tx))
            .map_err(|e| format!("Failed to schedule the file dialog: {e}"))?;
        rx.await
            .map_err(|_| "File dialog closed unexpectedly".to_string())
    }

    /// Runs on the GTK main thread. Returns at once; the reply is sent from `response`.
    fn show_gtk_dialog(
        window: Option<tauri::WebviewWindow>,
        req: Request,
        tx: tokio::sync::oneshot::Sender<Reply>,
    ) {
        use gtk::prelude::*;
        use std::cell::RefCell;
        use std::rc::Rc;

        let parent = window.as_ref().and_then(|w| w.gtk_window().ok());
        let is_save = req.save_name.is_some();
        let action = if is_save {
            gtk::FileChooserAction::Save
        } else if req.is_folder {
            gtk::FileChooserAction::SelectFolder
        } else {
            gtk::FileChooserAction::Open
        };
        let title = req
            .title
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(|t| t.replace('\0', ""));
        let dialog = gtk::FileChooserNative::new(title.as_deref(), parent.as_ref(), action, None, None);
        dialog.set_modal(true);

        let mut gtk_filters: Vec<(gtk::FileFilter, usize)> = Vec::with_capacity(req.filters.len());
        for f in &req.filters {
            let filter = gtk::FileFilter::new();
            filter.set_name(Some(&f.name));
            for ext in &f.extensions {
                filter.add_pattern(&format!("*.{ext}"));
                filter.add_pattern(&format!("*.{}", ext.to_ascii_uppercase()));
            }
            dialog.add_filter(filter.clone());
            gtk_filters.push((filter, f.index));
        }
        if let Some((first, _)) = gtk_filters.first() {
            dialog.set_filter(first);
        }
        if let Some(dir) = &req.initial_dir {
            let _ = dialog.set_current_folder(dir);
        }
        if let Some(name) = &req.save_name {
            dialog.set_do_overwrite_confirmation(true);
            dialog.set_current_name(&name.replace('\0', ""));
        }

        // GTK does not keep a native dialog alive: hold it here and release it on `response`,
        // which also breaks the dialog → closure → dialog reference cycle.
        let keep_alive: Rc<RefCell<Option<gtk::FileChooserNative>>> =
            Rc::new(RefCell::new(Some(dialog.clone())));
        let tx = RefCell::new(Some(tx));
        dialog.connect_response(move |dlg, response| {
            let reply = if response == gtk::ResponseType::Accept {
                dlg.filename().map(|path| {
                    let reported = dlg
                        .filter()
                        .and_then(|active| gtk_filters.iter().find(|(f, _)| *f == active))
                        .map(|(_, idx)| *idx);
                    (path, reported)
                })
            } else {
                None
            };
            if let Some(tx) = tx.borrow_mut().take() {
                let _ = tx.send(reply);
            }
            keep_alive.borrow_mut().take();
        });
        dialog.show();
    }
}

/// macOS file dialogs: the native AppKit panels through `rfd`, shown as a sheet of the main
/// window. AppKit offers the union of all filter extensions, so the caller's filter index is
/// inferred from the chosen extension.
#[cfg(target_os = "macos")]
mod mac_dialog {
    use super::LinuxDialogFilter;
    use std::path::PathBuf;
    use tauri::Manager;

    pub struct Request {
        /// `Some(initial name)` for Save, `None` for Open.
        pub save_name: Option<String>,
        /// Open: pick a folder instead of a file.
        pub is_folder: bool,
        pub filters: Vec<LinuxDialogFilter>,
        pub title: Option<String>,
        pub initial_dir: Option<PathBuf>,
    }

    /// `Ok(None)` = canceled.
    pub async fn run(
        app: &tauri::AppHandle,
        req: Request,
    ) -> Result<Option<(PathBuf, Option<usize>)>, String> {
        // The builder holds a raw window handle (not `Send`): it must not live across `await`.
        let (pick, folder, save) = {
            let mut dialog = rfd::AsyncFileDialog::new();
            if let Some(title) = req.title.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
                dialog = dialog.set_title(title.replace('\0', ""));
            }
            if let Some(dir) = &req.initial_dir {
                dialog = dialog.set_directory(dir);
            }
            for f in &req.filters {
                dialog = dialog.add_filter(f.name.clone(), f.extensions.as_slice());
            }
            if let Some(window) = app.get_webview_window("main") {
                dialog = dialog.set_parent(&window);
            }
            match req.save_name {
                Some(name) => (None, None, Some(dialog.set_file_name(name.replace('\0', "")).save_file())),
                None if req.is_folder => (None, Some(dialog.pick_folder()), None),
                None => (Some(dialog.pick_file()), None, None),
            }
        };
        let chosen = match (pick, folder, save) {
            (_, _, Some(future)) => future.await,
            (_, Some(future), _) => future.await,
            (Some(future), _, _) => future.await,
            _ => None,
        };
        Ok(chosen.map(|handle| (handle.path().to_path_buf(), None)))
    }
}

#[cfg(target_os = "linux")]
use linux_dialog as unix_dialog;
#[cfg(target_os = "macos")]
use mac_dialog as unix_dialog;

pub async fn pick_open_path_with_dialog(
    app: &tauri::AppHandle,
    filters: Vec<SaveFilterSpec>,
    default_filter_index: usize,
    title: Option<String>,
    initial_dir_raw: Option<String>,
) -> Result<NativePickOpenPathResult, String> {
    #[cfg(target_os = "windows")]
    {
        let hwnd_raw = app
            .get_webview_window("main")
            .and_then(|w| w.hwnd().ok())
            .map(|h| h.0 as isize)
            .unwrap_or(0);
        let initial_dir = validate_existing_dir(initial_dir_raw.as_deref());

        run_on_sta_thread(move || {
            win_save_dialog::prompt_pick_open_path(
                hwnd_raw,
                &filters,
                default_filter_index,
                title.as_deref(),
                initial_dir.as_deref(),
            )
        })
        .await
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let request = unix_dialog::Request {
            save_name: None,
            is_folder: false,
            filters: linux_dialog_filters(&filters, default_filter_index),
            title,
            initial_dir: validate_existing_dir(initial_dir_raw.as_deref()),
        };
        let chosen = unix_dialog::run(app, request).await?;
        Ok(build_linux_open_result(chosen.map(|(path, _)| path)))
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "linux"), not(target_os = "macos")))]
    {
        let _ = (app, filters, default_filter_index, title, initial_dir_raw);
        Err("Native Open dialog is not supported on this platform".to_string())
    }
}

/// Lets the user pick a folder. `Ok(None)` = canceled.
pub async fn pick_folder_with_dialog(
    app: &tauri::AppHandle,
    title: Option<String>,
) -> Result<Option<PathBuf>, String> {
    #[cfg(target_os = "windows")]
    {
        let hwnd_raw = app
            .get_webview_window("main")
            .and_then(|w| w.hwnd().ok())
            .map(|h| h.0 as isize)
            .unwrap_or(0);
        run_on_sta_thread(move || win_save_dialog::prompt_pick_folder(hwnd_raw, title.as_deref())).await
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let request = unix_dialog::Request {
            save_name: None,
            is_folder: true,
            filters: Vec::new(),
            title,
            initial_dir: None,
        };
        Ok(unix_dialog::run(app, request).await?.map(|(path, _)| path))
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "linux"), not(target_os = "macos")))]
    {
        let _ = (app, title);
        Err("Native folder dialog is not supported on this platform".to_string())
    }
}

pub async fn pick_save_path_with_dialog(
    app: &tauri::AppHandle,
    suggested_name: String,
    filters: Vec<SaveFilterSpec>,
    default_filter_index: usize,
    title: Option<String>,
    initial_dir_raw: Option<String>,
) -> Result<NativePickSavePathResult, String> {
    #[cfg(target_os = "windows")]
    {
        let hwnd_raw = app
            .get_webview_window("main")
            .and_then(|w| w.hwnd().ok())
            .map(|h| h.0 as isize)
            .unwrap_or(0);
        let initial_dir = validate_existing_dir(initial_dir_raw.as_deref());

        run_on_sta_thread(move || {
            win_save_dialog::prompt_pick_path(
                hwnd_raw,
                &suggested_name,
                &filters,
                default_filter_index,
                title.as_deref(),
                initial_dir.as_deref(),
            )
        })
        .await
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let request = unix_dialog::Request {
            save_name: Some(linux_suggested_save_name(&suggested_name, &filters, default_filter_index)),
            is_folder: false,
            filters: linux_dialog_filters(&filters, default_filter_index),
            title,
            initial_dir: validate_existing_dir(initial_dir_raw.as_deref()),
        };
        let chosen = unix_dialog::run(app, request).await?;
        Ok(build_linux_save_result(chosen, &filters, default_filter_index))
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "linux"), not(target_os = "macos")))]
    {
        let _ = (
            app,
            suggested_name,
            filters,
            default_filter_index,
            title,
            initial_dir_raw,
        );
        Err("Native Save dialog is not supported on this platform".to_string())
    }
}

pub async fn save_file_with_dialog(
    app: &tauri::AppHandle,
    suggested_name: String,
    filter_name: String,
    extensions_raw: String,
    title: Option<String>,
    initial_dir_raw: Option<String>,
    data: Vec<u8>,
) -> Result<NativeSaveDialogResult, String> {
    if data.len() > MAX_SAVE_DIALOG_BYTES {
        return Err("File exceeds 512 MB save safety limit".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        let hwnd_raw = app
            .get_webview_window("main")
            .and_then(|w| w.hwnd().ok())
            .map(|h| h.0 as isize)
            .unwrap_or(0);
        let extensions = parse_filter_extensions(&extensions_raw);
        let initial_dir = validate_existing_dir(initial_dir_raw.as_deref());

        run_on_sta_thread(move || {
            win_save_dialog::prompt_and_write(
                hwnd_raw,
                &suggested_name,
                &filter_name,
                &extensions,
                title.as_deref(),
                initial_dir.as_deref(),
                &data,
            )
        })
        .await
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let extensions = parse_filter_extensions(&extensions_raw);
        let filters = if extensions.is_empty() {
            Vec::new()
        } else {
            vec![SaveFilterSpec {
                name: filter_name,
                extensions,
            }]
        };
        let picked = pick_save_path_with_dialog(
            app,
            suggested_name.clone(),
            filters,
            0,
            title,
            initial_dir_raw,
        )
        .await?;
        if picked.canceled {
            return Ok(NativeSaveDialogResult {
                saved: false,
                canceled: true,
                file_name: sanitize_suggested_filename(&suggested_name),
                path: None,
                directory: None,
            });
        }
        let chosen_str = picked
            .path
            .ok_or_else(|| "Save dialog returned no path".to_string())?;
        let target = PathBuf::from(&chosen_str);
        tokio::task::spawn_blocking(move || write_file_atomic(&target, &data))
            .await
            .map_err(|e| format!("File write worker failed: {e}"))??;

        Ok(NativeSaveDialogResult {
            saved: true,
            canceled: false,
            file_name: picked
                .file_name
                .unwrap_or_else(|| sanitize_suggested_filename(&suggested_name)),
            path: Some(chosen_str),
            directory: picked.directory,
        })
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "linux"), not(target_os = "macos")))]
    {
        let _ = (
            app,
            suggested_name,
            filter_name,
            extensions_raw,
            title,
            initial_dir_raw,
            data,
        );
        Err("Native Save dialog is not supported on this platform".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(name: &str, exts: &[&str]) -> SaveFilterSpec {
        SaveFilterSpec {
            name: name.to_string(),
            extensions: exts.iter().map(|e| e.to_string()).collect(),
        }
    }

    fn project_filters() -> Vec<SaveFilterSpec> {
        vec![
            spec("Ink Studio Project", &["ink"]),
            spec("Photoshop Document", &["psd"]),
            spec("PNG Image", &["png"]),
            spec("JPEG Image", &["jpg", "jpeg"]),
        ]
    }

    #[test]
    fn linux_filters_put_default_first_and_keep_caller_indices() {
        let filters = vec![
            spec("Ink\0 Project", &[".INK"]),
            spec("Empty", &["", "*."]),
            spec("", &["*.png"]),
        ];
        let out = linux_dialog_filters(&filters, 2);
        assert_eq!(
            out,
            vec![
                LinuxDialogFilter { index: 2, name: "*.png".into(), extensions: vec!["png".into()] },
                LinuxDialogFilter { index: 0, name: "Ink Project".into(), extensions: vec!["ink".into()] },
            ]
        );
        // Out-of-range default keeps the caller's order.
        assert_eq!(linux_dialog_filters(&filters, 9)[0].index, 0);
    }

    #[test]
    fn linux_filter_index_follows_dialog_then_extension_then_default() {
        let filters = project_filters();
        // GTK reported the active filter.
        assert_eq!(infer_filter_index(Path::new("/d/a.png"), &filters, 0, Some(3)), 3);
        // Portal: no report → by extension (case-insensitive, multi-extension filters too).
        assert_eq!(infer_filter_index(Path::new("/d/a.PNG"), &filters, 0, None), 2);
        assert_eq!(infer_filter_index(Path::new("/d/a.jpeg"), &filters, 0, None), 3);
        // Unknown or missing extension → default (clamped).
        assert_eq!(infer_filter_index(Path::new("/d/a.txt"), &filters, 1, None), 1);
        assert_eq!(infer_filter_index(Path::new("/d/noext"), &filters, 99, None), 3);
        // Bogus report ignored.
        assert_eq!(infer_filter_index(Path::new("/d/a.psd"), &filters, 0, Some(42)), 1);
        assert_eq!(infer_filter_index(Path::new("/d/a.png"), &[], 5, None), 0);
    }

    #[test]
    fn linux_save_result_normalizes_extension_like_win32() {
        let filters = project_filters();
        // Expected paths are built with `Path::join` so the test also holds on Windows.
        let path_of = |r: &NativePickSavePathResult| r.path.as_deref().map(PathBuf::from);
        let r = build_linux_save_result(Some((PathBuf::from("/home/u/art/Pic"), None)), &filters, 0);
        assert!(!r.canceled);
        assert_eq!(path_of(&r), Some(Path::new("/home/u/art").join("Pic.ink")));
        assert_eq!(r.file_name.as_deref(), Some("Pic.ink"));
        assert_eq!(r.directory.as_deref(), Some("/home/u/art"));
        assert_eq!(r.extension.as_deref(), Some(".ink"));
        assert_eq!(r.filter_index, 0);

        let r = build_linux_save_result(Some((PathBuf::from("/d/Pic.ink.ink"), None)), &filters, 0);
        assert_eq!(path_of(&r), Some(Path::new("/d").join("Pic.ink")));

        // User typed .png in a dialog that started on the project filter.
        let r = build_linux_save_result(Some((PathBuf::from("/d/Pic.png"), None)), &filters, 0);
        assert_eq!(path_of(&r), Some(Path::new("/d").join("Pic.png")));
        assert_eq!(r.filter_index, 2);

        let canceled = build_linux_save_result(None, &filters, 7);
        assert!(canceled.canceled && canceled.path.is_none());
        assert_eq!(canceled.filter_index, 3);
    }

    #[test]
    fn linux_suggested_name_carries_default_extension() {
        let filters = project_filters();
        assert_eq!(linux_suggested_save_name("Untitled", &filters, 0), "Untitled.ink");
        assert_eq!(linux_suggested_save_name("Sketch.ink", &filters, 2), "Sketch.png");
        assert_eq!(linux_suggested_save_name("../x/Name", &[], 0), "Name");
    }

    #[test]
    fn linux_open_result_reports_parts_or_cancel() {
        let r = build_linux_open_result(Some(PathBuf::from("/home/u/A Drawing.PSD")));
        assert!(!r.canceled);
        assert_eq!(r.file_name.as_deref(), Some("A Drawing.PSD"));
        assert_eq!(r.directory.as_deref(), Some("/home/u"));
        assert_eq!(r.extension.as_deref(), Some(".psd"));
        assert!(build_linux_open_result(None).canceled);
    }

    #[cfg(unix)]
    #[test]
    fn write_file_atomic_replaces_existing_file_on_unix() {
        let dir = std::env::temp_dir().join(format!("ink_atomic_unix_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("doc.ink");
        std::fs::write(&target, b"old contents that are longer").unwrap();
        write_file_atomic(&target, b"new").unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"new");
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with(".inkstudio_tmp_"))
            .collect();
        assert!(leftovers.is_empty(), "temporary file left behind");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_sanitize_suggested_filename() {
        assert_eq!(sanitize_suggested_filename("My Brush.inkb"), "My Brush.inkb");
        assert_eq!(sanitize_suggested_filename("../evil/brush:1?.inkb"), "brush1.inkb");
        assert_eq!(sanitize_suggested_filename("   ...  "), "export");
        assert_eq!(sanitize_suggested_filename("イラスト v1.2.ink"), "イラスト v1.2.ink");
    }

    #[test]
    fn test_strip_known_doc_extensions() {
        assert_eq!(strip_known_doc_extensions("Hero.ink.ink.ink.png.ink"), "Hero");
        assert_eq!(strip_known_doc_extensions("Chapter 1.2.ink"), "Chapter 1.2");
        assert_eq!(strip_known_doc_extensions("Cover.PNG"), "Cover");
        assert_eq!(strip_known_doc_extensions("イラスト.psd.ink"), "イラスト");
    }

    #[test]
    fn test_normalize_chosen_save_path_prevents_chained_extensions() {
        let ink = vec!["ink".to_string()];
        let png = vec!["png".to_string()];
        // A folder in the host OS's path syntax (`\` is not a path separator on Linux).
        let art = Path::new(if cfg!(windows) { "C:\\Art" } else { "/home/user/Art" });

        assert_eq!(
            normalize_chosen_save_path(&art.join("Hero.ink.ink.ink.png.ink"), &ink),
            art.join("Hero.ink")
        );
        assert_eq!(
            normalize_chosen_save_path(&art.join("Hero.ink.png"), &png),
            art.join("Hero.png")
        );
        assert_eq!(
            normalize_chosen_save_path(&art.join("Hero.png.ink"), &ink),
            art.join("Hero.ink")
        );
        assert_eq!(
            normalize_chosen_save_path(&art.join("Chapter 1.2"), &ink),
            art.join("Chapter 1.2.ink")
        );
        assert_eq!(
            normalize_chosen_save_path(&art.join("Chapter 1.2.ink"), &ink),
            art.join("Chapter 1.2.ink")
        );
        // Compound color-set JSON extension stays clean when expected is json
        let json = vec!["json".to_string()];
        assert_eq!(
            normalize_chosen_save_path(&art.join("palette.inkcolorset.json"), &json),
            art.join("palette.inkcolorset.json")
        );
    }

    #[test]
    fn test_write_file_atomic_creates_and_overwrites_cleanly() {
        let dir = std::env::temp_dir().join(format!(
            "inkstudio_atomic_write_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("artwork.ink");

        write_file_atomic(&target, b"first version").unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"first version");

        write_file_atomic(&target, b"second version overwritten").unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"second version overwritten");

        // Ensure no leftover .tmp files remain
        let entries: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(entries, vec!["artwork.ink".to_string()]);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_parse_filter_extensions() {
        assert_eq!(
            parse_filter_extensions(".inkb, *.JSON, .inktheme, .inkb"),
            vec!["inkb", "json", "inktheme"]
        );
        assert!(parse_filter_extensions(" , . , ").is_empty());
    }

    #[test]
    fn test_build_win32_filter_utf16_double_null() {
        let exts = vec!["inkworkspace".to_string(), "json".to_string()];
        let wide = build_win32_filter_utf16("Ink Studio Workspace", &exts);
        assert!(wide.len() >= 4);
        assert_eq!(&wide[wide.len() - 2..], &[0u16, 0u16]);
        let decoded = String::from_utf16_lossy(&wide);
        assert!(decoded.contains("Ink Studio Workspace (*.inkworkspace;*.json)"));
        assert!(decoded.contains("*.inkworkspace;*.json"));
        assert!(decoded.contains("All Files (*.*)"));
    }

    #[test]
    fn test_build_win32_multi_filter_utf16() {
        let specs = vec![
            SaveFilterSpec {
                name: "Ink Studio Project".to_string(),
                extensions: vec!["ink".to_string()],
            },
            SaveFilterSpec {
                name: "PNG Image".to_string(),
                extensions: vec!["png".to_string()],
            },
        ];
        let wide = build_win32_multi_filter_utf16(&specs);
        let decoded = String::from_utf16_lossy(&wide);
        assert!(decoded.contains("Ink Studio Project (*.ink)"));
        assert!(decoded.contains("PNG Image (*.png)"));
        assert!(decoded.contains("All Files (*.*)"));
    }

    #[test]
    fn test_validate_existing_dir_strips_verbatim_prefix() {
        let dir = std::env::temp_dir().join(format!(
            "inkstudio_valid_dir_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let canonical = std::fs::canonicalize(&dir).unwrap();
        let validated = validate_existing_dir(canonical.to_str()).unwrap();
        assert!(validated.is_dir());
        #[cfg(target_os = "windows")]
        assert!(!validated.to_string_lossy().starts_with(r"\\?\"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
