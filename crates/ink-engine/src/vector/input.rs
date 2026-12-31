//! Raw pointer input, active tool style, and lightweight UI query DTOs
//! for the Rust-first Vector Layer runtime (Phase 2).

use super::stroke::{
    Bounds, BrushOverrides, TempId, VecNum, VectorCapStyle, VectorCurveType, VectorJoinStyle,
    VectorKnot, VectorStroke, VectorTool,
};
use crate::stroke::{CspTaperSettings, StabilizerMode};
use serde::{Deserialize, Serialize};

/// Single raw pointer sample sent from JS/Android to Rust.
/// `screen_x` and `screen_y` are **canvas-local CSS pixels**:
///   `clientX - canvasRect.left`, `clientY - canvasRect.top`
/// Rust converts them to `f64` document coordinates using the active camera.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawPointerSample {
    pub screen_x: f64,
    pub screen_y: f64,
    #[serde(default)]
    pub pressure: f32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tilt_x: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tilt_y: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub twist: Option<f32>,
    #[serde(default)]
    pub timestamp_ms: f64,
}

/// Active vector tool & stroke styling supplied on `VectorStrokeBegin`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveVectorToolStyle {
    #[serde(default)]
    pub tool: VectorTool,
    #[serde(default)]
    pub curve_type: VectorCurveType,
    #[serde(default)]
    pub color: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fill_color: Option<String>,
    #[serde(default)]
    pub base_width: f32,
    #[serde(default = "default_one")]
    pub opacity: f32,
    #[serde(default)]
    pub cap_style: VectorCapStyle,
    #[serde(default)]
    pub join_style: VectorJoinStyle,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub miter_limit: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brush_id: Option<String>,
    /// Phase C: content hash of the active brush snapshot (see `content_store.rs`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brush_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asset_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_mask_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brush_overrides: Option<BrushOverrides>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<u64>,
    #[serde(default)]
    pub stabilization: f32,
    // --- NativeStrokePipeline configuration (all optional for backward compat) ---
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_pressure: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_size_factor: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pressure_curve_gamma: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pressure_smoothing: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pressure_input_min: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pressure_input_max: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ignore_global_pressure_curve: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub smoothing: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sharp_corners: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub post_correction: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stabilizer_mode: Option<StabilizerMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pull_string_radius: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enable_flick_taper: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub natural_pressure_tips: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub taper: Option<CspTaperSettings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub simplify_tolerance: Option<f64>,
    /// Camera zoom at draw time; when absent Rust falls back to the live camera zoom.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zoom: Option<f32>,
    /// D2.2: when true, `base_width` is specified in screen px and must be normalized
    /// to canvas space via `resolve_canvas_space_base_width` before storage.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brush_size_specified_by_screen: Option<bool>,
    /// D2.2: raw screen-space brush size (px) when `brush_size_specified_by_screen` is true.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_screen_size: Option<f32>,
}

const fn default_one() -> f32 {
    1.0
}

/// In-flight vector stroke held in `EngineCore` between `Begin` and `End`/`Cancel`.
#[derive(Debug, Clone)]
pub struct InFlightVectorStroke {
    pub doc_id: String,
    pub layer_id: String,
    pub temp_id: TempId,
    pub style: ActiveVectorToolStyle,
    pub knots: Vec<VectorKnot>,
    /// Tracks strokes hard-deleted during an active `VectorTool::Eraser` drag.
    pub erased_vec_nums: Vec<VecNum>,
}

/// Lightweight per-stroke metadata returned to UI (Vector Object View / Selection).
/// Intentionally omits `knots` to keep IPC/WASM payloads tiny.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorStrokeSummaryItem {
    pub vec_num: VecNum,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    pub visible: bool,
    pub locked: bool,
    pub tool: VectorTool,
    pub color: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fill_color: Option<String>,
    pub base_width: f32,
    pub opacity: f32,
    pub closed: bool,
    pub bounds: Bounds,
    pub rev: u64,
}

/// Lightweight per-layer summary returned by `native_engine_vector_get_summary`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorLayerSummary {
    pub next_vec_num: VecNum,
    pub order: Vec<VecNum>,
    pub items: Vec<VectorStrokeSummaryItem>,
    pub can_undo: bool,
    pub can_redo: bool,
}

/// Result returned when `VectorStrokeEnd` finishes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorStrokeEndResult {
    pub temp_id: TempId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vec_num: Option<VecNum>,
    pub pending: bool,
    pub bounds: Bounds,
    pub rev: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub erased_vec_nums: Vec<VecNum>,
    /// Finalized geometry (Rust single source of truth): attached on pen-up when a
    /// stroke was actually committed/pending. `None` while dragging or for taps.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stroke: Option<VectorStroke>,
}
