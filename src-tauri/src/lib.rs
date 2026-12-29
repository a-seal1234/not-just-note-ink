mod clip_writer;
pub mod clip_parser;
mod csp_fonts;
mod csp_import;
mod dcomp_host;
mod deep_link;
mod doc_wire;
mod file_open;
mod gpu_guard;
#[cfg(target_os = "linux")]
mod linux_input;
/// The Linux input mapping rules are pure: macOS input uses them too, and their unit tests also
/// run on the other OSes.
#[cfg(any(target_os = "macos", all(test, not(target_os = "linux"))))]
#[path = "linux_input/mapping.rs"]
#[allow(dead_code)]
mod linux_input_mapping;
mod macos_menu;
mod native_docs;
mod native_engine;
mod native_tools;
mod os_hotkeys;
mod page_canvas;
mod private_fonts;
mod project;
mod project_clip_import;
mod project_export;
mod prores;
mod psd_parser;
mod raster_journal;
mod raster_ops;
mod recovery;
mod save_dialog;
mod scratch_disk;
mod server;
mod system_fonts;
mod system_perf;
mod tablet_input;
mod timelapse;
mod wic_codec;
#[cfg(any(target_os = "linux", test))]
mod xdg_dirs;

use server::{
    download_cloudflared as server_download_cloudflared, get_local_ip, get_server_status,
    is_cloudflared_installed as server_is_cloudflared_installed, start_embedded_server,
    stop_embedded_server, ServerInfo,
};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, RwLock};
use tauri::{Emitter, Manager};

const MAX_PERSISTED_ALLOWED_PATHS: usize = 512;

#[derive(Default)]
struct AllowedPathsState {
    set: HashSet<PathBuf>,
    order: Vec<PathBuf>,
}

impl AllowedPathsState {
    fn contains(&self, path: &Path) -> bool {
        self.set.contains(path)
    }

    fn insert(&mut self, canonical: PathBuf) -> bool {
        if self.set.contains(&canonical) {
            if self.order.last().map(|p| p == &canonical).unwrap_or(false) {
                return false;
            }
            self.order.retain(|p| p != &canonical);
            self.order.push(canonical);
            return true;
        }
        self.set.insert(canonical.clone());
        self.order.push(canonical);
        while self.order.len() > MAX_PERSISTED_ALLOWED_PATHS {
            let evicted = self.order.remove(0);
            self.set.remove(&evicted);
        }
        true
    }

    fn remove(&mut self, canonical: &Path) -> bool {
        if self.set.remove(canonical) {
            self.order.retain(|p| p != canonical);
            true
        } else {
            false
        }
    }

    fn snapshot_paths(&self) -> Vec<PathBuf> {
        self.order.clone()
    }
}

static ALLOWED_PATHS: LazyLock<RwLock<AllowedPathsState>> =
    LazyLock::new(|| RwLock::new(AllowedPathsState::default()));

/// Optional on-disk backing file (`<app_local_data_dir>/authorized_paths.json`) so files
/// explicitly saved or opened by the user remain reopenable from Recent Projects across restarts.
static AUTHORIZED_PATHS_STORE: LazyLock<RwLock<Option<PathBuf>>> =
    LazyLock::new(|| RwLock::new(None));
static AUTHORIZED_PATHS_PERSIST_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

/// Paths explicitly selected by the user in a native OS Save dialog (may not exist on disk yet).
/// Stored as `canonical_parent.join(file_name)` so path traversal is impossible.
static AUTHORIZED_WRITE_PATHS: LazyLock<RwLock<HashSet<PathBuf>>> =
    LazyLock::new(|| RwLock::new(HashSet::new()));

#[tauri::command]
async fn start_collab_server(
    app: tauri::AppHandle,
    port: Option<u16>,
    room_name: Option<String>,
    enable_tunnel: Option<bool>,
) -> Result<ServerInfo, String> {
    let p = port.unwrap_or(30303);
    let name = room_name.unwrap_or_else(|| "Ink Studio Session".to_string());
    let tunnel = enable_tunnel.unwrap_or(true);
    start_embedded_server(Some(app), p, name, tunnel).await
}

#[tauri::command]
async fn stop_collab_server() -> Result<(), String> {
    stop_embedded_server().await
}

#[tauri::command]
async fn get_collab_server_status() -> ServerInfo {
    get_server_status().await
}

#[tauri::command]
async fn download_cloudflared() -> Result<String, String> {
    server_download_cloudflared().await
}

#[tauri::command]
async fn is_cloudflared_installed() -> bool {
    server_is_cloudflared_installed().await
}

#[tauri::command]
fn get_os_username() -> String {
    let raw = std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .or_else(|_| std::env::var("LOGNAME"))
        .unwrap_or_default();
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(40)
        .collect();
    if cleaned.is_empty() {
        "Artist".to_string()
    } else {
        cleaned
    }
}

#[tauri::command]
fn get_local_lan_ip() -> String {
    get_local_ip()
}

/// Pre-FNV legacy directory name (kept only so purging never deletes a directory an older
/// build created for a still-active session).
fn legacy_sanitize_id(raw: &str) -> String {
    let s: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if s.is_empty() {
        "default".to_string()
    } else {
        s
    }
}

const ALLOWED_DOCUMENT_EXTS: &[&str] = &[
    "ink", "inkb", "psd", "psb", "clip", "csp", "lip", "sut", "sutg", "png", "jpg", "jpeg", "webp",
    "bmp", "gif", "svg", "avif", "ico", "tif", "tiff", "glb", "gltf", "obj", "cls", "json", "inkproj",
    "cmc", "sora", // .sora: read-only legacy migrator
];

const DIRECT_SAVE_ALLOWED_EXTS: &[&str] =
    &["ink", "inkproj", "psd", "psb", "png", "jpg", "jpeg", "webp", "cbz", "pdf"];

const DELETE_ALLOWED_EXTS: &[&str] = &[
    "ink", "psd", "psb", "clip", "csp", "png", "jpg", "jpeg", "webp", "bmp", "gif", "svg",
];

const MAX_READ_FILE_BYTES: u64 = 512 * 1024 * 1024; // 512 MB ceiling

fn percent_decode(input: &str) -> Result<String, String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err("Malformed percent-encoded header".to_string());
            }
            let hi = (bytes[i + 1] as char)
                .to_digit(16)
                .ok_or_else(|| "Invalid hex in header".to_string())?;
            let lo = (bytes[i + 2] as char)
                .to_digit(16)
                .ok_or_else(|| "Invalid hex in header".to_string())?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "Header is not valid UTF-8".to_string())
}

/// Decode standard base64 (padding and newlines tolerated) into bytes.
fn b64_decode(input: &str) -> Result<Vec<u8>, String> {
    let mut table = [0xFFu8; 256];
    for (i, ch) in b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
        .iter()
        .enumerate()
    {
        table[*ch as usize] = i as u8;
    }
    let mut acc: u32 = 0;
    let mut bits: u32 = 0;
    let mut out: Vec<u8> = Vec::with_capacity(input.len() / 4 * 3 + 3);
    for (i, ch) in input.bytes().enumerate() {
        if ch == b'=' || ch == b'\n' || ch == b'\r' {
            continue;
        }
        let v = table[ch as usize];
        if v == 0xFF {
            return Err(format!("Invalid base64 character at byte {i}"));
        }
        acc = (acc << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((acc >> bits) & 0xFF) as u8);
        }
    }
    Ok(out)
}

/// The Android IPC bridge delivers invoke payloads as JSON — the raw binary
/// body + custom-header channel only exists on desktop Tauri. Raw-body commands
/// therefore accept a JSON envelope `{ "__rawBodyB64": <base64>, "__headers": {
/// <name>: <percent-encoded value> } }` produced by the frontend on Android
/// hosts. Header values use the same percent-encoding as real IPC headers.
fn ipc_envelope(request: &tauri::ipc::Request<'_>) -> Option<(Vec<u8>, Vec<(String, String)>)> {
    match request.body() {
        tauri::ipc::InvokeBody::Json(value) => {
            let obj = value.as_object()?;
            let bytes = b64_decode(obj.get("__rawBodyB64")?.as_str()?).ok()?;
            let mut headers: Vec<(String, String)> = Vec::new();
            if let Some(map) = obj.get("__headers").and_then(|h| h.as_object()) {
                for (name, val) in map {
                    if let Some(s) = val.as_str() {
                        headers.push((name.clone(), s.to_string()));
                    }
                }
            }
            Some((bytes, headers))
        }
        tauri::ipc::InvokeBody::Raw(_) => None,
    }
}

/// Raw (still percent-encoded) value of an IPC header, from the real header map
/// on desktop or from the JSON envelope on Android.
fn header_value(request: &tauri::ipc::Request<'_>, name: &str) -> Option<String> {
    if let Some((_, headers)) = ipc_envelope(request) {
        return headers.into_iter().find(|(k, _)| k == name).map(|(_, v)| v);
    }
    request
        .headers()
        .get(name)
        .and_then(|h| h.to_str().ok())
        .map(|s| s.to_string())
}

fn header_str(request: &tauri::ipc::Request<'_>, name: &str) -> Result<String, String> {
    let raw =
        header_value(request, name).ok_or_else(|| format!("Missing required IPC header: {}", name))?;
    let decoded = percent_decode(&raw)?;
    if decoded.is_empty() || decoded.contains('\0') {
        return Err(format!("Invalid IPC header value: {}", name));
    }
    Ok(decoded)
}

fn header_parse<T: std::str::FromStr>(
    request: &tauri::ipc::Request<'_>,
    name: &str,
) -> Result<T, String> {
    let raw =
        header_value(request, name).ok_or_else(|| format!("Missing required IPC header: {}", name))?;
    raw.parse::<T>()
        .map_err(|_| format!("Failed to parse IPC header: {}", name))
}

fn header_opt_str(request: &tauri::ipc::Request<'_>, name: &str) -> Option<String> {
    let raw = header_value(request, name)?;
    let decoded = percent_decode(&raw).ok()?;
    if decoded.is_empty() || decoded.contains('\0') {
        return None;
    }
    Some(decoded)
}

fn header_opt_parse<T: std::str::FromStr>(
    request: &tauri::ipc::Request<'_>,
    name: &str,
) -> Option<T> {
    header_value(request, name)?.parse::<T>().ok()
}

fn raw_body<'a>(
    request: &'a tauri::ipc::Request<'_>,
) -> Result<std::borrow::Cow<'a, [u8]>, String> {
    match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => Ok(std::borrow::Cow::Borrowed(bytes.as_slice())),
        tauri::ipc::InvokeBody::Json(_) => {
            if let Some((bytes, _)) = ipc_envelope(request) {
                Ok(std::borrow::Cow::Owned(bytes))
            } else {
                Err("Expected raw binary IPC request body".to_string())
            }
        }
    }
}

#[cfg(test)]
mod raw_body_envelope_tests {
    use super::{b64_decode, percent_decode};

    #[test]
    fn b64_decode_matches_known_vectors() {
        assert_eq!(b64_decode("AQID").unwrap(), vec![1, 2, 3]);
        assert_eq!(b64_decode("///=").unwrap(), vec![255, 255]);
        assert!(b64_decode("!!!").is_err());
        assert_eq!(b64_decode("").unwrap(), Vec::<u8>::new());
    }

    #[test]
    fn percent_decode_unchanged() {
        assert_eq!(percent_decode("a%2Fb").unwrap(), "a/b");
        assert!(percent_decode("%zz").is_err());
    }
}

fn has_allowed_extension(p: &Path, allowed: &[&str]) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .map(|ext| allowed.contains(&ext.as_str()))
        .unwrap_or(false)
}

fn validate_canonical_allowed_file(path: &Path) -> Option<PathBuf> {
    if !has_allowed_extension(path, ALLOWED_DOCUMENT_EXTS) {
        return None;
    }
    let meta = std::fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let canonical = std::fs::canonicalize(path).ok()?;
    if !has_allowed_extension(&canonical, ALLOWED_DOCUMENT_EXTS) {
        return None;
    }
    Some(canonical)
}

#[derive(serde::Serialize, serde::Deserialize)]
struct PersistedAllowedPathsFile {
    version: u32,
    paths: Vec<String>,
}

fn save_persisted_allowed_paths_to(store_path: &Path, paths: &[PathBuf]) -> Result<(), String> {
    if let Some(parent) = store_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create authorized paths dir: {}", e))?;
        }
    }
    let payload = PersistedAllowedPathsFile {
        version: 1,
        paths: paths
            .iter()
            .map(|p| file_open::normalize_display_path(p))
            .collect(),
    };
    let json = serde_json::to_vec(&payload)
        .map_err(|e| format!("Failed to serialize authorized paths: {}", e))?;
    save_dialog::write_file_atomic(store_path, &json)
}

fn load_persisted_allowed_paths_from(store_path: &Path) -> Vec<PathBuf> {
    let Ok(raw) = std::fs::read(store_path) else {
        return Vec::new();
    };
    let parsed_strings: Vec<String> =
        if let Ok(file) = serde_json::from_slice::<PersistedAllowedPathsFile>(&raw) {
            file.paths
        } else if let Ok(list) = serde_json::from_slice::<Vec<String>>(&raw) {
            list
        } else {
            return Vec::new();
        };

    // Process local drive paths first and UNC (`\\server\...`) paths last so an offline network
    // share cannot delay authorization of local projects.
    let (unc_paths, local_paths): (Vec<String>, Vec<String>) = parsed_strings
        .into_iter()
        .partition(|s| s.trim().starts_with("\\\\"));

    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for raw_path in local_paths.into_iter().chain(unc_paths.into_iter()) {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() || trimmed.contains('\0') {
            continue;
        }
        if let Some(canonical) = validate_canonical_allowed_file(Path::new(trimmed)) {
            if seen.insert(canonical.clone()) {
                out.push(canonical);
            }
        }
    }
    if out.len() > MAX_PERSISTED_ALLOWED_PATHS {
        let excess = out.len() - MAX_PERSISTED_ALLOWED_PATHS;
        out.drain(0..excess);
    }
    out
}

static PERSIST_AUTH_PATHS_PENDING: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
static PERSIST_AUTH_PATHS_RUNNING: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
static DROPPED_PATHS_IN_FLIGHT: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);
static DROPPED_PATHS_NOTIFY: LazyLock<tokio::sync::Notify> =
    LazyLock::new(tokio::sync::Notify::new);

fn persist_allowed_paths_latest() {
    let Ok(_persist_guard) = AUTHORIZED_PATHS_PERSIST_LOCK.lock() else {
        return;
    };
    let store_path = AUTHORIZED_PATHS_STORE
        .read()
        .ok()
        .and_then(|g| g.clone());
    let snapshot = ALLOWED_PATHS.read().ok().map(|g| g.snapshot_paths());
    if let (Some(path), Some(paths)) = (store_path, snapshot) {
        if let Err(err) = save_persisted_allowed_paths_to(&path, &paths) {
            eprintln!("[security] Failed to persist authorized paths: {}", err);
        }
    }
}

/// Coalesces and persists the allowlist asynchronously off the UI thread so slow/offline
/// drives or disk I/O never stall Win32 events (such as `WindowEvent::DragDrop`).
fn persist_allowed_paths_async() {
    PERSIST_AUTH_PATHS_PENDING.store(true, std::sync::atomic::Ordering::Release);
    if PERSIST_AUTH_PATHS_RUNNING
        .compare_exchange(
            false,
            true,
            std::sync::atomic::Ordering::AcqRel,
            std::sync::atomic::Ordering::Acquire,
        )
        .is_err()
    {
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("inkstudio-auth-persist".to_string())
        .spawn(|| {
            loop {
                PERSIST_AUTH_PATHS_PENDING.store(false, std::sync::atomic::Ordering::Release);
                persist_allowed_paths_latest();
                if !PERSIST_AUTH_PATHS_PENDING.load(std::sync::atomic::Ordering::Acquire) {
                    PERSIST_AUTH_PATHS_RUNNING.store(false, std::sync::atomic::Ordering::Release);
                    // Re-check after clearing RUNNING to close the lost-wakeup race.
                    if !PERSIST_AUTH_PATHS_PENDING.load(std::sync::atomic::Ordering::Acquire)
                        || PERSIST_AUTH_PATHS_RUNNING
                            .compare_exchange(
                                false,
                                true,
                                std::sync::atomic::Ordering::AcqRel,
                                std::sync::atomic::Ordering::Acquire,
                            )
                            .is_err()
                    {
                        break;
                    }
                }
            }
        });
    if spawned.is_err() {
        PERSIST_AUTH_PATHS_RUNNING.store(false, std::sync::atomic::Ordering::Release);
        persist_allowed_paths_latest();
    }
}

fn init_persisted_allowed_paths(app: &tauri::AppHandle) {
    let Some(base_dir) = app
        .path()
        .app_local_data_dir()
        .ok()
        .or_else(|| app.path().app_data_dir().ok())
    else {
        return;
    };
    let store_path = base_dir.join("authorized_paths.json");
    if let Ok(mut guard) = AUTHORIZED_PATHS_STORE.write() {
        *guard = Some(store_path.clone());
    }
    // Hydrate off the main UI thread WITHOUT holding `AUTHORIZED_PATHS_PERSIST_LOCK` across
    // `std::fs::canonicalize` so offline UNC shares / disconnected mapped drives NEVER block
    // subsequent allowlist persistence or UI drag-drop events!
    let _ = std::thread::Builder::new()
        .name("inkstudio-auth-paths".to_string())
        .spawn(move || {
            let loaded = load_persisted_allowed_paths_from(&store_path);
            if !loaded.is_empty() {
                if let Ok(mut guard) = ALLOWED_PATHS.write() {
                    // Insert persisted entries while keeping any freshly registered paths at the tail.
                    let existing = guard.snapshot_paths();
                    for canonical in loaded {
                        guard.insert(canonical);
                    }
                    for recent in existing {
                        guard.insert(recent);
                    }
                }
            }
        });
}

/// Register a trusted OS-provided file path (e.g. from native open/save dialog, drag-drop, or CLI launch)
/// into the thread-safe allowlist (and persist it asynchronously) after symlink and extension checks.
fn register_allowed_path(path: &Path) {
    let Some(canonical) = validate_canonical_allowed_file(path) else {
        return;
    };
    let changed = if let Ok(mut guard) = ALLOWED_PATHS.write() {
        guard.insert(canonical)
    } else {
        false
    };
    if changed {
        persist_allowed_paths_async();
    }
}

fn unregister_allowed_path(canonical: &Path) {
    let changed = if let Ok(mut guard) = ALLOWED_PATHS.write() {
        guard.remove(canonical)
    } else {
        false
    };
    if let Ok(mut guard) = AUTHORIZED_WRITE_PATHS.write() {
        guard.remove(canonical);
    }
    if changed {
        persist_allowed_paths_async();
    }
}

/// Resolves a target save path (which may not exist yet) to `canonical_parent.join(file_name)`
/// after checking extension, rejecting symlinks/directories, and verifying parent exists.
fn resolve_canonical_target_path(path: &Path, allowed_exts: &[&str]) -> Result<PathBuf, String> {
    if !has_allowed_extension(path, allowed_exts) {
        return Err("Refusing to write file with unsupported save extension".to_string());
    }
    let file_name = path
        .file_name()
        .filter(|n| !n.is_empty())
        .ok_or_else(|| "Invalid target filename".to_string())?;
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "Target file must include a parent directory".to_string())?;
    let canonical_parent = std::fs::canonicalize(parent)
        .map_err(|_| "Target parent directory does not exist".to_string())?;
    let target = canonical_parent.join(file_name);
    if !has_allowed_extension(&target, allowed_exts) {
        return Err("Refusing to write file with unsupported save extension".to_string());
    }
    if let Ok(meta) = std::fs::symlink_metadata(&target) {
        if meta.file_type().is_symlink() {
            return Err("Refusing to overwrite symbolic link".to_string());
        }
        if !meta.is_file() {
            return Err("Target path is not a regular file".to_string());
        }
    }
    Ok(target)
}

fn register_allowed_write_path(path: &Path) {
    if let Ok(resolved) = resolve_canonical_target_path(path, DIRECT_SAVE_ALLOWED_EXTS) {
        if let Ok(mut guard) = AUTHORIZED_WRITE_PATHS.write() {
            guard.insert(resolved);
        }
    }
}

async fn validate_write_path(
    raw_path: &str,
    allowed_dirs: &[PathBuf],
) -> Result<PathBuf, String> {
    validate_write_path_with(raw_path, allowed_dirs, DIRECT_SAVE_ALLOWED_EXTS)
}

fn validate_write_path_with(
    raw_path: &str,
    allowed_dirs: &[PathBuf],
    extensions: &[&str],
) -> Result<PathBuf, String> {
    if raw_path.is_empty() || raw_path.contains('\0') {
        return Err("Invalid file path".to_string());
    }
    let p = Path::new(raw_path);
    let resolved = resolve_canonical_target_path(p, extensions)?;

    let in_write_allowlist = AUTHORIZED_WRITE_PATHS
        .read()
        .map(|g| g.contains(&resolved))
        .unwrap_or(false);
    let in_read_allowlist = if resolved.exists() {
        std::fs::canonicalize(&resolved)
            .map(|canon| is_path_authorized(&canon, allowed_dirs))
            .unwrap_or(false)
    } else {
        resolved
            .parent()
            .map(|parent| allowed_dirs.iter().any(|dir| parent.starts_with(dir)))
            .unwrap_or(false)
    };

    if !in_write_allowlist && !in_read_allowlist {
        return Err("Access denied: file is outside authorized InkStudio save paths".to_string());
    }

    Ok(resolved)
}

fn get_allowed_base_dirs(app: &tauri::AppHandle) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let candidates = [
        app.path().document_dir().ok().map(|d| d.join("InkStudio")),
        app.path().app_local_data_dir().ok(),
        app.path().app_data_dir().ok(),
    ];
    for candidate in candidates.into_iter().flatten() {
        if let Ok(canonical) = std::fs::canonicalize(&candidate) {
            dirs.push(canonical);
        }
    }
    if let Ok(guard) = PROJECT_PAGE_DIRS.read() {
        dirs.extend(guard.iter().cloned());
    }
    dirs
}

/// `pages/` folders of the comic projects opened in this session. The project file itself has to
/// be authorized first, so this only widens access to the pages that belong to it.
static PROJECT_PAGE_DIRS: LazyLock<RwLock<HashSet<PathBuf>>> =
    LazyLock::new(|| RwLock::new(HashSet::new()));

fn register_project_pages(project_path: &Path) -> Result<(), String> {
    let dir = std::fs::canonicalize(project::pages_dir(project_path)?)
        .map_err(|e| format!("Cannot access the project pages: {e}"))?;
    if let Ok(mut guard) = PROJECT_PAGE_DIRS.write() {
        guard.insert(dir);
    }
    Ok(())
}

fn is_path_authorized(canonical: &Path, allowed_dirs: &[PathBuf]) -> bool {
    if let Ok(guard) = ALLOWED_PATHS.read() {
        if guard.contains(canonical) {
            return true;
        }
    }
    allowed_dirs.iter().any(|dir| canonical.starts_with(dir))
}

async fn validate_read_path(
    raw_path: &str,
    allowed_dirs: &[PathBuf],
) -> Result<(PathBuf, u64), String> {
    if raw_path.is_empty() || raw_path.contains('\0') {
        return Err("Invalid file path".to_string());
    }
    let p = Path::new(raw_path);
    if !has_allowed_extension(p, ALLOWED_DOCUMENT_EXTS) {
        return Err("Refusing to read file with unsupported extension".to_string());
    }
    let meta = tokio::fs::symlink_metadata(p)
        .await
        .map_err(|_| "File does not exist or is inaccessible".to_string())?;
    if meta.file_type().is_symlink() {
        return Err("Refusing to read symbolic link".to_string());
    }
    if !meta.is_file() {
        return Err("Path is not a regular file".to_string());
    }
    let canonical = tokio::fs::canonicalize(p)
        .await
        .map_err(|_| "Failed to resolve canonical file path".to_string())?;
    if !has_allowed_extension(&canonical, ALLOWED_DOCUMENT_EXTS) {
        return Err("Refusing to read file with unsupported extension".to_string());
    }
    if !is_path_authorized(&canonical, allowed_dirs) {
        // If an async `WindowEvent::DragDrop` path-registration worker is in flight, wait briefly
        // for it to finish (up to 5 s) before rejecting, so UI drag-drop never blocks the Win32
        // thread while still preventing a race with immediate `native_engine_open_file`.
        if DROPPED_PATHS_IN_FLIGHT.load(std::sync::atomic::Ordering::Acquire) > 0 {
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
            loop {
                // Register as a waiter BEFORE re-checking state: `notify_waiters()` only wakes
                // futures that are already enabled, so checking first would lose a wakeup that
                // lands between the check and the first poll (-> a spurious 5 s stall).
                let notified = DROPPED_PATHS_NOTIFY.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if is_path_authorized(&canonical, allowed_dirs)
                    || DROPPED_PATHS_IN_FLIGHT.load(std::sync::atomic::Ordering::Acquire) == 0
                {
                    break;
                }
                if tokio::time::timeout_at(deadline, notified).await.is_err() {
                    break;
                }
            }
        }
        if !is_path_authorized(&canonical, allowed_dirs) {
            return Err("Access denied: file is outside allowed InkStudio paths".to_string());
        }
    }
    if meta.len() > MAX_READ_FILE_BYTES {
        return Err("File exceeds 512 MB safety limit".to_string());
    }
    Ok((canonical, meta.len()))
}

async fn validate_delete_path(
    raw_path: &str,
    allowed_dirs: &[PathBuf],
) -> Result<Option<PathBuf>, String> {
    if raw_path.is_empty() || raw_path.contains('\0') {
        return Err("Invalid file path".to_string());
    }
    let p = Path::new(raw_path);
    if !has_allowed_extension(p, DELETE_ALLOWED_EXTS) {
        return Err("Refusing to delete file with unsupported extension".to_string());
    }
    let meta = match tokio::fs::symlink_metadata(p).await {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            // Verify parent directory is authorized before reporting NotFound
            // so arbitrary disk paths cannot be probed for existence.
            let parent_authorized = if let Some(parent) = p.parent() {
                tokio::fs::canonicalize(parent)
                    .await
                    .map(|canon_parent| {
                        allowed_dirs.iter().any(|dir| canon_parent.starts_with(dir))
                    })
                    .unwrap_or(false)
            } else {
                false
            };
            if !parent_authorized {
                return Err("Access denied: file is outside allowed InkStudio paths".to_string());
            }
            return Ok(None);
        }
        Err(_) => return Err("File is inaccessible".to_string()),
    };
    if meta.file_type().is_symlink() {
        return Err("Refusing to delete symbolic link".to_string());
    }
    if !meta.is_file() {
        return Err("Path is not a regular file".to_string());
    }
    let canonical = tokio::fs::canonicalize(p)
        .await
        .map_err(|_| "Failed to resolve canonical file path".to_string())?;
    if !has_allowed_extension(&canonical, DELETE_ALLOWED_EXTS) {
        return Err("Refusing to delete file with unsupported extension".to_string());
    }
    if !is_path_authorized(&canonical, allowed_dirs) {
        // If an async `WindowEvent::DragDrop` path-registration worker is in flight, wait briefly
        // for it to finish (up to 5 s) before rejecting, so UI drag-drop never blocks the Win32
        // thread while still preventing a race with immediate `native_engine_open_file`.
        if DROPPED_PATHS_IN_FLIGHT.load(std::sync::atomic::Ordering::Acquire) > 0 {
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
            loop {
                // Register as a waiter BEFORE re-checking state: `notify_waiters()` only wakes
                // futures that are already enabled, so checking first would lose a wakeup that
                // lands between the check and the first poll (-> a spurious 5 s stall).
                let notified = DROPPED_PATHS_NOTIFY.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if is_path_authorized(&canonical, allowed_dirs)
                    || DROPPED_PATHS_IN_FLIGHT.load(std::sync::atomic::Ordering::Acquire) == 0
                {
                    break;
                }
                if tokio::time::timeout_at(deadline, notified).await.is_err() {
                    break;
                }
            }
        }
        if !is_path_authorized(&canonical, allowed_dirs) {
            return Err("Access denied: file is outside allowed InkStudio paths".to_string());
        }
    }
    Ok(Some(canonical))
}

#[tauri::command]
async fn delete_file_from_disk(app: tauri::AppHandle, path: String) -> Result<bool, String> {
    let allowed_dirs = get_allowed_base_dirs(&app);
    let Some(canonical) = validate_delete_path(&path, &allowed_dirs).await? else {
        return Ok(false);
    };
    tokio::fs::remove_file(&canonical)
        .await
        .map_err(|e| e.to_string())?;
    unregister_allowed_path(&canonical);
    Ok(true)
}

#[tauri::command]
async fn read_file_from_disk(app: tauri::AppHandle, path: String) -> Result<Vec<u8>, String> {
    let allowed_dirs = get_allowed_base_dirs(&app);
    let (canonical, _) = validate_read_path(&path, &allowed_dirs).await?;
    tokio::fs::read(&canonical).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn read_file_binary(
    app: tauri::AppHandle,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    let allowed_dirs = get_allowed_base_dirs(&app);
    let (canonical, _) = validate_read_path(&path, &allowed_dirs).await?;
    let bytes = tokio::fs::read(&canonical)
        .await
        .map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Authorizes a `.inkproj` path, then runs a project operation on it off the async runtime.
async fn run_project_op<T: Send + 'static>(
    app: &tauri::AppHandle,
    path: &str,
    op: impl FnOnce(&Path) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    if !has_allowed_extension(Path::new(path), &[project::PROJECT_EXT]) {
        return Err("Not a comic project file".to_string());
    }
    let (canonical, _) = validate_read_path(path, &get_allowed_base_dirs(app)).await?;
    tokio::task::spawn_blocking(move || op(&canonical))
        .await
        .map_err(|e| format!("Project worker failed: {e}"))?
}

#[tauri::command]
async fn project_create(
    app: tauri::AppHandle,
    path: String,
    layout: project::PageLayout,
    page: project::PageSpec,
    page_count: usize,
) -> Result<project::ProjectSnapshot, String> {
    if !has_allowed_extension(Path::new(&path), &[project::PROJECT_EXT]) {
        return Err("Not a comic project file".to_string());
    }
    let target = validate_write_path(&path, &get_allowed_base_dirs(&app)).await?;
    tokio::task::spawn_blocking(move || {
        let (project_path, snapshot) = project::create(&target, layout, page, page_count)?;
        register_allowed_path(&project_path);
        register_project_pages(&project_path)?;
        Ok(snapshot)
    })
    .await
    .map_err(|e| format!("Project worker failed: {e}"))?
}

#[tauri::command]
async fn project_open(
    app: tauri::AppHandle,
    path: String,
) -> Result<project::ProjectSnapshot, String> {
    run_project_op(&app, &path, |p| {
        let snapshot = project::open(p)?;
        register_project_pages(p)?;
        Ok(snapshot)
    })
    .await
}

#[tauri::command]
async fn project_set_layout(
    app: tauri::AppHandle,
    path: String,
    layout: project::PageLayout,
) -> Result<project::ProjectSnapshot, String> {
    run_project_op(&app, &path, move |p| project::set_layout(p, layout)).await
}

#[tauri::command]
async fn project_set_page_numbers(
    app: tauri::AppHandle,
    path: String,
    numbers: project::PageNumbers,
) -> Result<project::ProjectSnapshot, String> {
    run_project_op(&app, &path, move |p| project::set_page_numbers(p, numbers)).await
}

#[tauri::command]
async fn project_set_settings(
    app: tauri::AppHandle,
    path: String,
    layout: project::PageLayout,
    page: project::PageSpec,
) -> Result<project::ProjectSnapshot, String> {
    run_project_op(&app, &path, move |p| project::set_settings(p, layout, page)).await
}

#[tauri::command]
async fn project_combine_pages(
    app: tauri::AppHandle,
    path: String,
    first_id: String,
) -> Result<project::ProjectSnapshot, String> {
    run_project_op(&app, &path, move |p| project::combine_pages(p, &first_id)).await
}

#[tauri::command]
async fn project_split_spread(
    app: tauri::AppHandle,
    path: String,
    id: String,
) -> Result<project::ProjectSnapshot, String> {
    run_project_op(&app, &path, move |p| project::split_spread(p, &id)).await
}

#[tauri::command]
async fn project_add_pages(
    app: tauri::AppHandle,
    path: String,
    index: usize,
    count: usize,
) -> Result<project::ProjectSnapshot, String> {
    run_project_op(&app, &path, move |p| project::add_pages(p, index, count)).await
}

#[tauri::command]
async fn project_duplicate_pages(
    app: tauri::AppHandle,
    path: String,
    ids: Vec<String>,
) -> Result<project::ProjectSnapshot, String> {
    run_project_op(&app, &path, move |p| project::duplicate_pages(p, &ids)).await
}

#[tauri::command]
async fn project_remove_pages(
    app: tauri::AppHandle,
    path: String,
    ids: Vec<String>,
) -> Result<project::ProjectSnapshot, String> {
    run_project_op(&app, &path, move |p| project::remove_pages(p, &ids)).await
}

#[tauri::command]
async fn project_reorder_pages(
    app: tauri::AppHandle,
    path: String,
    ids: Vec<String>,
) -> Result<project::ProjectSnapshot, String> {
    run_project_op(&app, &path, move |p| project::reorder_pages(p, &ids)).await
}

/// Converts a Clip Studio Paint multi-page work (`.cmc`) into a new comic project at `path`.
#[tauri::command]
async fn project_import_clip(
    app: tauri::AppHandle,
    source: String,
    path: String,
) -> Result<Option<project_clip_import::ImportedProject>, String> {
    if !has_allowed_extension(Path::new(&source), &[project_clip_import::CLIP_WORK_EXT])
        || !has_allowed_extension(Path::new(&path), &[project::PROJECT_EXT])
    {
        return Err("Not a Clip Studio Paint multi-page file".to_string());
    }
    let allowed_dirs = get_allowed_base_dirs(&app);
    let (source, _) = validate_read_path(&source, &allowed_dirs).await?;
    let target = validate_write_path(&path, &allowed_dirs).await?;
    tokio::task::spawn_blocking(move || {
        let Some((project_path, imported)) =
            project_clip_import::run(&source, &target, |done, total| {
                let _ = app.emit(
                    project_clip_import::PROGRESS_EVENT,
                    project_export::ExportProgress { done, total },
                );
            })?
        else {
            return Ok(None);
        };
        register_allowed_path(&project_path);
        register_project_pages(&project_path)?;
        Ok(Some(imported))
    })
    .await
    .map_err(|e| format!("Project worker failed: {e}"))?
}

/// Exports pages of a comic project. Returns the path written, or nothing when canceled.
#[tauri::command]
async fn project_export(
    app: tauri::AppHandle,
    path: String,
    ids: Vec<String>,
    target: String,
    options: project_export::ExportOptions,
    stamps: Vec<project_export::NumberStamp>,
) -> Result<Option<String>, String> {
    if !has_allowed_extension(Path::new(&target), &[options.extension()]) {
        return Err("The file name does not match the export format".to_string());
    }
    let target = validate_write_path(&target, &get_allowed_base_dirs(&app)).await?;
    native_engine::wait_for_init().await;
    let events = app.clone();
    run_project_op(&app, &path, move |p| {
        project_export::run(p, &ids, &target, &options, &stamps, |done, total| {
            let _ = events.emit(
                project_export::PROGRESS_EVENT,
                project_export::ExportProgress { done, total },
            );
        })
    })
    .await
}

#[tauri::command]
fn project_import_cancel() {
    project_clip_import::cancel();
}

#[tauri::command]
fn project_export_cancel() {
    project_export::cancel();
}

#[tauri::command]
async fn project_page_previews(
    app: tauri::AppHandle,
    path: String,
    ids: Vec<String>,
) -> Result<Vec<project::PagePreview>, String> {
    run_project_op(&app, &path, move |p| project::page_previews(p, &ids)).await
}

#[tauri::command]
fn take_pending_open_files() -> Vec<String> {
    file_open::mark_frontend_ready_and_take_pending()
}

#[tauri::command]
fn take_pending_deep_links() -> Vec<String> {
    deep_link::mark_frontend_ready_and_take_pending()
}

/// Whether the updater may replace this installation itself: always on Windows; on Linux only
/// an AppImage can (a `.deb` / `.rpm` install belongs to the package manager, so the UI links
/// to the GitHub release instead). Never on macOS yet: the beta is unsigned and releases carry
/// no macOS update.
#[tauri::command]
fn can_self_update() -> bool {
    #[cfg(target_os = "linux")]
    {
        std::env::var_os("APPIMAGE").is_some_and(|p| !p.is_empty())
    }
    #[cfg(target_os = "macos")]
    {
        false
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        true
    }
}

#[tauri::command]
async fn write_allowed_file_binary(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<usize, String> {
    let raw_path = header_str(&request, "x-path")?;
    let data = raw_body(&request)?;
    if data.len() as u64 > MAX_READ_FILE_BYTES {
        return Err("File payload exceeds 512 MB safety limit".to_string());
    }
    let allowed_dirs = get_allowed_base_dirs(&app);
    let target = validate_write_path(&raw_path, &allowed_dirs).await?;
    let owned = data.to_vec();
    let written = owned.len();
    let target_for_write = target.clone();
    tokio::task::spawn_blocking(move || save_dialog::write_file_atomic(&target_for_write, &owned))
        .await
        .map_err(|e| format!("Atomic write worker failed: {}", e))??;
    register_allowed_path(&target);
    Ok(written)
}

#[tauri::command]
async fn recovery_init_session(
    app: tauri::AppHandle,
    session_id: String,
    manifest_json: String,
) -> Result<(), String> {
    recovery::init_session(&app, &session_id, &manifest_json).await?;
    raster_journal::baseline(&session_id);
    Ok(())
}

#[tauri::command]
async fn recovery_append_wal_entry(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let session_id = header_str(&request, "x-session-id")?;
    let entry_type: u8 = header_parse(&request, "x-entry-type")?;
    let payload = raw_body(&request)?;
    recovery::append_wal_entry(&app, &session_id, entry_type, &payload).await
}

#[tauri::command]
async fn recovery_checkpoint(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let session_id = header_str(&request, "x-session-id")?;
    let body = raw_body(&request)?;
    let (manifest_json, base_snapshot, thumbnail_png) = recovery::unpack_checkpoint_payload(&body)?;
    recovery::checkpoint(
        &app,
        &session_id,
        base_snapshot.to_vec(),
        manifest_json.to_string(),
        thumbnail_png.to_vec(),
        None,
    )
    .await
}

#[tauri::command]
async fn recovery_close_session(
    app: tauri::AppHandle,
    session_id: String,
) -> Result<(), String> {
    recovery::close_session(&app, &session_id).await
}

#[tauri::command]
async fn recovery_check_crashed_sessions(
    app: tauri::AppHandle,
) -> Result<Vec<recovery::CrashedSessionInfo>, String> {
    recovery::check_crashed_sessions(&app).await
}

#[tauri::command]
async fn recovery_load_session_data(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<tauri::ipc::Response, String> {
    let session_id = header_str(&request, "x-session-id")?;
    let replay = recovery::load_session_data(&app, &session_id).await?;
    let encoded = recovery::encode_replay_data(&replay)?;
    Ok(tauri::ipc::Response::new(encoded))
}

#[tauri::command]
async fn timelapse_save_meta(
    app: tauri::AppHandle,
    session_id: String,
    meta_json: String,
) -> Result<(), String> {
    timelapse::save_session_meta(&app, &session_id, &meta_json).await
}

#[tauri::command]
async fn timelapse_load_session(
    app: tauri::AppHandle,
    session_id: String,
) -> Result<timelapse::LoadedTimelapseSession, String> {
    timelapse::load_session(&app, &session_id).await
}

#[tauri::command]
async fn timelapse_list_sessions(
    app: tauri::AppHandle,
) -> Result<Vec<timelapse::StoredTimelapseSummary>, String> {
    timelapse::list_sessions(&app).await
}

#[tauri::command]
async fn timelapse_write_frame(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let session_id = header_str(&request, "x-session-id")?;
    let frame_index: u32 = header_parse(&request, "x-frame-index")?;
    let ext = header_str(&request, "x-ext")?;
    let data = raw_body(&request)?;
    let meta = match (
        header_opt_parse::<u64>(&request, "x-timestamp"),
        header_opt_parse::<u32>(&request, "x-width"),
        header_opt_parse::<u32>(&request, "x-height"),
    ) {
        (Some(timestamp), Some(width), Some(height)) => Some(timelapse::FrameWriteMeta {
            timestamp,
            width,
            height,
            capture_area: header_opt_str(&request, "x-capture-area"),
        }),
        _ => None,
    };
    timelapse::write_frame(&app, &session_id, frame_index, &ext, &data, meta).await
}

#[tauri::command]
async fn timelapse_write_frames_batch(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<usize, String> {
    let session_id = header_str(&request, "x-session-id")?;
    let body = raw_body(&request)?;
    let entries = timelapse::unpack_frame_batch(&body)?;
    timelapse::write_frames_batch(&app, &session_id, entries).await
}

#[tauri::command]
async fn timelapse_list_frames(
    app: tauri::AppHandle,
    session_id: String,
) -> Result<Vec<(u32, String)>, String> {
    timelapse::list_frames(&app, &session_id).await
}

#[tauri::command]
async fn timelapse_read_frame(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<tauri::ipc::Response, String> {
    let session_id = header_str(&request, "x-session-id")?;
    let frame_index: u32 = header_parse(&request, "x-frame-index")?;
    let ext = header_str(&request, "x-ext")?;
    let bytes = timelapse::read_frame(&app, &session_id, frame_index, &ext).await?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn timelapse_clear(app: tauri::AppHandle, session_id: String) -> Result<(), String> {
    timelapse::clear_session(&app, &session_id).await
}

#[tauri::command]
async fn timelapse_check_ffmpeg() -> bool {
    timelapse::check_ffmpeg().await
}

#[tauri::command]
async fn timelapse_export_ffmpeg(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<tauri::ipc::Response, String> {
    let session_id = header_str(&request, "x-session-id")?;
    let ext = header_str(&request, "x-ext")?;
    let fps: u32 = header_parse(&request, "x-fps")?;
    let width: u32 = header_parse(&request, "x-width")?;
    let height: u32 = header_parse(&request, "x-height")?;
    let bg_color = header_opt_str(&request, "x-bg-color").unwrap_or_else(|| "#ffffff".to_string());
    let bg_blur = header_opt_str(&request, "x-bg-blur")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    let quality = header_opt_str(&request, "x-quality").unwrap_or_else(|| "high".to_string());
    let wm_len: usize = header_opt_parse(&request, "x-watermark-bytes").unwrap_or(0);
    let wm_x: i32 = header_opt_parse(&request, "x-watermark-x").unwrap_or(0);
    let wm_y: i32 = header_opt_parse(&request, "x-watermark-y").unwrap_or(0);

    let body = raw_body(&request)?;
    if wm_len > body.len() {
        return Err("Invalid watermark byte length header".to_string());
    }
    let indices_len = body.len() - wm_len;
    let frame_indices = timelapse::unpack_frame_indices(&body[..indices_len])?;
    let watermark_png = if wm_len > 0 {
        Some(&body[indices_len..])
    } else {
        None
    };

    let bytes = timelapse::export_ffmpeg(
        &app,
        timelapse::FfmpegExportParams {
            session_id: &session_id,
            frame_indices,
            ext: &ext,
            fps,
            width,
            height,
            bg_color: &bg_color,
            bg_blur,
            quality: &quality,
            watermark_png,
            watermark_x: wm_x,
            watermark_y: wm_y,
        },
    )
    .await?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct TimelapseExportDialogResult {
    saved: bool,
    canceled: bool,
    path: Option<String>,
    bytes_written: u64,
}

#[tauri::command]
async fn timelapse_export_ffmpeg_with_dialog(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<TimelapseExportDialogResult, String> {
    let session_id = header_str(&request, "x-session-id")?;
    let ext = header_str(&request, "x-ext")?;
    let fps: u32 = header_parse(&request, "x-fps")?;
    let width: u32 = header_parse(&request, "x-width")?;
    let height: u32 = header_parse(&request, "x-height")?;
    let bg_color = header_opt_str(&request, "x-bg-color").unwrap_or_else(|| "#ffffff".to_string());
    let bg_blur = header_opt_str(&request, "x-bg-blur")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    let quality = header_opt_str(&request, "x-quality").unwrap_or_else(|| "high".to_string());
    let wm_len: usize = header_opt_parse(&request, "x-watermark-bytes").unwrap_or(0);
    let wm_x: i32 = header_opt_parse(&request, "x-watermark-x").unwrap_or(0);
    let wm_y: i32 = header_opt_parse(&request, "x-watermark-y").unwrap_or(0);
    let suggested_name =
        header_opt_str(&request, "x-suggested-name").unwrap_or_else(|| "timelapse.mp4".to_string());
    let title = header_opt_str(&request, "x-dialog-title");
    let initial_dir = header_opt_str(&request, "x-initial-dir");

    let body = raw_body(&request)?;
    if wm_len > body.len() {
        return Err("Invalid watermark byte length header".to_string());
    }
    let indices_len = body.len() - wm_len;
    let frame_indices = timelapse::unpack_frame_indices(&body[..indices_len])?;
    let watermark_png = if wm_len > 0 {
        Some(body[indices_len..].to_vec())
    } else {
        None
    };

    // Prompt for destination BEFORE invoking FFmpeg so canceling costs 0 CPU/RAM.
    let pick = save_dialog::pick_save_path_with_dialog(
        &app,
        suggested_name,
        vec![save_dialog::SaveFilterSpec {
            name: "MP4 Video".to_string(),
            extensions: vec!["mp4".to_string()],
        }],
        0,
        title,
        initial_dir,
    )
    .await?;
    if pick.canceled {
        return Ok(TimelapseExportDialogResult {
            saved: false,
            canceled: true,
            path: None,
            bytes_written: 0,
        });
    }
    let Some(chosen) = pick.path else {
        return Ok(TimelapseExportDialogResult {
            saved: false,
            canceled: true,
            path: None,
            bytes_written: 0,
        });
    };
    let dest_path = PathBuf::from(&chosen);
    if !has_allowed_extension(&dest_path, &["mp4"]) {
        return Err("Refusing to write time-lapse with non-MP4 extension".to_string());
    }
    if let Ok(meta) = tokio::fs::symlink_metadata(&dest_path).await {
        if meta.file_type().is_symlink() {
            return Err("Refusing to overwrite symbolic link".to_string());
        }
    }

    let bytes_written = timelapse::export_ffmpeg_to_path(
        &app,
        timelapse::FfmpegExportParams {
            session_id: &session_id,
            frame_indices,
            ext: &ext,
            fps,
            width,
            height,
            bg_color: &bg_color,
            bg_blur,
            quality: &quality,
            watermark_png: watermark_png.as_deref(),
            watermark_x: wm_x,
            watermark_y: wm_y,
        },
        &dest_path,
    )
    .await?;

    Ok(TimelapseExportDialogResult {
        saved: true,
        canceled: false,
        path: Some(file_open::normalize_display_path(&dest_path)),
        bytes_written,
    })
}

#[tauri::command]
async fn timelapse_capture_app_window(
    app: tauri::AppHandle,
    max_dim: u32,
) -> Result<tauri::ipc::Response, String> {
    let bytes = timelapse::capture_app_window(&app, max_dim).await?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn native_pick_open_path(
    app: tauri::AppHandle,
    filters: Vec<save_dialog::SaveFilterSpec>,
    default_filter_index: Option<usize>,
    title: Option<String>,
    initial_dir: Option<String>,
) -> Result<save_dialog::NativePickOpenPathResult, String> {
    let res = save_dialog::pick_open_path_with_dialog(
        &app,
        filters,
        default_filter_index.unwrap_or(0),
        title,
        initial_dir,
    )
    .await?;
    if !res.canceled {
        if let Some(ref chosen_path) = res.path {
            register_allowed_path(Path::new(chosen_path));
        }
    }
    Ok(res)
}

#[tauri::command]
async fn native_pick_save_path(
    app: tauri::AppHandle,
    suggested_name: String,
    filters: Vec<save_dialog::SaveFilterSpec>,
    default_filter_index: Option<usize>,
    title: Option<String>,
    initial_dir: Option<String>,
) -> Result<save_dialog::NativePickSavePathResult, String> {
    let res = save_dialog::pick_save_path_with_dialog(
        &app,
        suggested_name,
        filters,
        default_filter_index.unwrap_or(0),
        title,
        initial_dir,
    )
    .await?;
    if !res.canceled {
        if let Some(ref chosen_path) = res.path {
            register_allowed_write_path(Path::new(chosen_path));
        }
    }
    Ok(res)
}

#[tauri::command]
async fn native_save_file_with_dialog(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<save_dialog::NativeSaveDialogResult, String> {
    let suggested_name = header_str(&request, "x-suggested-name")?;
    let filter_name = header_opt_str(&request, "x-filter-name").unwrap_or_else(|| "File".to_string());
    let extensions = header_opt_str(&request, "x-extensions").unwrap_or_default();
    let title = header_opt_str(&request, "x-dialog-title");
    let initial_dir = header_opt_str(&request, "x-initial-dir");
    let data = raw_body(&request)?.to_vec();
    let res = save_dialog::save_file_with_dialog(
        &app,
        suggested_name,
        filter_name,
        extensions,
        title,
        initial_dir,
        data,
    )
    .await?;
    if res.saved {
        if let Some(ref saved_path) = res.path {
            register_allowed_path(Path::new(saved_path));
        }
    }
    Ok(res)
}

#[tauri::command]
async fn parse_sut_sqlite(
    request: tauri::ipc::Request<'_>,
) -> Result<tauri::ipc::Response, String> {
    let body = raw_body(&request)?;
    if body.len() as u64 > MAX_READ_FILE_BYTES {
        return Err("SUT file exceeds 512 MB safety limit".to_string());
    }
    let owned = body.to_vec();
    let wire = tokio::task::spawn_blocking(move || clip_parser::extract_sut_sqlite_binary(&owned))
        .await
        .map_err(|e| format!("SUT parser worker failed: {}", e))??;
    Ok(tauri::ipc::Response::new(wire))
}

#[tauri::command]
async fn parse_sutg_sqlite(
    request: tauri::ipc::Request<'_>,
) -> Result<tauri::ipc::Response, String> {
    let body = raw_body(&request)?;
    if body.len() as u64 > MAX_READ_FILE_BYTES {
        return Err("SUTG file exceeds 512 MB safety limit".to_string());
    }
    let owned = body.to_vec();
    let wire = tokio::task::spawn_blocking(move || clip_parser::extract_sutg_sqlite_binary(&owned))
        .await
        .map_err(|e| format!("SUTG parser worker failed: {}", e))??;
    Ok(tauri::ipc::Response::new(wire))
}

#[tauri::command]
async fn native_flate_compress(
    request: tauri::ipc::Request<'_>,
) -> Result<tauri::ipc::Response, String> {
    let op = header_str(&request, "x-op")?;
    let level: u32 = header_parse(&request, "x-level").unwrap_or(1);
    let owned = raw_body(&request)?.to_vec();
    let out = tokio::task::spawn_blocking(move || raster_ops::flate_compress(&op, &owned, level))
        .await
        .map_err(|e| format!("Flate compress worker failed: {}", e))??;
    Ok(tauri::ipc::Response::new(out))
}

#[tauri::command]
async fn native_flate_decompress(
    request: tauri::ipc::Request<'_>,
) -> Result<tauri::ipc::Response, String> {
    let op = header_str(&request, "x-op")?;
    let max_out: usize = header_parse(&request, "x-max-output-bytes")
        .unwrap_or(raster_ops::MAX_RASTER_BYTES);
    let owned = raw_body(&request)?.to_vec();
    let out =
        tokio::task::spawn_blocking(move || raster_ops::flate_decompress(&op, &owned, max_out))
            .await
            .map_err(|e| format!("Flate decompress worker failed: {}", e))??;
    Ok(tauri::ipc::Response::new(out))
}

#[tauri::command]
async fn tablet_start_input(
    window: tauri::WebviewWindow,
    mode: Option<String>,
    on_samples: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
) -> Result<tablet_input::TabletStatus, String> {
    tokio::task::spawn_blocking(move || {
        tablet_input::start_tablet_input(&window, mode.as_deref().unwrap_or("auto"), on_samples)
    })
    .await
    .map_err(|e| format!("Tablet start worker failed: {e}"))?
}

#[tauri::command]
async fn tablet_stop_input() -> Result<(), String> {
    tokio::task::spawn_blocking(tablet_input::stop_tablet_input)
        .await
        .map_err(|e| format!("Tablet stop worker failed: {e}"))
}

#[tauri::command]
async fn tablet_get_status() -> Result<tablet_input::TabletStatus, String> {
    tokio::task::spawn_blocking(tablet_input::get_tablet_status)
        .await
        .map_err(|e| format!("Tablet status worker failed: {e}"))
}

#[tauri::command]
fn native_engine_push_pen_samples(samples: Vec<tablet_input::WebviewPenSample>) -> bool {
    tablet_input::push_webview_pen_samples(&samples)
}

#[tauri::command]
fn native_engine_push_touch_samples(samples: Vec<tablet_input::WebviewTouchSample>) -> bool {
    tablet_input::push_webview_touch_samples(&samples)
}

#[tauri::command]
async fn native_engine_is_active() -> bool {
    native_engine::wait_for_init().await;
    native_engine::is_active()
}

#[tauri::command]
fn native_engine_get_status() -> native_engine::NativeEngineStatusPayload {
    native_engine::get_status()
}

/// Forgets a DX12 start-up crash so the next launch tries the graphics card again.
#[tauri::command]
fn native_engine_retry_gpu() -> Result<(), String> {
    gpu_guard::clear_for_retry()
}

/// TASK-198: React Settings `Stylus-only drawing` switch → Android host flag
/// (default true on Android). No-op on desktop (finger drawing is a
/// WebView/React concern there, and the setting only renders on Android).
#[tauri::command]
fn native_engine_set_stylus_only(enabled: bool) {
    #[cfg(target_os = "android")]
    native_engine::set_stylus_only(enabled);
    #[cfg(not(target_os = "android"))]
    let _ = enabled;
}

#[tauri::command]
fn native_engine_is_stroke_active() -> bool {
    native_engine::is_stroke_active()
}

#[tauri::command]
fn native_engine_set_viewport(
    x_px: i32,
    y_px: i32,
    width_px: u32,
    height_px: u32,
    dpr: f32,
    visible: bool,
) -> Result<(), String> {
    native_engine::set_viewport(
        ink_engine::ViewportRect {
            x_px,
            y_px,
            width_px,
            height_px,
            dpr,
        },
        visible,
    )
}

#[tauri::command]
fn native_engine_set_occluded_rects(rects: Vec<ink_engine::UiRect>) {
    native_engine::set_occluded_rects(rects);
}

#[tauri::command]
fn native_engine_set_document(width: u32, height: u32, show_checkerboard: bool) {
    native_engine::set_document(width, height, show_checkerboard);
}

#[tauri::command]
fn native_engine_set_appearance(matte_rgba: [f32; 4], show_checkerboard: bool) {
    native_engine::set_appearance(matte_rgba, show_checkerboard);
}

#[tauri::command]
fn native_engine_set_display_config(config: ink_engine::CompositorDisplayConfig) {
    native_engine::set_display_config(config);
}

#[tauri::command]
fn native_engine_invalidate_compositor_cache() {
    native_engine::invalidate_compositor_cache();
}

#[tauri::command]
fn native_engine_flush_gpu_pool() {
    native_engine::flush_gpu_pool();
}

/// Packs `[width: u32 LE, height: u32 LE, straight_rgba8...]` as a raw binary IPC response
/// (zero base64 overhead) for PNG/JPEG/WebP/Webtoon export and Navigator preview.
fn pack_rgba_ipc_response(w: u32, h: u32, rgba: Vec<u8>) -> tauri::ipc::Response {
    let mut out = Vec::with_capacity(8 + rgba.len());
    out.extend_from_slice(&w.to_le_bytes());
    out.extend_from_slice(&h.to_le_bytes());
    out.extend_from_slice(&rgba);
    tauri::ipc::Response::new(out)
}

#[tauri::command]
async fn native_engine_flatten_document(
    doc_id: Option<String>,
    options: Option<ink_engine::FlattenOptions>,
) -> Result<tauri::ipc::Response, String> {
    let opts = options.unwrap_or_default();
    let (w, h, rgba) = tokio::task::spawn_blocking(move || {
        native_docs::flatten_document_rgba(doc_id, opts)
    })
    .await
    .map_err(|e| format!("GPU flatten worker failed: {e}"))??;
    Ok(pack_rgba_ipc_response(w, h, rgba))
}

#[tauri::command]
async fn native_engine_render_navigator_preview(
    doc_id: Option<String>,
    max_dim: Option<u32>,
    show_checkerboard: Option<bool>,
    apply_soft_proof: Option<bool>,
    soft_proof: Option<ink_engine::SoftProofConfig>,
    apply_value_check: Option<bool>,
) -> Result<tauri::ipc::Response, String> {
    let opts = ink_engine::FlattenOptions {
        view: None,
        max_dim: Some(max_dim.unwrap_or(512).clamp(64, 1024)),
        region: None,
        fill_white_background: !show_checkerboard.unwrap_or(false),
        show_checkerboard: show_checkerboard.unwrap_or(false),
        apply_soft_proof: apply_soft_proof.unwrap_or(false),
        soft_proof: soft_proof.unwrap_or_default(),
        apply_value_check: apply_value_check.unwrap_or(false),
        cel_visibility_overrides: std::collections::HashMap::new(),
        layer_poses: std::collections::HashMap::new(),
        moments: Vec::new(),
        onion_skin_frames: Vec::new(),
    };
    let (w, h, rgba) = tokio::task::spawn_blocking(move || {
        native_docs::flatten_document_rgba(doc_id, opts)
    })
    .await
    .map_err(|e| format!("Navigator preview worker failed: {e}"))??;
    Ok(pack_rgba_ipc_response(w, h, rgba))
}

#[tauri::command]
fn native_engine_set_camera(camera: ink_engine::CameraState) {
    native_engine::set_camera(camera);
}

#[tauri::command]
fn native_engine_set_cursor(config: ink_engine::CursorConfig) {
    native_engine::set_cursor(config);
}

#[tauri::command]
fn native_engine_set_cursor_shape(shape: Option<ink_engine::CursorShape>) {
    native_engine::set_cursor_shape(shape);
}

#[tauri::command]
fn native_engine_set_brush(params: ink_engine::BrushParams) {
    native_engine::set_brush(params);
}

#[tauri::command]
fn native_engine_set_full_brush(config: ink_engine::NativeBrushConfig) {
    native_engine::set_full_brush(config);
}

#[tauri::command]
fn native_engine_clean_dirty_brush(preset_key: Option<String>) {
    native_engine::clean_dirty_brush(preset_key);
}

#[tauri::command]
fn native_engine_set_mask_mode(enabled: bool) {
    native_engine::set_mask_mode(enabled);
}

#[tauri::command]
async fn native_engine_render_brush_preview(
    brush: ink_engine::NativeBrushConfig,
    width: u32,
    height: u32,
) -> Result<tauri::ipc::Response, String> {
    let (w, h, rgba) = tauri::async_runtime::spawn_blocking(move || {
        native_engine::render_brush_preview(brush, width, height)
    })
    .await
    .map_err(|e| format!("Brush preview worker failed: {e}"))??;
    Ok(pack_rgba_ipc_response(w, h, rgba))
}

#[tauri::command]
async fn native_engine_render_scratchpad_preview(
    brush: ink_engine::NativeBrushConfig,
    strokes: Vec<ink_engine::ScratchpadStrokeInput>,
    width: u32,
    height: u32,
) -> Result<tauri::ipc::Response, String> {
    let (w, h, rgba) = tauri::async_runtime::spawn_blocking(move || {
        native_engine::render_scratchpad_preview(brush, strokes, width, height)
    })
    .await
    .map_err(|e| format!("Scratchpad preview worker failed: {e}"))??;
    Ok(pack_rgba_ipc_response(w, h, rgba))
}

#[tauri::command]
fn native_engine_set_pressure_curve(curve: ink_engine::GlobalPressureCurve) {
    native_engine::set_pressure_curve(curve);
}

#[tauri::command]
fn native_engine_set_rulers(
    straight: Option<ink_engine::StraightRulerConfig>,
    perspective: Option<ink_engine::PerspectiveRulerConfig>,
) {
    native_engine::set_rulers(straight, perspective);
}

#[tauri::command]
async fn native_flush_active_stroke(commit: Option<bool>) -> Result<(), String> {
    let should_commit = commit.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || {
        native_engine::barrier_flush_active_stroke(should_commit);
    })
    .await
    .map_err(|e| format!("Stroke barrier worker failed: {e}"))
}

#[tauri::command]
fn native_set_symmetry_ruler(config: Option<ink_engine::SymmetryRulerConfig>) {
    native_engine::set_symmetry_ruler(config);
}

#[tauri::command]
fn native_set_stabilizer_mode(mode: ink_engine::StabilizerMode, pull_string_radius_px: f32) {
    native_engine::set_stabilizer_mode(mode, pull_string_radius_px);
}

#[tauri::command]
fn native_set_cursor_pro_options(options: ink_engine::CursorProConfig) {
    native_engine::set_cursor_pro_options(options);
}

#[tauri::command]
async fn native_engine_upload_brush_texture(req: tauri::ipc::Request<'_>) -> Result<(), String> {
    let headers = req.headers();
    let hash = headers
        .get("x-hash")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Missing x-hash header".to_string())?;
    let kind = match headers
        .get("x-kind")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("tip")
    {
        "paper" => ink_engine::BrushTextureKind::Paper,
        _ => ink_engine::BrushTextureKind::Tip,
    };
    let is_png = headers
        .get("x-format")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("png")
        == "png";
    let width = headers
        .get("x-width")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    let height = headers
        .get("x-height")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    let data = match req.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        _ => return Err("Expected raw binary body for brush texture upload".to_string()),
    };
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        // Decode PNG on the blocking worker thread instead of stalling the DX12 render thread.
        let (mut final_w, mut final_h, mut rgba8) = if is_png {
            ink_engine::io::decode_png_rgba8(&data)?
        } else {
            (width, height, data)
        };
        // Clip Studio tips are often 2048-4096 px. The engine clamps tip arrays to 1024 px anyway,
        // so shrink here instead of holding 4-16x the pixels in its tip cache and resizing them on
        // the render thread every time the tip array is rebuilt.
        if matches!(kind, ink_engine::BrushTextureKind::Tip) {
            (final_w, final_h, rgba8) =
                ink_engine::brush::downscale_tip_rgba8_for_upload(final_w, final_h, rgba8);
        }
        native_engine::upload_brush_texture(hash, kind, false, final_w, final_h, rgba8);
        Ok(())
    })
    .await
    .map_err(|e| format!("Brush texture upload worker failed: {e}"))?
}

/// Registers a user screentone texture (`user:<hash>`). Body: raw 8-bit gray pixels
/// (`x-width` × `x-height`) or an encoded PNG (`x-format: png`, converted to luminance).
#[tauri::command]
async fn native_engine_register_tone_texture(
    req: tauri::ipc::Request<'_>,
) -> Result<Vec<String>, String> {
    let headers = req.headers();
    let header = |name: &str| -> Option<String> {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string())
    };
    let id = header("x-id")
        .filter(|s| s.starts_with("user:"))
        .ok_or_else(|| "Missing or invalid x-id header".to_string())?;
    let name = header("x-name")
        .map(|s| percent_decode_header(&s))
        .unwrap_or_default();
    let width = header("x-width").and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
    let height = header("x-height").and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
    let seamless = header("x-seamless").as_deref() == Some("1");
    let flatten = header("x-flatten").as_deref() == Some("1");
    let is_png = header("x-format").as_deref() == Some("png");
    let data = match req.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        _ => return Err("Expected raw binary body for tone texture".to_string()),
    };
    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<String>, String> {
        use ink_engine::compositor::tone_maps;
        let evicted = if tone_maps::user_tone_texture(&id).is_none() {
            let (w, h, gray) = if is_png {
                let (w, h, rgba) = ink_engine::io::decode_png_rgba8(&data)?;
                let gray = rgba
                    .chunks_exact(4)
                    .map(|p| {
                        let l = 0.299 * p[0] as f32 + 0.587 * p[1] as f32 + 0.114 * p[2] as f32;
                        // Transparent pixels read as paper white.
                        let a = p[3] as f32 / 255.0;
                        (l * a + 255.0 * (1.0 - a)).round().clamp(0.0, 255.0) as u8
                    })
                    .collect();
                (w, h, gray)
            } else {
                (width, height, data)
            };
            tone_maps::register_user_tone_texture_tracked(
                &id, &name, w, h, gray, seamless, flatten,
            )?
        } else {
            Vec::new()
        };
        // Pre-build the equalized threshold map off the render thread.
        let _ = tone_maps::tone_map(&id);
        native_engine::sync_active_document();
        Ok(evicted)
    })
    .await
    .map_err(|e| format!("Tone texture worker failed: {e}"))?
}

fn percent_decode_header(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Some(v) = std::str::from_utf8(&bytes[i + 1..i + 3])
                .ok()
                .and_then(|h| u8::from_str_radix(h, 16).ok())
            {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Lists user tone textures currently known to the engine (e.g. restored from an opened `.ink`).
/// Stores a sound file for the animation timeline (raw body) and returns its `audio:<sha-256>` id.
#[tauri::command]
async fn native_audio_source_put(req: tauri::ipc::Request<'_>) -> Result<String, String> {
    let data = match req.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        _ => return Err("Expected raw binary body for an audio file".to_string()),
    };
    tauri::async_runtime::spawn_blocking(move || {
        use sha2::{Digest, Sha256};
        let id = format!("audio:{}", hex::encode(Sha256::digest(&data)));
        ink_engine::io::audio_sources::insert_audio_source(&id, data)?;
        Ok(id)
    })
    .await
    .map_err(|e| format!("Audio import worker failed: {e}"))?
}

/// Original bytes of a timeline sound. Empty when this computer doesn't have the file.
#[tauri::command]
async fn native_audio_source_get(id: String) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        ink_engine::io::audio_sources::audio_source(&id).map(|bytes| bytes.to_vec())
    })
    .await
    .map_err(|e| format!("Audio read worker failed: {e}"))?;
    Ok(tauri::ipc::Response::new(bytes.unwrap_or_default()))
}

#[tauri::command]
fn native_engine_has_tone_texture(id: String) -> bool {
    ink_engine::compositor::tone_maps::user_tone_texture(&id).is_some()
}

/// Renders a screentone preview swatch on the CPU reference path (bit-identical to the GPU
/// threshold logic). Returns packed `[width u32 LE, height u32 LE, RGBA8...]` (black ink,
/// transparent paper).
#[tauri::command]
async fn native_engine_render_tone_swatch(
    request: ink_engine::compositor::tone_maps::ToneSwatchRequest,
) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let w = request.width.clamp(1, 1024);
        let h = request.height.clamp(1, 1024);
        let rgba = ink_engine::compositor::tone_maps::render_tone_swatch_rgba8(&request);
        let mut out = Vec::with_capacity(8 + rgba.len());
        out.extend_from_slice(&w.to_le_bytes());
        out.extend_from_slice(&h.to_le_bytes());
        out.extend_from_slice(&rgba);
        tauri::ipc::Response::new(out)
    })
    .await
    .map_err(|e| format!("Tone swatch worker failed: {e}"))
}

#[tauri::command]
fn native_engine_set_policy(policy: ink_engine::InteractionPolicy) {
    native_engine::set_policy(policy);
}

#[tauri::command]
fn native_engine_set_collab_points_enabled(enabled: bool) {
    native_engine::set_collab_points_enabled(enabled);
}

#[tauri::command]
fn native_engine_clear_canvas() {
    native_engine::clear_canvas();
}

#[tauri::command]
fn native_engine_get_diagnostics() -> ink_engine::EngineDiagnostics {
    native_engine::get_diagnostics()
}

// ---------------------------------------------------------------------------
// Phase 2: Native Rust Document Store, Layer Tree, CoW Undo/Redo & Zero-Copy I/O
// ---------------------------------------------------------------------------

#[tauri::command]
async fn native_engine_create_document(
    doc_id: String,
    name: String,
    dimensions: ink_engine::CanvasDimensions,
    color_mode: Option<ink_engine::CanvasColorMode>,
    background_hex: Option<String>,
    default_tone_frequency: Option<f32>,
    canvas_texture: Option<ink_engine::CanvasTextureConfig>,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    native_engine::wait_for_init().await;
    tauri::async_runtime::spawn_blocking(move || {
        native_docs::create_document(
            doc_id,
            name,
            dimensions,
            color_mode.unwrap_or(ink_engine::CanvasColorMode::Color),
            background_hex.as_deref().unwrap_or("#ffffff"),
            default_tone_frequency.unwrap_or(60.0),
            canvas_texture,
        )
    })
    .await
    .map_err(|e| format!("Create document worker failed: {e}"))
}

#[tauri::command]
async fn native_engine_set_canvas_texture(
    app: tauri::AppHandle,
    doc_id: String,
    canvas_texture: Option<ink_engine::CanvasTextureConfig>,
    record_history: Option<bool>,
    has_before_override: Option<bool>,
    before_canvas_texture: Option<ink_engine::CanvasTextureConfig>,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    let rec = record_history.unwrap_or(true);
    let before_override = if has_before_override.unwrap_or(false) {
        Some(before_canvas_texture)
    } else {
        None
    };
    let doc_id_emit = doc_id.clone();
    let snap = tauri::async_runtime::spawn_blocking(move || {
        native_docs::set_canvas_texture(&doc_id, canvas_texture, rec, before_override)
    })
    .await
    .map_err(|e| format!("Set canvas texture worker failed: {e}"))??;
    if rec {
        emit_doc_history(&app, &doc_id_emit, &snap.history);
    }
    Ok(snap)
}

#[tauri::command]
async fn native_engine_open_file(
    app: tauri::AppHandle,
    doc_id: String,
    path: String,
) -> Result<native_docs::OpenNativeDocumentResult, String> {
    native_engine::wait_for_init().await;
    let allowed_dirs = get_allowed_base_dirs(&app);
    let (canonical, _) = validate_read_path(&path, &allowed_dirs).await?;
    let file_name = canonical
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Untitled.ink".to_string());
    let bytes = tokio::fs::read(&canonical)
        .await
        .map_err(|e| format!("Failed to read file {}: {}", canonical.display(), e))?;
    // Project pages are authorized per session: keep them reopenable from the recent files.
    register_allowed_path(&canonical);
    tokio::task::spawn_blocking(move || {
        native_docs::open_document_from_bytes(doc_id, file_name, &bytes)
    })
    .await
    .map_err(|e| format!("Native open worker failed: {e}"))?
}

#[tauri::command]
async fn native_engine_open_file_bytes(
    request: tauri::ipc::Request<'_>,
) -> Result<native_docs::OpenNativeDocumentResult, String> {
    let doc_id = header_str(&request, "x-doc-id")?;
    let file_name = header_str(&request, "x-file-name")?;
    let body = raw_body(&request)?;
    if body.len() as u64 > MAX_READ_FILE_BYTES {
        return Err("File exceeds 512 MB safety limit".to_string());
    }
    let owned = body.to_vec();
    native_engine::wait_for_init().await;
    tokio::task::spawn_blocking(move || {
        native_docs::open_document_from_bytes(doc_id, file_name, &owned)
    })
    .await
    .map_err(|e| format!("Native open bytes worker failed: {e}"))?
}

#[tauri::command]
async fn native_engine_export_image_to_path(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    path: String,
    format: String,
    quality: Option<f32>,
    options: Option<ink_engine::FlattenOptions>,
) -> Result<usize, String> {
    let allowed_dirs = get_allowed_base_dirs(&app);
    let target = validate_write_path(&path, &allowed_dirs).await?;
    let q = quality.unwrap_or(0.92);
    let opts = options.unwrap_or_default();
    let target_for_write = target.clone();
    let written = tokio::task::spawn_blocking(move || -> Result<usize, String> {
        native_engine::barrier_flush_active_stroke(true);
        let (_, _, encoded) = native_docs::export_document_image_bytes(doc_id, &format, q, opts)?;
        let len = encoded.len();
        save_dialog::write_file_atomic(&target_for_write, &encoded)?;
        Ok(len)
    })
    .await
    .map_err(|e| format!("Native image export worker failed: {e}"))??;
    register_allowed_path(&target);
    Ok(written)
}

#[tauri::command]
async fn native_engine_save_ink(
    app: tauri::AppHandle,
    doc_id: String,
    path: String,
) -> Result<native_docs::SaveNativeInkResult, String> {
    let allowed_dirs = get_allowed_base_dirs(&app);
    let target = validate_write_path(&path, &allowed_dirs).await?;
    let doc_id_clone = doc_id.clone();
    let target_for_write = target.clone();
    let streamed = tokio::task::spawn_blocking(move || {
        native_docs::save_document_ink_streaming(&doc_id_clone, &target_for_write)
    })
    .await
    .map_err(|e| format!("Streaming .ink save worker failed: {e}"))??;

    register_allowed_path(&target);
    Ok(native_docs::SaveNativeInkResult {
        path: Some(file_open::normalize_display_path(&target)),
        bytes_written: streamed.bytes_written,
        preview_data_url: streamed.preview_data_url,
        tile_count: streamed.tile_count,
        mask_count: streamed.mask_count,
    })
}

/// Saves into the `.clip` file the document was opened from.
#[tauri::command]
async fn native_engine_save_clip(
    app: tauri::AppHandle,
    doc_id: String,
    path: String,
) -> Result<native_docs::SaveNativeClipResult, String> {
    // Only this command may write `.clip` files: it keeps what the app does not know
    let target = validate_write_path_with(&path, &get_allowed_base_dirs(&app), &["clip"])?;
    tokio::task::spawn_blocking(move || native_docs::save_document_clip(&doc_id, &target))
        .await
        .map_err(|e| format!("Clip Studio Paint save worker failed: {e}"))?
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct IncrementalSaveTarget {
    path: String,
    file_name: String,
    extension: String,
}

/// Parses a filename stem for an existing trailing numeric increment pattern such as
/// `Hero_001`, `Hero-02`, `Hero_v03`, or `Hero v4`. Dots (e.g. `Chapter 1.2`) are NOT treated
/// as version separators so semantic dots in titles are preserved cleanly.
fn parse_incremental_stem_parts(stem: &str) -> (String, String, String, u64, usize) {
    let bytes = stem.as_bytes();
    let mut digit_start = bytes.len();
    while digit_start > 0 && bytes[digit_start - 1].is_ascii_digit() {
        digit_start -= 1;
    }

    if digit_start < bytes.len() {
        let digits_str = &stem[digit_start..];
        if let Ok(num) = digits_str.parse::<u64>() {
            let mut prefix_end = digit_start;
            let mut v_prefix = String::new();
            if prefix_end > 0 && matches!(bytes[prefix_end - 1], b'v' | b'V') {
                v_prefix.push(bytes[prefix_end - 1] as char);
                prefix_end -= 1;
            }
            if prefix_end > 0 && matches!(bytes[prefix_end - 1], b'_' | b'-' | b' ') {
                let sep = (bytes[prefix_end - 1] as char).to_string();
                let base = &stem[..prefix_end - 1];
                if !base.is_empty() {
                    return (
                        base.to_string(),
                        sep,
                        v_prefix,
                        num,
                        digits_str.len().max(1),
                    );
                }
            }
        }
    }

    (
        stem.to_string(),
        "_".to_string(),
        String::new(),
        0,
        3,
    )
}

fn format_incremental_candidate_name(
    base: &str,
    sep: &str,
    v_prefix: &str,
    next_num: u64,
    width: usize,
    ext: &str,
) -> String {
    format!("{base}{sep}{v_prefix}{next_num:0width$}{ext}")
}

fn resolve_next_incremental_sibling_path(
    source_path: &Path,
    preferred_extension: Option<&str>,
) -> Result<(PathBuf, String, String), String> {
    let parent = source_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "Source file has no parent directory".to_string())?;
    let canonical_parent = std::fs::canonicalize(parent)
        .map_err(|_| "Target parent directory does not exist".to_string())?;

    let source_ext = source_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{}", e.to_ascii_lowercase()))
        .unwrap_or_else(|| ".ink".to_string());

    let raw_ext = preferred_extension
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            let low = s.to_ascii_lowercase();
            if low.starts_with('.') {
                low
            } else {
                format!(".{low}")
            }
        })
        .unwrap_or(source_ext);
    let ext = if raw_ext == ".sora" {
        ".ink".to_string()
    } else {
        raw_ext
    };

    let stem_raw = source_path
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Untitled");

    let (base, sep, v_prefix, start_num, width) = parse_incremental_stem_parts(stem_raw);

    for offset in 1u64..=9999u64 {
        let Some(next_num) = start_num.checked_add(offset) else {
            break;
        };
        let file_name = format_incremental_candidate_name(&base, &sep, &v_prefix, next_num, width, &ext);
        let candidate = canonical_parent.join(&file_name);
        if std::fs::symlink_metadata(&candidate).is_ok() {
            continue;
        }
        let resolved = resolve_canonical_target_path(&candidate, DIRECT_SAVE_ALLOWED_EXTS)?;
        if resolved.parent() != Some(canonical_parent.as_path()) {
            return Err("Incremental save path escaped source directory".to_string());
        }
        return Ok((resolved, file_name, ext));
    }

    Err("Could not find an available incremental filename".to_string())
}

async fn authorize_and_resolve_incremental_target(
    app: &tauri::AppHandle,
    source_path: &str,
    preferred_extension: Option<&str>,
) -> Result<(PathBuf, String, String), String> {
    if source_path.is_empty() || source_path.contains('\0') {
        return Err("Invalid source file path".to_string());
    }
    let allowed_dirs = get_allowed_base_dirs(app);
    let src = Path::new(source_path);

    let is_authorized = if validate_write_path(source_path, &allowed_dirs).await.is_ok() {
        true
    } else if let Ok(meta) = std::fs::symlink_metadata(src) {
        if meta.file_type().is_symlink() || !meta.is_file() {
            false
        } else {
            std::fs::canonicalize(src)
                .map(|canon| is_path_authorized(&canon, &allowed_dirs))
                .unwrap_or(false)
        }
    } else {
        false
    };

    if !is_authorized {
        return Err(
            "Access denied: source file is outside authorized InkStudio paths".to_string(),
        );
    }

    let (target, file_name, ext) = resolve_next_incremental_sibling_path(src, preferred_extension)?;
    register_allowed_write_path(&target);
    Ok((target, file_name, ext))
}

#[tauri::command]
async fn native_prepare_incremental_save_path(
    app: tauri::AppHandle,
    source_path: String,
    preferred_extension: Option<String>,
) -> Result<IncrementalSaveTarget, String> {
    let (target, file_name, extension) = authorize_and_resolve_incremental_target(
        &app,
        &source_path,
        preferred_extension.as_deref(),
    )
    .await?;
    Ok(IncrementalSaveTarget {
        path: file_open::normalize_display_path(&target),
        file_name,
        extension,
    })
}

#[tauri::command]
async fn native_engine_save_ink_incremental(
    app: tauri::AppHandle,
    doc_id: String,
    source_path: String,
) -> Result<native_docs::SaveNativeInkResult, String> {
    let (target, _file_name, _ext) =
        authorize_and_resolve_incremental_target(&app, &source_path, Some(".ink")).await?;
    let doc_id_clone = doc_id.clone();
    let target_for_write = target.clone();
    let streamed = tokio::task::spawn_blocking(move || {
        native_docs::save_document_ink_streaming(&doc_id_clone, &target_for_write)
    })
    .await
    .map_err(|e| format!("Streaming incremental .ink save worker failed: {e}"))??;

    register_allowed_path(&target);
    Ok(native_docs::SaveNativeInkResult {
        path: Some(file_open::normalize_display_path(&target)),
        bytes_written: streamed.bytes_written,
        preview_data_url: streamed.preview_data_url,
        tile_count: streamed.tile_count,
        mask_count: streamed.mask_count,
    })
}

#[tauri::command]
async fn native_engine_save_ink_with_dialog(
    app: tauri::AppHandle,
    doc_id: String,
    suggested_name: String,
    initial_dir: Option<String>,
) -> Result<native_docs::SaveNativeInkResult, String> {
    let pick = save_dialog::pick_save_path_with_dialog(
        &app,
        suggested_name,
        vec![save_dialog::SaveFilterSpec {
            name: "InkStudio Document".to_string(),
            extensions: vec!["ink".to_string()],
        }],
        0,
        Some("Save InkStudio Document".to_string()),
        initial_dir,
    )
    .await?;
    if pick.canceled {
        return Ok(native_docs::SaveNativeInkResult {
            path: None,
            bytes_written: 0,
            preview_data_url: None,
            tile_count: 0,
            mask_count: 0,
        });
    }
    let chosen_path = pick
        .path
        .ok_or_else(|| "Save dialog returned no path".to_string())?;
    register_allowed_write_path(Path::new(&chosen_path));
    native_engine_save_ink(app, doc_id, chosen_path).await
}

#[tauri::command]
async fn native_engine_switch_document(
    doc_id: String,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || native_docs::switch_document(&doc_id))
        .await
        .map_err(|e| format!("Switch document worker failed: {e}"))?
}

#[tauri::command]
async fn native_engine_close_document(doc_id: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || native_docs::close_document(&doc_id))
        .await
        .map_err(|e| format!("Close document worker failed: {e}"))
}

#[tauri::command]
async fn native_engine_get_document_state(
    doc_id: Option<String>,
) -> Result<Option<ink_engine::DocumentMetaSnapshot>, String> {
    native_engine::wait_for_init().await;
    tauri::async_runtime::spawn_blocking(move || {
        native_docs::get_document_state(doc_id.as_deref())
    })
    .await
    .map_err(|e| format!("Get document state worker failed: {e}"))
}

fn emit_doc_history(
    app: &tauri::AppHandle,
    doc_id: &str,
    history: &ink_engine::HistoryStateSnapshot,
) {
    let _ = app.emit(
        native_engine::EVENT_HISTORY,
        native_engine::NativeHistoryEventPayload {
            doc_id: doc_id.to_string(),
            history: history.clone(),
        },
    );
}

#[tauri::command]
async fn native_engine_set_active_layer(
    doc_id: String,
    layer_id: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        native_docs::set_active_layer(&doc_id, layer_id)
    })
    .await
    .map_err(|e| format!("Set active layer worker failed: {e}"))?
}

#[tauri::command]
async fn native_engine_sync_document_meta(
    doc_id: String,
    name: Option<String>,
    perspective_ruler: Option<serde_json::Value>,
    straight_ruler: Option<serde_json::Value>,
    animation_timeline: Option<serde_json::Value>,
    timelapse: Option<serde_json::Value>,
    work_time_ms: Option<u64>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        native_docs::sync_document_meta(
            &doc_id,
            name,
            perspective_ruler,
            straight_ruler,
            animation_timeline,
            timelapse,
            work_time_ms,
        )
    })
    .await
    .map_err(|e| format!("Sync document meta worker failed: {e}"))?
}

#[tauri::command]
async fn native_engine_add_layer(
    app: tauri::AppHandle,
    doc_id: String,
    layer: ink_engine::LayerNodeMeta,
    insert_index: Option<usize>,
    record_history: Option<bool>,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    let rec = record_history.unwrap_or(true);
    let doc_id_emit = doc_id.clone();
    let snap = tauri::async_runtime::spawn_blocking(move || {
        native_docs::add_layer(&doc_id, layer, insert_index, rec)
    })
    .await
    .map_err(|e| format!("Add layer worker failed: {e}"))??;
    if rec {
        emit_doc_history(&app, &doc_id_emit, &snap.history);
    }
    Ok(snap)
}

#[tauri::command]
async fn native_engine_delete_layer(
    app: tauri::AppHandle,
    doc_id: String,
    layer_id: String,
    record_history: Option<bool>,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    let rec = record_history.unwrap_or(true);
    let doc_id_emit = doc_id.clone();
    let snap = tauri::async_runtime::spawn_blocking(move || {
        native_docs::delete_layer(&doc_id, &layer_id, rec)
    })
    .await
    .map_err(|e| format!("Delete layer worker failed: {e}"))??;
    if rec {
        emit_doc_history(&app, &doc_id_emit, &snap.history);
    }
    Ok(snap)
}

#[tauri::command]
async fn native_engine_duplicate_layer(
    app: tauri::AppHandle,
    doc_id: String,
    source_layer_id: String,
    new_layer_id: String,
    record_history: Option<bool>,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    let rec = record_history.unwrap_or(true);
    let doc_id_emit = doc_id.clone();
    let snap = tauri::async_runtime::spawn_blocking(move || {
        native_docs::duplicate_layer(&doc_id, &source_layer_id, new_layer_id, rec)
    })
    .await
    .map_err(|e| format!("Duplicate layer worker failed: {e}"))??;
    if rec {
        emit_doc_history(&app, &doc_id_emit, &snap.history);
    }
    Ok(snap)
}

#[tauri::command]
async fn native_engine_reorder_layers(
    app: tauri::AppHandle,
    doc_id: String,
    ordered_ids: Vec<String>,
    parent_overrides: Option<std::collections::HashMap<String, Option<String>>>,
    record_history: Option<bool>,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    let rec = record_history.unwrap_or(true);
    let doc_id_emit = doc_id.clone();
    let snap = tauri::async_runtime::spawn_blocking(move || {
        native_docs::reorder_layers(&doc_id, &ordered_ids, parent_overrides.as_ref(), rec)
    })
    .await
    .map_err(|e| format!("Reorder layers worker failed: {e}"))??;
    if rec {
        emit_doc_history(&app, &doc_id_emit, &snap.history);
    }
    Ok(snap)
}

#[tauri::command]
async fn native_engine_update_layer(
    app: tauri::AppHandle,
    doc_id: String,
    layer_id: String,
    patch: ink_engine::LayerPropsPatch,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    let rec = patch.record_history.unwrap_or(true);
    let doc_id_emit = doc_id.clone();
    let snap = tauri::async_runtime::spawn_blocking(move || {
        native_docs::update_layer(&doc_id, &layer_id, patch)
    })
    .await
    .map_err(|e| format!("Update layer worker failed: {e}"))??;
    if rec {
        emit_doc_history(&app, &doc_id_emit, &snap.history);
    }
    Ok(snap)
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn native_engine_sync_layers(
    app: tauri::AppHandle,
    doc_id: String,
    layers: Vec<ink_engine::LayerNodeMeta>,
    active_layer_id: Option<String>,
    record_history: Option<bool>,
    history_label: Option<String>,
    duplicates: Option<Vec<(String, String)>>,
    document_state_delta: Option<serde_json::Value>,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    native_engine::wait_for_init().await;
    let rec = record_history.unwrap_or(false);
    let doc_id_emit = doc_id.clone();
    let snap = tauri::async_runtime::spawn_blocking(move || {
        native_docs::sync_layers(
            &doc_id,
            layers,
            active_layer_id,
            rec,
            history_label,
            &duplicates.unwrap_or_default(),
            document_state_delta,
        )
    })
    .await
    .map_err(|e| format!("Sync layers worker failed: {e}"))??;
    if rec {
        emit_doc_history(&app, &doc_id_emit, &snap.history);
    }
    Ok(snap)
}

#[tauri::command]
async fn native_engine_clear_layer(
    app: tauri::AppHandle,
    doc_id: String,
    layer_id: String,
    record_history: Option<bool>,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    let rec = record_history.unwrap_or(true);
    let doc_id_emit = doc_id.clone();
    let snap = tauri::async_runtime::spawn_blocking(move || {
        native_docs::clear_layer(&doc_id, &layer_id, rec)
    })
    .await
    .map_err(|e| format!("Clear layer worker failed: {e}"))??;
    if rec {
        emit_doc_history(&app, &doc_id_emit, &snap.history);
    }
    Ok(snap)
}

#[tauri::command]
async fn native_engine_set_background_color(
    app: tauri::AppHandle,
    doc_id: String,
    layer_id: String,
    hex: String,
    record_history: Option<bool>,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    let rec = record_history.unwrap_or(true);
    let doc_id_emit = doc_id.clone();
    let (snap, collab) = tauri::async_runtime::spawn_blocking(move || {
        native_docs::set_background_color(&doc_id, &layer_id, &hex, rec)
    })
    .await
    .map_err(|e| format!("Set background color worker failed: {e}"))??;
    if rec {
        emit_doc_history(&app, &doc_id_emit, &snap.history);
    }
    native_tools::emit_collab_local_pixels(&app, collab);
    Ok(snap)
}

#[tauri::command]
async fn native_engine_merge_down(
    app: tauri::AppHandle,
    doc_id: String,
    src_layer_id: String,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    let doc_id_emit = doc_id.clone();
    let (snap, collab) = tauri::async_runtime::spawn_blocking(move || {
        native_docs::merge_down(&doc_id, &src_layer_id)
    })
    .await
    .map_err(|e| format!("Merge down worker failed: {e}"))??;
    emit_doc_history(&app, &doc_id_emit, &snap.history);
    native_tools::emit_collab_local_pixels(&app, collab);
    Ok(snap)
}

#[tauri::command]
async fn native_engine_merge_folder(
    app: tauri::AppHandle,
    doc_id: String,
    folder_id: String,
    new_layer_id: String,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    let doc_id_emit = doc_id.clone();
    let (snap, collab) = tauri::async_runtime::spawn_blocking(move || {
        native_docs::merge_folder(&doc_id, &folder_id, new_layer_id)
    })
    .await
    .map_err(|e| format!("Merge folder worker failed: {e}"))??;
    emit_doc_history(&app, &doc_id_emit, &snap.history);
    native_tools::emit_collab_local_pixels(&app, collab);
    Ok(snap)
}

#[tauri::command]
async fn native_engine_merge_layers(
    app: tauri::AppHandle,
    doc_id: String,
    layer_ids: Vec<String>,
    new_layer_id: String,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    let doc_id_emit = doc_id.clone();
    let (snap, collab) = tauri::async_runtime::spawn_blocking(move || {
        native_docs::merge_layers(&doc_id, layer_ids, new_layer_id)
    })
    .await
    .map_err(|e| format!("Merge layers worker failed: {e}"))??;
    emit_doc_history(&app, &doc_id_emit, &snap.history);
    native_tools::emit_collab_local_pixels(&app, collab);
    Ok(snap)
}

#[tauri::command]
async fn native_engine_merge_visible_to_new_layer(
    app: tauri::AppHandle,
    doc_id: String,
    new_layer_id: String,
    name: String,
) -> Result<Option<ink_engine::DocumentMetaSnapshot>, String> {
    let doc_id_emit = doc_id.clone();
    let (snap, collab) = tauri::async_runtime::spawn_blocking(move || {
        native_docs::merge_visible_to_new_layer(&doc_id, new_layer_id, name)
    })
    .await
    .map_err(|e| format!("Merge visible worker failed: {e}"))??;
    if let Some(ref meta) = snap {
        emit_doc_history(&app, &doc_id_emit, &meta.history);
    }
    native_tools::emit_collab_local_pixels(&app, collab);
    Ok(snap)
}

#[tauri::command]
async fn native_engine_add_mask(
    app: tauri::AppHandle,
    doc_id: String,
    layer_id: String,
    default_value: Option<u8>,
    record_history: Option<bool>,
    from_selection: Option<bool>,
    invert: Option<bool>,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    let rec = record_history.unwrap_or(true);
    let doc_id_emit = doc_id.clone();
    let (snap, collab) = tauri::async_runtime::spawn_blocking(move || {
        native_docs::add_mask(
            &doc_id,
            &layer_id,
            default_value.unwrap_or(255),
            rec,
            from_selection.unwrap_or(false),
            invert.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| format!("Add mask worker failed: {e}"))??;
    if rec {
        emit_doc_history(&app, &doc_id_emit, &snap.history);
    }
    native_tools::emit_collab_local_pixels(&app, collab);
    Ok(snap)
}

#[tauri::command]
async fn native_engine_remove_mask(
    app: tauri::AppHandle,
    doc_id: String,
    layer_id: String,
    apply_to_raster: Option<bool>,
    record_history: Option<bool>,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    let rec = record_history.unwrap_or(true);
    let doc_id_emit = doc_id.clone();
    let (snap, collab) = tauri::async_runtime::spawn_blocking(move || {
        native_docs::remove_mask(&doc_id, &layer_id, apply_to_raster.unwrap_or(false), rec)
    })
    .await
    .map_err(|e| format!("Remove mask worker failed: {e}"))??;
    if rec {
        emit_doc_history(&app, &doc_id_emit, &snap.history);
    }
    native_tools::emit_collab_local_pixels(&app, collab);
    Ok(snap)
}

#[tauri::command]
async fn native_engine_resize_canvas(
    app: tauri::AppHandle,
    doc_id: String,
    dimensions: ink_engine::CanvasDimensions,
    offset_x: Option<i32>,
    offset_y: Option<i32>,
    scale_content: Option<bool>,
    bg_hex: Option<String>,
    record_history: Option<bool>,
    document_state_delta: Option<serde_json::Value>,
    contents: Option<Vec<ink_engine::history::ResizedContent>>,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    let rec = record_history.unwrap_or(true);
    let doc_id_emit = doc_id.clone();
    let snap = tauri::async_runtime::spawn_blocking(move || {
        native_docs::resize_canvas(
            &doc_id,
            dimensions,
            offset_x.unwrap_or(0),
            offset_y.unwrap_or(0),
            scale_content.unwrap_or(false),
            bg_hex.as_deref().unwrap_or("#ffffff"),
            rec,
            document_state_delta,
            contents.unwrap_or_default(),
        )
    })
    .await
    .map_err(|e| format!("Resize canvas worker failed: {e}"))??;
    if rec {
        emit_doc_history(&app, &doc_id_emit, &snap.history);
    }
    Ok(snap)
}

#[tauri::command]
async fn native_engine_ingest_dirty_rect(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    let doc_id = header_str(&request, "x-doc-id")?;
    let layer_id = header_str(&request, "x-layer-id")?;
    let x: i32 = header_parse(&request, "x-x")?;
    let y: i32 = header_parse(&request, "x-y")?;
    let width: u32 = header_parse(&request, "x-width")?;
    let height: u32 = header_parse(&request, "x-height")?;
    let is_mask: bool = header_opt_parse::<u8>(&request, "x-is-mask").unwrap_or(0) != 0;
    let record_history: bool = header_opt_parse::<u8>(&request, "x-record-history").unwrap_or(1) != 0;
    let action_type =
        header_opt_str(&request, "x-action-type").unwrap_or_else(|| "raster".to_string());
    let label = header_opt_str(&request, "x-label").unwrap_or_else(|| "Edit Layer".to_string());
    let peer_id = header_opt_str(&request, "x-peer-id");
    let stroke_id = header_opt_str(&request, "x-stroke-id");
    let body = raw_body(&request)?.to_vec();

    let doc_id_for_emit = doc_id.clone();
    let (snap, collab) = tokio::task::spawn_blocking(move || {
        native_docs::ingest_dirty_rect(
            &doc_id,
            &layer_id,
            ink_engine::RectI32::new(x, y, width, height),
            &body,
            is_mask,
            record_history,
            &action_type,
            &label,
            peer_id,
            stroke_id,
        )
    })
    .await
    .map_err(|e| format!("Native dirty-rect ingest worker failed: {e}"))??;
    if record_history {
        emit_doc_history(&app, &doc_id_for_emit, &snap.history);
    }
    native_tools::emit_collab_local_pixels(&app, collab);
    Ok(snap)
}

#[tauri::command]
async fn native_engine_commit_text_layer(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    let body = raw_body(&request)?.to_vec();
    let (snap, collab) =
        tauri::async_runtime::spawn_blocking(move || native_docs::commit_text_layer(&body))
            .await
            .map_err(|e| format!("Text layer commit worker failed: {e}"))??;
    emit_doc_history(&app, &snap.id, &snap.history);
    native_tools::emit_collab_local_pixels(&app, collab);
    Ok(snap)
}

#[tauri::command]
async fn native_engine_rasterize_layer(
    app: tauri::AppHandle,
    doc_id: String,
    layer_id: String,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    let snap = tauri::async_runtime::spawn_blocking(move || {
        native_docs::rasterize_layer(&doc_id, &layer_id)
    })
    .await
    .map_err(|e| format!("Rasterize layer worker failed: {e}"))??;
    emit_doc_history(&app, &snap.id, &snap.history);
    Ok(snap)
}

#[tauri::command]
async fn native_engine_undo(
    app: tauri::AppHandle,
    doc_id: String,
) -> Result<native_docs::NativeHistoryMutationResult, String> {
    let res = tauri::async_runtime::spawn_blocking(move || native_docs::undo(&doc_id))
        .await
        .map_err(|e| format!("Undo worker failed: {e}"))??;
    native_tools::emit_history_selection(&app, &res);
    Ok(res)
}

#[tauri::command]
async fn native_engine_redo(
    app: tauri::AppHandle,
    doc_id: String,
) -> Result<native_docs::NativeHistoryMutationResult, String> {
    let res = tauri::async_runtime::spawn_blocking(move || native_docs::redo(&doc_id))
        .await
        .map_err(|e| format!("Redo worker failed: {e}"))??;
    native_tools::emit_history_selection(&app, &res);
    Ok(res)
}

#[tauri::command]
async fn native_engine_jump_history(
    app: tauri::AppHandle,
    doc_id: String,
    target_index: usize,
) -> Result<native_docs::NativeHistoryMutationResult, String> {
    let res = tauri::async_runtime::spawn_blocking(move || native_docs::jump_history(&doc_id, target_index))
        .await
        .map_err(|e| format!("Jump history worker failed: {e}"))??;
    native_tools::emit_history_selection(&app, &res);
    Ok(res)
}

#[tauri::command]
async fn native_engine_selective_undo(
    app: tauri::AppHandle,
    doc_id: String,
    peer_id: Option<String>,
    stroke_id: Option<String>,
) -> Result<native_docs::NativeHistoryMutationResult, String> {
    let res = tauri::async_runtime::spawn_blocking(move || {
        native_docs::selective_undo(&doc_id, peer_id.as_deref(), stroke_id.as_deref())
    })
    .await
    .map_err(|e| format!("Selective undo worker failed: {e}"))??;
    native_tools::emit_history_selection(&app, &res);
    Ok(res)
}

#[tauri::command]
async fn native_engine_selective_redo(
    app: tauri::AppHandle,
    doc_id: String,
    peer_id: Option<String>,
) -> Result<native_docs::NativeHistoryMutationResult, String> {
    let res = tauri::async_runtime::spawn_blocking(move || {
        native_docs::selective_redo(&doc_id, peer_id.as_deref())
    })
    .await
    .map_err(|e| format!("Selective redo worker failed: {e}"))??;
    native_tools::emit_history_selection(&app, &res);
    Ok(res)
}

#[tauri::command]
async fn native_engine_push_history_meta(
    app: tauri::AppHandle,
    doc_id: String,
    action_type: String,
    label: String,
    layer_id: Option<String>,
    document_state_delta: Option<serde_json::Value>,
    coalesce_key: Option<String>,
) -> Result<ink_engine::HistoryStateSnapshot, String> {
    let doc_id_emit = doc_id.clone();
    let history = tauri::async_runtime::spawn_blocking(move || {
        native_docs::push_history_meta(
            &doc_id,
            action_type,
            label,
            layer_id,
            document_state_delta,
            coalesce_key,
        )
    })
    .await
    .map_err(|e| format!("Push history meta worker failed: {e}"))??;
    emit_doc_history(&app, &doc_id_emit, &history);
    Ok(history)
}

#[tauri::command]
async fn native_engine_get_history(
    doc_id: String,
) -> Result<ink_engine::HistoryStateSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || native_docs::get_history(&doc_id))
        .await
        .map_err(|e| format!("Get history worker failed: {e}"))?
}

#[tauri::command]
async fn native_engine_reset_history(
    app: tauri::AppHandle,
    doc_id: String,
    label: Option<String>,
) -> Result<ink_engine::HistoryStateSnapshot, String> {
    let doc_id_emit = doc_id.clone();
    let history = tauri::async_runtime::spawn_blocking(move || {
        native_docs::reset_history(&doc_id, label)
    })
    .await
    .map_err(|e| format!("Reset history worker failed: {e}"))??;
    emit_doc_history(&app, &doc_id_emit, &history);
    Ok(history)
}

#[tauri::command]
async fn native_engine_get_memory_stats() -> Result<ink_engine::MemoryStats, String> {
    tauri::async_runtime::spawn_blocking(native_docs::get_memory_stats)
        .await
        .map_err(|e| format!("Get memory stats worker failed: {e}"))
}

#[tauri::command]
async fn native_engine_set_memory_budget(
    input: native_docs::NativeMemoryBudgetInput,
) -> Result<ink_engine::MemoryStats, String> {
    // Wait for background DX12 init to finish so the configured budget is applied directly to
    // the live engine instead of racing against startup initialization.
    native_engine::wait_for_init().await;
    tauri::async_runtime::spawn_blocking(move || native_docs::set_memory_budget(input))
        .await
        .map_err(|e| format!("Set memory budget worker failed: {e}"))?
}

#[tauri::command]
async fn native_engine_purge_memory() -> Result<native_docs::PurgeMemoryResult, String> {
    tauri::async_runtime::spawn_blocking(native_docs::purge_memory)
        .await
        .map_err(|e| format!("Purge memory worker failed: {e}"))?
}

#[tauri::command]
fn native_engine_request_thumbnails(
    app: tauri::AppHandle,
    doc_id: String,
    layer_ids: Option<Vec<String>>,
) {
    native_docs::spawn_thumbnail_generation(app, doc_id, layer_ids.unwrap_or_default());
}

#[tauri::command]
async fn native_engine_capture_timelapse_frame(
    app: tauri::AppHandle,
    doc_id: String,
    session_id: String,
    frame_index: u32,
    max_dim: Option<u32>,
    capture_area: Option<String>,
) -> Result<native_docs::NativeTimelapseCaptureResult, String> {
    native_docs::capture_timelapse_frame(
        &app,
        doc_id,
        session_id,
        frame_index,
        max_dim.unwrap_or(1920),
        capture_area,
    )
    .await
}

#[tauri::command]
async fn native_engine_recovery_checkpoint(
    app: tauri::AppHandle,
    doc_id: String,
    session_id: String,
    manifest_json: Option<String>,
) -> Result<native_docs::NativeRecoveryCheckpointResult, String> {
    native_docs::recovery_checkpoint_document(&app, doc_id, session_id, manifest_json).await
}

#[tauri::command]
async fn native_engine_recovery_restore(
    app: tauri::AppHandle,
    session_id: String,
    doc_id: String,
) -> Result<ink_engine::DocumentMetaSnapshot, String> {
    native_engine::wait_for_init().await;
    native_docs::recovery_restore_document(&app, session_id, doc_id).await
}

#[tauri::command]
async fn os_hotkeys_sync(
    window: tauri::WebviewWindow,
    bindings: Vec<os_hotkeys::NativeOsHotkeyBinding>,
    recording: bool,
    on_event: tauri::ipc::Channel<os_hotkeys::NativeOsHotkeyEvent>,
) -> Result<os_hotkeys::OsHotkeyStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        os_hotkeys::sync_os_hotkeys(&window, bindings, recording, on_event)
    })
    .await
    .map_err(|e| format!("OS hotkeys sync worker failed: {e}"))?
}

#[tauri::command]
fn os_hotkeys_stop() {
    os_hotkeys::stop_os_hotkeys();
}

#[tauri::command]
async fn get_system_hardware_info() -> Result<system_perf::SystemHardwareInfo, String> {
    tokio::task::spawn_blocking(system_perf::collect_system_hardware_info)
        .await
        .map_err(|e| format!("Failed to query system hardware info: {}", e))
}

/// Installed font family names for the Text tool.
#[tauri::command]
async fn list_system_fonts() -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(system_fonts::list_system_font_families)
        .await
        .map_err(|e| format!("Failed to list system fonts: {}", e))
}

/// Runs `work` with the folder of the fonts that the user added to the app.
async fn with_private_fonts<T: Send + 'static>(
    app: tauri::AppHandle,
    work: impl FnOnce(&Path) -> T + Send + 'static,
) -> Result<T, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("No folder for fonts: {e}"))?
        .join("fonts");
    tokio::task::spawn_blocking(move || work(&dir))
        .await
        .map_err(|e| format!("Font worker failed: {e}"))
}

#[tauri::command]
async fn private_fonts_list(app: tauri::AppHandle) -> Result<Vec<private_fonts::PrivateFont>, String> {
    with_private_fonts(app, |dir| private_fonts::list(dir, system_fonts::list_system_font_families)).await
}

/// Adds the font file in the request body.
#[tauri::command]
async fn private_fonts_add(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<private_fonts::AddResult, String> {
    let data = raw_body(&request)?.to_vec();
    with_private_fonts(app, move |dir| {
        private_fonts::add(dir, &data, system_fonts::list_system_font_families).into()
    })
    .await
}

/// Adds a font file that is on this computer, such as one of another program.
#[tauri::command]
async fn private_fonts_add_path(
    app: tauri::AppHandle,
    path: PathBuf,
) -> Result<private_fonts::AddResult, String> {
    with_private_fonts(app, move |dir| {
        private_fonts::add_path(dir, &path, system_fonts::list_system_font_families).into()
    })
    .await
}

#[tauri::command]
async fn private_fonts_read(
    app: tauri::AppHandle,
    id: String,
    index: usize,
) -> Result<tauri::ipc::Response, String> {
    with_private_fonts(app, move |dir| private_fonts::read(dir, &id, index))
        .await?
        .map(tauri::ipc::Response::new)
}

#[tauri::command]
async fn private_fonts_remove(app: tauri::AppHandle, id: String) -> Result<(), String> {
    with_private_fonts(app, move |dir| private_fonts::remove(dir, &id)).await?
}

#[tauri::command]
async fn get_scratch_disk_usage() -> Result<system_perf::ScratchDiskUsageReport, String> {
    tokio::task::spawn_blocking(system_perf::collect_scratch_disk_usage)
        .await
        .map_err(|e| format!("Failed to query scratch disk usage: {}", e))
}

#[tauri::command]
async fn apply_performance_config(
    config: system_perf::StartupPerformanceConfig,
) -> Result<system_perf::SystemHardwareInfo, String> {
    tokio::task::spawn_blocking(move || -> Result<system_perf::SystemHardwareInfo, String> {
        let validated_dir = system_perf::validate_custom_scratch_dir(&config.scratch_disk_path)?;
        let vram_budget_mb = config
            .vram_budget_mb
            .or_else(|| system_perf::load_startup_config().vram_budget_mb);
        let saved = system_perf::save_startup_config(system_perf::StartupPerformanceConfig {
            scratch_disk_path: validated_dir
                .as_ref()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default(),
            vram_budget_mb,
            ..config
        })?;

        scratch_disk::set_custom_scratch_dir(validated_dir);
        scratch_disk::set_scratch_compression_enabled(saved.scratch_disk_compression != "none");
        let _ = system_perf::set_cpu_worker_threads(saved.cpu_worker_threads)?;
        Ok(system_perf::collect_system_hardware_info())
    })
    .await
    .map_err(|e| format!("Failed to apply performance config: {}", e))?
}

#[tauri::command]
async fn purge_unused_scratch_files(active_session_ids: Vec<String>) -> Result<u64, String> {
    tokio::task::spawn_blocking(move || -> Result<u64, String> {
        // Must match `scratch_disk::get_scratch_root` naming (sanitize + FNV-1a suffix), otherwise
        // a session id with special characters maps to a different name and its LIVE directory
        // gets deleted. Legacy names are kept as well, and every directory a cached arena is
        // currently open in is protected regardless of naming.
        let mut active_sanitized: HashSet<String> = HashSet::new();
        for id in &active_session_ids {
            active_sanitized.insert(scratch_disk::scratch_session_dir_name(id));
            active_sanitized.insert(legacy_sanitize_id(id));
        }
        let live_dirs: HashSet<std::path::PathBuf> =
            scratch_disk::live_scratch_session_dirs().into_iter().collect();
        let mut freed: u64 = 0;

        for base in [
            scratch_disk::get_scratch_base_dir(),
            system_perf::get_undo_cache_base_dir(),
        ] {
            if !base.exists() {
                continue;
            }
            let Ok(entries) = std::fs::read_dir(&base) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_dir() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().to_string();
                if active_sanitized.contains(&name) || live_dirs.contains(&path) {
                    continue;
                }
                let bytes = system_perf::compute_dir_bytes(&path);
                if std::fs::remove_dir_all(&path).is_ok() {
                    freed = freed.saturating_add(bytes);
                }
            }
        }
        Ok(freed)
    })
    .await
    .map_err(|e| format!("Failed to purge unused scratch files: {}", e))?
}

const SPLASH_WINDOW_LABEL: &str = "splash";
const MAIN_WINDOW_LABEL: &str = "main";
const SPLASH_PROGRESS_EVENT: &str = "splash-progress";
const SPLASH_FADE_OUT_MS: u64 = 90;
const SPLASH_WATCHDOG_SECS: u64 = 25;

static SPLASH_PROGRESS_PCT: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);
static SPLASH_HANDOFF_STARTED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
static MAIN_WINDOW_REVEALED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SplashProgressPayload {
    progress: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    fade_out: bool,
}

fn emit_splash_progress(
    app: &tauri::AppHandle,
    progress: u8,
    label: Option<&str>,
    fade_out: bool,
) {
    use std::sync::atomic::Ordering;
    if MAIN_WINDOW_REVEALED.load(Ordering::Acquire) {
        return;
    }
    let clamped = progress.min(100);
    let prev = SPLASH_PROGRESS_PCT.fetch_max(clamped, Ordering::AcqRel);
    if clamped < prev && !fade_out {
        return;
    }
    if app.get_webview_window(SPLASH_WINDOW_LABEL).is_none() {
        return;
    }
    let _ = app.emit_to(
        SPLASH_WINDOW_LABEL,
        SPLASH_PROGRESS_EVENT,
        SplashProgressPayload {
            progress: clamped.max(prev),
            label: label.map(|s| s.to_string()),
            fade_out,
        },
    );
}

fn reveal_main_and_close_splash(app: &tauri::AppHandle) {
    use std::sync::atomic::Ordering;
    let already_revealed = MAIN_WINDOW_REVEALED.swap(true, Ordering::AcqRel);
    SPLASH_HANDOFF_STARTED.store(true, Ordering::Release);

    if !already_revealed {
        native_engine::log_engine_line("Splash handoff: revealing main window and closing splash");
    }

    if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        // Linux: `alwaysOnTop` does not hold on Wayland, so the splash goes first and the
        // main window never appears under (or flashes over) it.
        #[cfg(target_os = "linux")]
        close_splash_window(app);
        // TASK-196: Android windows have no minimize/maximize API.
        #[cfg(not(target_os = "android"))]
        let _ = main_window.unminimize();
        let _ = main_window.show();
        #[cfg(not(target_os = "android"))]
        if !already_revealed && !main_window.is_maximized().unwrap_or(false) {
            let _ = main_window.maximize();
        }
        #[cfg(not(target_os = "linux"))]
        if let Some(splash_window) = app.get_webview_window(SPLASH_WINDOW_LABEL) {
            let _ = splash_window.hide();
            let _ = splash_window.destroy();
        }
        let _ = main_window.set_focus();
        if !already_revealed {
            // Synchronize with the UI event loop so ShowWindow(SW_MAXIMIZE) has applied
            // before reading GetClientRect and re-syncing DX12 / DirectComposition.
            let _ = main_window.inner_size();
            native_engine::notify_window_shown();
            let _ = app.emit_to(
                MAIN_WINDOW_LABEL,
                native_engine::EVENT_VIEWPORT_INVALIDATED,
                (),
            );
            native_engine::log_engine_line("Splash handoff complete: main window active");
        } else {
            // Single-instance reopen / programmatic focus: synchronize the event loop and
            // re-assert WebView2 focus + WinTab context even when `main` was already revealed.
            let _ = main_window.inner_size();
            native_engine::notify_window_activated();
        }
    } else if let Some(splash_window) = app.get_webview_window(SPLASH_WINDOW_LABEL) {
        let _ = splash_window.hide();
        let _ = splash_window.destroy();
    }
}

#[cfg(target_os = "linux")]
fn close_splash_window(app: &tauri::AppHandle) {
    if let Some(splash_window) = app.get_webview_window(SPLASH_WINDOW_LABEL) {
        let _ = splash_window.hide();
        let _ = splash_window.destroy();
    }
}

async fn finish_splash_handoff(app: tauri::AppHandle, with_fade: bool) {
    use std::sync::atomic::Ordering;
    if SPLASH_HANDOFF_STARTED.swap(true, Ordering::AcqRel) {
        return;
    }
    if with_fade && app.get_webview_window(SPLASH_WINDOW_LABEL).is_some() {
        native_engine::log_engine_line("Splash handoff: showing main window behind splash fade");
        // Show & maximize the main window underneath the `alwaysOnTop` splash first so
        // WebView2 unthrottles and DX12 presents its first maximized frame during the fade!
        // (Not on Linux: there the splash fades alone and closes before `main` is shown.)
        #[cfg(not(any(target_os = "linux", target_os = "android")))]
        if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
            let _ = main_window.unminimize();
            let _ = main_window.show();
            if !main_window.is_maximized().unwrap_or(false) {
                let _ = main_window.maximize();
            }
            let _ = main_window.inner_size();
            native_engine::notify_window_shown();
        }
        emit_splash_progress(&app, 100, None, true);
        tokio::time::sleep(std::time::Duration::from_millis(SPLASH_FADE_OUT_MS)).await;
    }
    if !MAIN_WINDOW_REVEALED.load(Ordering::Acquire) {
        reveal_main_and_close_splash(&app);
    } else if let Some(splash_window) = app.get_webview_window(SPLASH_WINDOW_LABEL) {
        let _ = splash_window.hide();
        let _ = splash_window.destroy();
    }
}

#[tauri::command]
fn splash_report_progress(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    progress: u8,
    label: Option<String>,
) {
    if window.label() != MAIN_WINDOW_LABEL {
        return;
    }
    emit_splash_progress(&app, progress, label.as_deref(), false);
}

#[tauri::command]
async fn splash_app_ready(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    immediate: Option<bool>,
) {
    if window.label() != MAIN_WINDOW_LABEL {
        return;
    }
    let is_immediate = immediate.unwrap_or(false);
    if !is_immediate {
        // Ensure background DX12 / DirectComposition engine startup finished before revealing
        // `main` (skipped on ErrorBoundary immediate reveal so crash UI shows instantly).
        native_engine::wait_for_init().await;
    }
    finish_splash_handoff(app, !is_immediate).await;
}

fn focus_main_window(app: &tauri::AppHandle) {
    reveal_main_and_close_splash(app);
}

fn deliver_open_files(app: &tauri::AppHandle, paths: Vec<String>) {
    if let Some(to_emit) = file_open::enqueue_or_take_for_emit(paths) {
        let _ = app.emit(file_open::OPEN_FILES_EVENT, to_emit);
    }
}

fn deliver_deep_links(app: &tauri::AppHandle, urls: Vec<String>) {
    if let Some(to_emit) = deep_link::enqueue_or_take_for_emit(urls) {
        let _ = app.emit(deep_link::DEEP_LINK_EVENT, to_emit);
    }
}

fn install_crash_panic_hook() {
    static HOOK_INSTALLED: std::sync::Once = std::sync::Once::new();
    HOOK_INSTALLED.call_once(|| {
        let prev = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let thread_name = std::thread::current()
                .name()
                .unwrap_or("unnamed")
                .to_string();
            let payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
                (*s).to_string()
            } else if let Some(s) = info.payload().downcast_ref::<String>() {
                s.clone()
            } else {
                "non-string panic payload".to_string()
            };
            let location = info
                .location()
                .map(|loc| format!("{}:{}:{}", loc.file(), loc.line(), loc.column()))
                .unwrap_or_else(|| "unknown location".to_string());
            native_engine::log_engine_line(&format!(
                "PANIC on thread '{thread_name}' at {location}: {payload}"
            ));
            // A Rust panic is a bug in our code, not a graphics driver fault: don't let it send
            // the next launch to the CPU renderer. (Engine-thread panics are already caught and
            // fall back to the CPU renderer in-process.)
            gpu_guard::disarm();
            prev(info);
        }));
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    native_engine::mark_launch();
    install_crash_panic_hook();

    // Load persisted desktop performance settings BEFORE WebView2 initializes
    let startup_perf = system_perf::load_startup_config();
    if !startup_perf.scratch_disk_path.is_empty() {
        if let Ok(Some(valid_dir)) =
            system_perf::validate_custom_scratch_dir(&startup_perf.scratch_disk_path)
        {
            scratch_disk::set_custom_scratch_dir(Some(valid_dir));
        }
    }
    scratch_disk::set_scratch_compression_enabled(startup_perf.scratch_disk_compression != "none");
    if startup_perf.cpu_worker_threads > 0 {
        let _ = system_perf::set_cpu_worker_threads(startup_perf.cpu_worker_threads);
    }

    // Disable Windows 11 WebView2 Shell Handwriting / DirectInk overlay so stylus input on
    // sidebar text fields (e.g. layer rename) never draws ink strokes over the UI,
    // and apply user-configured GPU adapter / ANGLE backend flags.
    #[cfg(target_os = "windows")]
    {
        const HANDWRITING_DISABLE_FLAG: &str =
            "--disable-features=StylusHandwritingWin,StylusHandwriting,msAbydos,msAbydosHandwritingAttr,msAbydosGestureSupport";
        let mut merged = match std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") {
            Ok(existing) if !existing.trim().is_empty() => {
                if existing.contains("StylusHandwritingWin") {
                    existing
                } else {
                    format!("{} {}", existing, HANDWRITING_DISABLE_FLAG)
                }
            }
            _ => HANDWRITING_DISABLE_FLAG.to_string(),
        };
        for flag in system_perf::build_webview_perf_args(&startup_perf) {
            // A user-supplied --js-flags (env var) wins: Chromium keeps only the last one.
            let user_js_flags = flag.starts_with("--js-flags=") && merged.contains("--js-flags=");
            if !merged.contains(&flag) && !user_js_flags {
                merged.push(' ');
                merged.push_str(&flag);
            }
        }
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", merged);
        // Ensure WebView2 initializes with a transparent default background (ARGB 0x00000000)
        // so the DirectComposition DX12 canvas visual underneath is visible without white flashes.
        std::env::set_var("WEBVIEW2_DEFAULT_BACKGROUND_COLOR", "0");
    }

    let startup_crash_fallback = gpu_guard::check_startup_crash_fallback();
    // WebKitGTK reads its environment when the first web view is created: decide the
    // DMA-BUF renderer now, before the builder exists.
    #[cfg(target_os = "linux")]
    native_engine::prepare_linux_webkit_environment(startup_crash_fallback, &startup_perf.webkit_dmabuf);
    let startup_gpu_prefs =
        native_engine::gpu_prefs_from_startup_config(&startup_perf, startup_crash_fallback);
    let startup_vram_budget_bytes = system_perf::resolve_initial_vram_budget_bytes(&startup_perf);

    let builder = tauri::Builder::default();

    // Register single-instance FIRST so any second launch (e.g. double-clicking a `.ink` file
    // while Ink Studio is already open) forwards its arguments to the running instance and exits
    // immediately without spawning a second window or WebView2 process.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
        focus_main_window(app);
        let cwd_path = if cwd.trim().is_empty() {
            None
        } else {
            Some(PathBuf::from(&cwd))
        };
        let paths = file_open::extract_openable_file_paths(
            argv.iter().skip(1),
            cwd_path.as_deref(),
            register_allowed_path,
        );
        deliver_open_files(app, paths);

        let deep_links = deep_link::extract_deep_links(argv.iter().skip(1));
        deliver_deep_links(app, deep_links);
    }));

    // Plugins start in this order, before any window exists: past the single-instance check above,
    // this process is the one that stays.
    #[cfg(target_os = "windows")]
    let builder = builder.plugin(
        tauri::plugin::Builder::<tauri::Wry>::new("gpu-early-start")
            .setup(move |_, _| {
                native_engine::start_gpu_early(startup_gpu_prefs);
                Ok(())
            })
            .build(),
    );

    let app = builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            macos_menu::install_initial_macos_menu(app.handle());
            // Register the `inkstudio://` custom URL protocol for the current user on Windows
            // so Cloudflare Tunnel / LAN invite links can launch or focus Ink Studio directly.
            #[cfg(target_os = "windows")]
            if let Err(err) = deep_link::register_windows_url_protocol() {
                eprintln!("[deep_link] Failed to register inkstudio:// protocol: {}", err);
            }
            // Linux (AppImage / local builds): XDG handler via `xdg-mime`, off the startup path.
            #[cfg(target_os = "linux")]
            std::thread::spawn(|| {
                if let Err(err) = deep_link::register_linux_url_protocol() {
                    eprintln!("[deep_link] Failed to register inkstudio:// protocol: {}", err);
                }
            });

            // Hydrate persisted authorized file paths from previous sessions so Recent Projects
            // saved outside Documents/InkStudio can be reopened directly after app restarts.
            init_persisted_allowed_paths(app.handle());

            // Sounds of unsaved animations, for crash recovery
            if let Ok(dir) = app.path().app_local_data_dir() {
                if let Err(err) =
                    ink_engine::io::audio_sources::set_audio_cache_dir(dir.join("audio-cache"))
                {
                    eprintln!("[audio] Failed to prepare the audio cache: {}", err);
                }
            }

            // Register and queue any files or `inkstudio://` deep links passed on cold launch.
            let launch_args: Vec<String> = std::env::args_os()
                .skip(1)
                .map(|s| s.to_string_lossy().into_owned())
                .collect();
            let launch_cwd = std::env::current_dir().ok();
            let launch_paths = file_open::extract_openable_file_paths(
                &launch_args,
                launch_cwd.as_deref(),
                register_allowed_path,
            );
            let _ = file_open::enqueue_or_take_for_emit(launch_paths);

            let launch_deep_links = deep_link::extract_deep_links(&launch_args);
            let _ = deep_link::enqueue_or_take_for_emit(launch_deep_links);

            #[cfg(desktop)]
            {
                emit_splash_progress(
                    app.handle(),
                    20,
                    Some("Starting graphics engine..."),
                    false,
                );

                // Safety watchdog: never allow `main` to stay hidden if frontend startup stalls
                let watchdog_app = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(SPLASH_WATCHDOG_SECS)).await;
                    if !MAIN_WINDOW_REVEALED.load(std::sync::atomic::Ordering::Acquire) {
                        eprintln!(
                            "[splash] watchdog triggered after {}s — forcing main window visible",
                            SPLASH_WATCHDOG_SECS
                        );
                        SPLASH_HANDOFF_STARTED.store(true, std::sync::atomic::Ordering::Release);
                        reveal_main_and_close_splash(&watchdog_app);
                    }
                });

                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
                if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                    #[cfg(target_os = "windows")]
                    {
                        let on_engine_done_app = app.handle().clone();
                        if let Err(err) = native_engine::init_for_main_window(
                            app.handle().clone(),
                            &main_window,
                            startup_gpu_prefs,
                            startup_vram_budget_bytes,
                            move |engine_ok| {
                                emit_splash_progress(
                                    &on_engine_done_app,
                                    55,
                                    Some("Loading studio..."),
                                    false,
                                );
                                if engine_ok
                                    && MAIN_WINDOW_REVEALED
                                        .load(std::sync::atomic::Ordering::Acquire)
                                {
                                    native_engine::notify_window_shown();
                                    let _ = on_engine_done_app.emit_to(
                                        MAIN_WINDOW_LABEL,
                                        native_engine::EVENT_VIEWPORT_INVALIDATED,
                                        (),
                                    );
                                }
                            },
                        ) {
                            eprintln!("[native_engine] initialization failed (falling back): {err}");
                            emit_splash_progress(app.handle(), 55, Some("Loading studio..."), false);
                            // Still disable built-in browser accelerator keys if native engine failed
                            let _ = main_window.with_webview(|webview| {
                                use webview2_com::Microsoft::Web::WebView2::Win32::{
                                    ICoreWebView2Settings3, ICoreWebView2Settings5,
                                    ICoreWebView2Settings6,
                                };
                                use windows_core::Interface;
                                unsafe {
                                    if let Ok(core) = webview.controller().CoreWebView2() {
                                        if let Ok(settings) = core.Settings() {
                                            if let Ok(settings3) =
                                                settings.cast::<ICoreWebView2Settings3>()
                                            {
                                                let _ = settings3
                                                    .SetAreBrowserAcceleratorKeysEnabled(false);
                                            }
                                            if let Ok(settings5) =
                                                settings.cast::<ICoreWebView2Settings5>()
                                            {
                                                let _ = settings5.SetIsPinchZoomEnabled(false);
                                            }
                                            if let Ok(settings6) =
                                                settings.cast::<ICoreWebView2Settings6>()
                                            {
                                                let _ = settings6.SetIsSwipeNavigationEnabled(false);
                                            }
                                        }
                                    }
                                }
                            });
                        }
                    }
                    #[cfg(target_os = "linux")]
                    {
                        let on_engine_done_app = app.handle().clone();
                        if let Err(err) = native_engine::init_for_main_window(
                            app.handle().clone(),
                            &main_window,
                            startup_gpu_prefs,
                            startup_vram_budget_bytes,
                            move |engine_ok| {
                                emit_splash_progress(
                                    &on_engine_done_app,
                                    55,
                                    Some("Loading studio..."),
                                    false,
                                );
                                if engine_ok
                                    && MAIN_WINDOW_REVEALED
                                        .load(std::sync::atomic::Ordering::Acquire)
                                {
                                    native_engine::notify_window_shown();
                                    let _ = on_engine_done_app.emit_to(
                                        MAIN_WINDOW_LABEL,
                                        native_engine::EVENT_VIEWPORT_INVALIDATED,
                                        (),
                                    );
                                }
                            },
                        ) {
                            eprintln!("[native_engine] initialization failed (falling back): {err}");
                            emit_splash_progress(app.handle(), 55, Some("Loading studio..."), false);
                        }
                    }
                    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "android")))]
                    #[cfg(target_os = "macos")]
                    {
                        let on_engine_done_app = app.handle().clone();
                        if let Err(err) = native_engine::init_for_main_window(
                            app.handle().clone(),
                            &main_window,
                            startup_gpu_prefs,
                            startup_vram_budget_bytes,
                            move |engine_ok| {
                                emit_splash_progress(
                                    &on_engine_done_app,
                                    55,
                                    Some("Loading studio..."),
                                    false,
                                );
                                if engine_ok
                                    && MAIN_WINDOW_REVEALED
                                        .load(std::sync::atomic::Ordering::Acquire)
                                {
                                    native_engine::notify_window_shown();
                                    let _ = on_engine_done_app.emit_to(
                                        MAIN_WINDOW_LABEL,
                                        native_engine::EVENT_VIEWPORT_INVALIDATED,
                                        (),
                                    );
                                }
                            },
                        ) {
                            eprintln!("[native_engine] initialization failed (falling back): {err}");
                            emit_splash_progress(app.handle(), 55, Some("Loading studio..."), false);
                        }
                    }
                    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
                    {
                        native_engine::mark_init_finished();
                        emit_splash_progress(app.handle(), 55, Some("Loading studio..."), false);
                    }
                } else {
                    native_engine::mark_init_finished();
                }
            }

            // TASK-197: the block above is #[cfg(desktop)] (splash/updater),
            // which never runs on mobile. Android records its init params
            // here instead; android_host spawns on the stashed surface.
            #[cfg(target_os = "android")]
            {
                if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                    let on_engine_done_app = app.handle().clone();
                    if let Err(err) = native_engine::init_for_main_window(
                        app.handle().clone(),
                        &main_window,
                        startup_gpu_prefs,
                        startup_vram_budget_bytes,
                        move |engine_ok| {
                            if engine_ok {
                                native_engine::notify_window_shown();
                                let _ = on_engine_done_app.emit_to(
                                    MAIN_WINDOW_LABEL,
                                    native_engine::EVENT_VIEWPORT_INVALIDATED,
                                    (),
                                );
                            }
                        },
                    ) {
                        eprintln!("[native_engine] initialization failed (falling back): {err}");
                        native_engine::mark_init_finished();
                    }
                } else {
                    native_engine::mark_init_finished();
                }
            }
            Ok(())
        })
        .on_menu_event(|app, event| {
            #[cfg(target_os = "macos")]
            macos_menu::handle_macos_menu_event(app, event.id().as_ref());
            #[cfg(not(target_os = "macos"))]
            {
                let _ = (app, event);
            }
        })
        .on_window_event(|window, event| {
            // The canvas view under the web view is placed by hand, and the event monitor
            // cannot see releases that happen while another app has the focus.
            #[cfg(target_os = "macos")]
            if window.label() == MAIN_WINDOW_LABEL {
                match event {
                    tauri::WindowEvent::Resized(_) | tauri::WindowEvent::ScaleFactorChanged { .. } => {
                        native_engine::notify_window_resized();
                    }
                    tauri::WindowEvent::Focused(false) => native_engine::notify_window_deactivated(),
                    _ => {}
                }
            }
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                if !paths.is_empty() {
                    let dropped = paths.clone();
                    DROPPED_PATHS_IN_FLIGHT.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                    tauri::async_runtime::spawn_blocking(move || {
                        for p in dropped {
                            register_allowed_path(&p);
                        }
                        DROPPED_PATHS_IN_FLIGHT
                            .fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
                        // Wake every waiter after EACH batch: a waiter whose path this batch just
                        // authorized must not wait for unrelated in-flight drops to finish.
                        DROPPED_PATHS_NOTIFY.notify_waiters();
                    });
                }
            } else if let tauri::WindowEvent::Destroyed = event {
                if window.label() == MAIN_WINDOW_LABEL {
                    if let Some(splash_window) =
                        window.app_handle().get_webview_window(SPLASH_WINDOW_LABEL)
                    {
                        let _ = splash_window.destroy();
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            start_collab_server,
            stop_collab_server,
            get_collab_server_status,
            download_cloudflared,
            is_cloudflared_installed,
            get_os_username,
            get_local_lan_ip,
            delete_file_from_disk,
            read_file_from_disk,
            read_file_binary,
            write_allowed_file_binary,
            project_create,
            project_open,
            project_import_clip,
            project_import_cancel,
            project_set_layout,
            project_set_page_numbers,
            project_set_settings,
            project_combine_pages,
            project_split_spread,
            project_add_pages,
            project_duplicate_pages,
            project_remove_pages,
            project_reorder_pages,
            project_page_previews,
            project_export,
            project_export_cancel,
            take_pending_open_files,
            take_pending_deep_links,
            can_self_update,
            recovery_init_session,
            recovery_append_wal_entry,
            recovery_checkpoint,
            recovery_close_session,
            recovery_check_crashed_sessions,
            recovery_load_session_data,
            timelapse_save_meta,
            timelapse_load_session,
            timelapse_list_sessions,
            timelapse_write_frame,
            timelapse_write_frames_batch,
            timelapse_list_frames,
            timelapse_read_frame,
            timelapse_clear,
            timelapse_check_ffmpeg,
            timelapse_export_ffmpeg,
            timelapse_export_ffmpeg_with_dialog,
            timelapse_capture_app_window,
            native_pick_open_path,
            native_pick_save_path,
            native_save_file_with_dialog,
            parse_sut_sqlite,
            parse_sutg_sqlite,
            csp_import::csp_import_choose,
            csp_import::csp_import_scan,
            csp_import::csp_import_scan_fonts,
            csp_import::csp_import_read_file,
            csp_import::csp_import_read_group,
            native_flate_compress,
            native_flate_decompress,
            tablet_start_input,
            tablet_stop_input,
            tablet_get_status,
            native_engine_push_pen_samples,
            native_engine_push_touch_samples,
            native_engine_is_active,
            native_engine_get_status,
            native_engine_retry_gpu,
            native_engine_set_stylus_only,
            native_engine_is_stroke_active,
            native_engine_set_viewport,
            native_engine_set_occluded_rects,
            native_engine_set_document,
            native_engine_set_appearance,
            native_engine_set_display_config,
            native_engine_invalidate_compositor_cache,
            native_engine_flush_gpu_pool,
            native_engine_flatten_document,
            native_engine_render_navigator_preview,
            native_engine_set_camera,
            native_engine_set_cursor,
            native_engine_set_cursor_shape,
            native_engine_set_brush,
            native_engine_set_full_brush,
            native_engine_clean_dirty_brush,
            native_engine_set_mask_mode,
            native_engine_render_brush_preview,
            native_engine_render_scratchpad_preview,
            native_engine_set_pressure_curve,
            native_engine_set_rulers,
            native_flush_active_stroke,
            native_set_symmetry_ruler,
            native_set_stabilizer_mode,
            native_set_cursor_pro_options,
            native_engine_upload_brush_texture,
            native_engine_register_tone_texture,
            native_engine_has_tone_texture,
            native_audio_source_put,
            native_audio_source_get,
            native_engine_render_tone_swatch,
            native_engine_set_policy,
            native_engine_set_collab_points_enabled,
            native_engine_clear_canvas,
            native_engine_get_diagnostics,
            native_engine_create_document,
            native_engine_set_canvas_texture,
            native_engine_open_file,
            native_engine_open_file_bytes,
            native_engine_save_ink,
            native_engine_save_clip,
            native_engine_save_ink_incremental,
            native_prepare_incremental_save_path,
            native_engine_save_ink_with_dialog,
            native_engine_switch_document,
            native_engine_close_document,
            native_engine_get_document_state,
            native_engine_set_active_layer,
            native_engine_sync_document_meta,
            native_engine_add_layer,
            native_engine_delete_layer,
            native_engine_duplicate_layer,
            native_engine_reorder_layers,
            native_engine_update_layer,
            native_engine_sync_layers,
            native_engine_clear_layer,
            native_engine_set_background_color,
            native_engine_merge_down,
            native_engine_merge_folder,
            native_engine_merge_layers,
            native_engine_merge_visible_to_new_layer,
            native_engine_add_mask,
            native_engine_remove_mask,
            native_engine_resize_canvas,
            native_engine_ingest_dirty_rect,
            native_engine_commit_text_layer,
            native_engine_rasterize_layer,
            native_engine_undo,
            native_engine_redo,
            native_engine_jump_history,
            native_engine_selective_undo,
            native_engine_selective_redo,
            native_engine_push_history_meta,
            native_engine_get_history,
            native_engine_reset_history,
            native_engine_get_memory_stats,
            native_engine_set_memory_budget,
            native_engine_purge_memory,
            native_engine_request_thumbnails,
            native_engine_capture_timelapse_frame,
            native_engine_recovery_checkpoint,
            native_engine_recovery_restore,
            native_tools::native_select_rect,
            native_tools::native_select_lasso,
            native_tools::native_select_magic_wand,
            native_tools::native_select_layer_alpha,
            native_tools::native_select_all,
            native_tools::native_deselect,
            native_tools::native_selection_invert,
            native_tools::native_selection_expand,
            native_tools::native_selection_feather,
            native_tools::native_selection_clear_pixels,
            native_tools::native_selection_clear_outside,
            native_tools::native_selection_fill_color,
            native_tools::native_selection_copy,
            native_tools::native_selection_cut,
            native_tools::native_selection_paste,
            native_tools::native_selection_move_to_new_layer,
            native_tools::native_selection_lift_floating,
            native_tools::native_selection_move_floating,
            native_tools::native_selection_commit_floating,
            native_tools::native_selection_get_state,
            native_tools::native_liquify_begin,
            native_tools::native_liquify_step_gpu,
            native_tools::native_liquify_commit,
            native_tools::native_liquify_cancel,
            native_tools::native_flood_fill_doc,
            native_tools::native_lasso_fill_doc,
            native_tools::native_enclose_fill_doc,
            native_tools::native_paint_unfilled_doc,
            native_tools::native_easy_fill_doc,
            native_tools::native_easy_fill_preview,
            native_tools::native_pick_color,
            native_tools::native_transform_begin,
            native_tools::native_transform_update,
            native_tools::native_transform_switch_mode,
            native_tools::native_transform_commit,
            native_tools::native_transform_cancel,
            native_tools::native_retouch_step,
            native_tools::native_retouch_commit,
            native_tools::native_retouch_cancel,
            native_tools::native_gradient_preview,
            native_tools::native_gradient_commit,
            native_tools::native_shape_preview,
            native_tools::native_shape_commit,
            native_tools::native_recognize_quick_shape,
            native_tools::native_clear_tool_preview,
            native_tools::native_image_op_preview,
            native_tools::native_image_op_apply,
            native_tools::native_layer_histogram,
            native_tools::native_rasterize_vector_layer,
            native_tools::native_rasterize_bezier,
            native_tools::native_engine_vector_begin,
            native_tools::native_engine_vector_push_points,
            native_tools::native_engine_vector_end,
            native_tools::native_engine_vector_cancel,
            native_tools::native_engine_vector_promote_pending,
            native_tools::native_engine_vector_add_strokes,
            native_tools::native_engine_vector_patch,
            native_tools::native_engine_vector_transform,
            native_tools::native_engine_vector_update_geometry,
            native_tools::native_engine_vector_delete,
            native_tools::native_engine_vector_reorder,
            native_tools::native_engine_vector_undo,
            native_tools::native_engine_vector_redo,
            native_tools::native_engine_vector_get_summary,
            native_tools::native_engine_vector_get_stroke,
            native_tools::native_engine_vector_hit_test,
            native_tools::native_engine_vector_export_layer,
            native_tools::native_collab_remote_stroke_start,
            native_tools::native_collab_remote_stroke_chunk,
            native_tools::native_collab_remote_stroke_finish,
            native_tools::native_collab_remote_stroke_dispose,
            native_tools::native_collab_remote_peer_dispose,
            native_tools::native_collab_remote_layer_dispose,
            native_tools::native_collab_remote_drafts_clear,
            native_tools::native_collab_encode_tiles,
            native_tools::native_collab_shadow,
            native_tools::native_collab_apply_tile_delta,
            native_tools::native_collab_apply_tile_deltas,
            native_tools::native_collab_encode_mask,
            native_tools::native_collab_apply_mask,
            native_tools::native_collab_checksum,
            native_tools::native_collab_state_checksum,
            native_tools::native_engine_export_image,
            native_engine_export_image_to_path,
            native_tools::native_engine_import_image_layer,
            native_tools::native_engine_read_layer_rgba,
            native_tools::native_engine_layer_content_bounds,
            native_tools::native_engine_painted_layers,
            native_tools::native_engine_render_prores_frame,
            native_tools::native_engine_read_layer_mask_rgba,
            os_hotkeys_sync,
            os_hotkeys_stop,
            get_system_hardware_info,
            list_system_fonts,
            private_fonts_list,
            private_fonts_add,
            private_fonts_add_path,
            private_fonts_read,
            private_fonts_remove,
            get_scratch_disk_usage,
            apply_performance_config,
            purge_unused_scratch_files,
            splash_report_progress,
            splash_app_ready,
            macos_menu::sync_macos_menu
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let tauri::RunEvent::Opened { urls } = &event {
            let url_strings: Vec<String> = urls.iter().map(|u| u.as_str().to_string()).collect();
            let paths = file_open::extract_openable_file_paths(
                &url_strings,
                None,
                register_allowed_path,
            );
            let deep_links = deep_link::extract_deep_links(&url_strings);
            focus_main_window(app_handle);
            deliver_open_files(app_handle, paths);
            deliver_deep_links(app_handle, deep_links);
        }
        let _ = app_handle;
        if let tauri::RunEvent::Exit = event {
            os_hotkeys::stop_os_hotkeys();
            tablet_input::stop_tablet_input();
            native_engine::shutdown();
            server::shutdown_sync();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_path_authorization_blocks_arbitrary_and_traversal() {
        let base = std::env::temp_dir().join(format!(
            "inkstudio_path_auth_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let allowed_dir = base.join("allowed");
        let outside_dir = base.join("outside");
        std::fs::create_dir_all(&allowed_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        let inside_file = allowed_dir.join("art.ink");
        let outside_file = outside_dir.join("secret.png");
        std::fs::write(&inside_file, b"ok").unwrap();
        std::fs::write(&outside_file, b"secret").unwrap();

        let canon_allowed = std::fs::canonicalize(&allowed_dir).unwrap();
        let allowed_dirs = vec![canon_allowed];

        // Allowed directory file passes
        assert!(validate_read_path(inside_file.to_str().unwrap(), &allowed_dirs)
            .await
            .is_ok());

        // Outside file blocked for read & delete
        assert!(validate_read_path(outside_file.to_str().unwrap(), &allowed_dirs)
            .await
            .is_err());
        assert!(validate_delete_path(outside_file.to_str().unwrap(), &allowed_dirs)
            .await
            .is_err());

        // Traversal out of allowed_dir blocked
        let traversal = allowed_dir.join("..").join("outside").join("secret.png");
        assert!(validate_read_path(traversal.to_str().unwrap(), &allowed_dirs)
            .await
            .is_err());

        // Explicit registry grant allows outside file, unregister revokes it
        register_allowed_path(&outside_file);
        assert!(validate_read_path(outside_file.to_str().unwrap(), &allowed_dirs)
            .await
            .is_ok());
        let canon_outside = std::fs::canonicalize(&outside_file).unwrap();
        unregister_allowed_path(&canon_outside);
        assert!(validate_read_path(outside_file.to_str().unwrap(), &allowed_dirs)
            .await
            .is_err());

        // Non-existent file outside allowed dir returns Access Denied (no existence oracle)
        let missing_outside = outside_dir.join("missing.ink");
        assert!(validate_delete_path(missing_outside.to_str().unwrap(), &allowed_dirs)
            .await
            .is_err());

        // Non-existent file inside allowed dir returns Ok(None)
        let missing_inside = allowed_dir.join("missing.ink");
        assert_eq!(
            validate_delete_path(missing_inside.to_str().unwrap(), &allowed_dirs)
                .await
                .unwrap(),
            None
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn test_write_path_authorization_requires_explicit_grant_and_allowed_ext() {
        let base = std::env::temp_dir().join(format!(
            "inkstudio_write_auth_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let outside_dir = base.join("outside");
        std::fs::create_dir_all(&outside_dir).unwrap();

        let new_ink = outside_dir.join("FreshArt.ink");
        let bad_ext = outside_dir.join("evil.exe");
        let allowed_dirs: Vec<PathBuf> = Vec::new();

        // Unauthorized new file outside allowed dirs is rejected
        assert!(validate_write_path(new_ink.to_str().unwrap(), &allowed_dirs)
            .await
            .is_err());

        // Granting via dialog pick authorizes writing this specific new .ink path
        register_allowed_write_path(&new_ink);
        assert!(validate_write_path(new_ink.to_str().unwrap(), &allowed_dirs)
            .await
            .is_ok());

        // Disallowed extensions can never be granted or written
        register_allowed_write_path(&bad_ext);
        assert!(validate_write_path(bad_ext.to_str().unwrap(), &allowed_dirs)
            .await
            .is_err());

        if let Ok(resolved) = resolve_canonical_target_path(&new_ink, DIRECT_SAVE_ALLOWED_EXTS) {
            unregister_allowed_path(&resolved);
        }
        assert!(validate_write_path(new_ink.to_str().unwrap(), &allowed_dirs)
            .await
            .is_err());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn test_persisted_allowed_paths_roundtrip_and_restart_recovery() {
        let base = std::env::temp_dir().join(format!(
            "inkstudio_persisted_auth_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let art_dir = base.join("UserArt");
        let store_dir = base.join("AppData");
        std::fs::create_dir_all(&art_dir).unwrap();
        std::fs::create_dir_all(&store_dir).unwrap();

        let ink_file = art_dir.join("Illustration 4K.ink");
        let psd_file = art_dir.join("Cover.psd");
        let evil_file = art_dir.join("payload.exe");
        let missing_file = art_dir.join("Deleted.ink");
        std::fs::write(&ink_file, b"INK2").unwrap();
        std::fs::write(&psd_file, b"8BPS").unwrap();
        std::fs::write(&evil_file, b"MZ").unwrap();

        let store_path = store_dir.join("authorized_paths.json");

        // Save mixed paths (including disallowed ext and missing file) to persisted store
        save_persisted_allowed_paths_to(
            &store_path,
            &[
                ink_file.clone(),
                evil_file.clone(),
                missing_file.clone(),
                psd_file.clone(),
            ],
        )
        .unwrap();

        // Reloading filters out disallowed extensions and missing files, keeping canonical valid paths
        let loaded = load_persisted_allowed_paths_from(&store_path);
        let canon_ink = std::fs::canonicalize(&ink_file).unwrap();
        let canon_psd = std::fs::canonicalize(&psd_file).unwrap();
        assert_eq!(loaded, vec![canon_ink.clone(), canon_psd.clone()]);

        // Simulate restart hydration into ALLOWED_PATHS: both read and direct overwrite succeed
        let allowed_dirs: Vec<PathBuf> = Vec::new();
        assert!(validate_read_path(ink_file.to_str().unwrap(), &allowed_dirs)
            .await
            .is_err());

        {
            let mut guard = ALLOWED_PATHS.write().unwrap();
            for p in &loaded {
                guard.insert(p.clone());
            }
        }

        assert!(validate_read_path(ink_file.to_str().unwrap(), &allowed_dirs)
            .await
            .is_ok());
        assert!(validate_write_path(ink_file.to_str().unwrap(), &allowed_dirs)
            .await
            .is_ok());
        assert!(validate_read_path(psd_file.to_str().unwrap(), &allowed_dirs)
            .await
            .is_ok());

        // Cleanup global state
        unregister_allowed_path(&canon_ink);
        unregister_allowed_path(&canon_psd);
        assert!(validate_read_path(ink_file.to_str().unwrap(), &allowed_dirs)
            .await
            .is_err());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn test_incremental_stem_parsing_and_collision_skipping() {
        assert_eq!(
            parse_incremental_stem_parts("Hero"),
            ("Hero".to_string(), "_".to_string(), String::new(), 0, 3)
        );
        assert_eq!(
            parse_incremental_stem_parts("Hero_001"),
            ("Hero".to_string(), "_".to_string(), String::new(), 1, 3)
        );
        assert_eq!(
            parse_incremental_stem_parts("Hero_v02"),
            ("Hero".to_string(), "_".to_string(), "v".to_string(), 2, 2)
        );
        assert_eq!(
            parse_incremental_stem_parts("Chapter 1.2"),
            ("Chapter 1.2".to_string(), "_".to_string(), String::new(), 0, 3)
        );

        let base = std::env::temp_dir().join(format!(
            "inkstudio_inc_save_test_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&base).unwrap();
        let src = base.join("Hero.ink");
        std::fs::write(&src, b"INK2").unwrap();
        std::fs::write(base.join("Hero_001.ink"), b"INK2").unwrap();
        std::fs::write(base.join("Hero_002.ink"), b"INK2").unwrap();

        let (resolved, file_name, ext) =
            resolve_next_incremental_sibling_path(&src, Some(".ink")).unwrap();
        assert_eq!(file_name, "Hero_003.ink");
        assert_eq!(ext, ".ink");
        assert_eq!(resolved.file_name().unwrap(), "Hero_003.ink");

        // Legacy .sora promotes to .ink
        let sora = base.join("Legacy_v04.sora");
        std::fs::write(&sora, b"SORA").unwrap();
        let (_resolved2, file_name2, ext2) =
            resolve_next_incremental_sibling_path(&sora, None).unwrap();
        assert_eq!(file_name2, "Legacy_v05.ink");
        assert_eq!(ext2, ".ink");

        let _ = std::fs::remove_dir_all(&base);
    }
}
