//! Developer tool: writes the binary that `parse_sut_sqlite` / `parse_sutg_sqlite` send to the web
//! side, so the real TypeScript importer can run outside the app (see `tools/brush-sheet`).
//!
//!     cargo run -p ink-studio --example sutg_wire -- <BRUSHES.sut|.sutg> <OUT.bin>

use std::path::PathBuf;
use tauri_app_lib::clip_parser::{extract_sut_sqlite_binary, extract_sutg_sqlite_binary};

fn main() -> Result<(), String> {
    let args: Vec<PathBuf> = std::env::args_os().skip(1).map(PathBuf::from).collect();
    let [input, output] = args.as_slice() else {
        return Err("Usage: sutg_wire <BRUSHES.sut|.sutg> <OUT.bin>".to_string());
    };
    let bytes = std::fs::read(input).map_err(|e| format!("{}: {e}", input.display()))?;
    let single = input
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("sut"));
    let wire = if single {
        extract_sut_sqlite_binary(&bytes)?
    } else {
        extract_sutg_sqlite_binary(&bytes)?
    };
    std::fs::write(output, wire).map_err(|e| format!("{}: {e}", output.display()))
}
