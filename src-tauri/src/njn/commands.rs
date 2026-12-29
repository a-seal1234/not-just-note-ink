//! [NJN] Seam #4 — NJN-specific `#[tauri::command]` bodies.
//!
//! The vector-stroke commands (`native_engine_vector_*`) already live in
//! `crate::native_tools`; this module holds the remaining direct NJN commands
//! that were previously inline in `lib.rs`.

/// TASK-198: React Settings `Stylus-only drawing` switch → Android host flag
/// (default true on Android). No-op on desktop (finger drawing is a
/// WebView/React concern there, and the setting only renders on Android).
#[tauri::command]
pub fn native_engine_set_stylus_only(enabled: bool) {
    #[cfg(target_os = "android")]
    crate::native_engine::set_stylus_only(enabled);
    #[cfg(not(target_os = "android"))]
    let _ = enabled;
}
