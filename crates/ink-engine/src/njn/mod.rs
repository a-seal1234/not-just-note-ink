//! [NJN] Seam modules — NJN-specific engine extensions.
//!
//! Declared as a child of `crate::engine` via `#[path]` in `engine.rs` so the
//! handler impl can reach `EngineCore`'s private fields without widening
//! their visibility. Files live here (`src/njn/`) to keep fork additions out
//! of upstream module files.

pub mod command;
pub(crate) mod handler;
// [NJN] Seam #5: WASM single-thread spawn/drain runtime.
#[cfg(target_arch = "wasm32")]
pub mod wasm_runtime;
