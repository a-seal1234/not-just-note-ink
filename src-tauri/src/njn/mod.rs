//! [NJN] Seam #4 — NJN-specific Tauri command consolidation.
//!
//! Command bodies live here; registration stays in `lib.rs`'s
//! `tauri::generate_handler![...]` (no plugin rename of frontend `invoke` calls).

pub mod commands;
