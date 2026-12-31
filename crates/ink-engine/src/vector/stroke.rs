//! Typed vector knot & stroke schema v2 (Rust source of truth).

use serde::{Deserialize, Serialize};

/// Monotonic, never-reused stroke identifier assigned by the Host.
/// `u64` matches `rev` and `layer_version` across `ink-engine` (exact in JS up to 2^53 - 1).
pub type VecNum = u64;

/// Transient client-side id while waiting for the Host to assign a `VecNum`.
pub type TempId = String;

/// Identifier for grouping / hierarchy (`parent_id`).
pub type VectorNodeId = String;

#[inline]
pub const fn identity_transform() -> [f64; 6] {
    [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]
}

#[inline]
const fn default_true() -> bool {
    true
}

#[inline]
const fn default_one_f32() -> f32 {
    1.0
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Point2D {
    pub x: f64,
    pub y: f64,
}

/// World-space axis-aligned bounding box (always stored AFTER applying `transform`).
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bounds {
    pub min_x: f64,
    pub min_y: f64,
    pub max_x: f64,
    pub max_y: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BezierHandleType {
    #[default]
    Corner,
    Smooth,
    Symmetric,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VectorTool {
    #[default]
    Brush,
    Pencil,
    Eraser,
    Pen,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VectorCurveType {
    #[default]
    CatmullRom,
    Bezier,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VectorCapStyle {
    #[default]
    Round,
    Butt,
    Square,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VectorJoinStyle {
    #[default]
    Round,
    Miter,
}

/// Per-stroke overrides on top of the referenced `brush_id` preset.
/// Kept open-ended (`extra`) so Phase 3 SVG brush tip fields won't break v2 schema.
///
/// Phase B: for non-baked strokes (`baked_widths == false`) the stroke carries the full
/// width dynamics here so width can be re-evaluated at any time without baking it over
/// `knot.width`. All fields are optional so legacy strokes keep their baked widths.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrushOverrides {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hardness: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spacing: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub taper_start: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub taper_end: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pressure_min: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pressure_max: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stabilization: Option<f32>,

    // --- Phase B: width dynamics captured on the stroke (used when `baked_widths == false`) ---
    /// CSP Starting/Ending taper settings applied to width at evaluation time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub taper: Option<crate::stroke::CspTaperSettings>,
    /// Whether raw stylus pressure modulates width (default `true`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_pressure: Option<bool>,
    /// Minimum size factor at zero pressure (`0..=1`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_size_factor: Option<f32>,
    /// Pressure gamma sensitivity.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pressure_curve_gamma: Option<f32>,
    /// Per-pen light-pressure activation threshold / deadzone (`0..=0.95`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pressure_input_min: Option<f32>,
    /// Per-pen full-pressure saturation ceiling (`0.05..=1.0`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pressure_input_max: Option<f32>,
    /// Per-pen pressure curve control points `[[x, y], ...]`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pressure_curve: Option<Vec<[f32; 2]>>,
    /// When `true`, bypass the global pressure curve and use the pen's own sensitivity.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ignore_global_pressure_curve: Option<bool>,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra: Option<serde_json::Value>,
}

/// Single control/sample point along a vector stroke.
/// Optional `velocity` (doc px/ms) is computed pre-RDP from the original stroke samples and
/// persisted for cusp/sharp-corner heuristics; consumers may also derive it from `timestamp`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorKnot {
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub pressure: f32,
    #[serde(default)]
    pub width: f32,
    #[serde(default)]
    pub timestamp: f64,

    // Optional stylus / curve fields
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub angle: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handle_in: Option<Point2D>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handle_out: Option<Point2D>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handle_type: Option<BezierHandleType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tilt_x: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tilt_y: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub twist: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub velocity: Option<f32>,
}

/// Schema v2 typed vector stroke. Uses hard-delete (snapshot lives in `VectorOp::Delete`)
/// rather than a soft-delete flag.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorStroke {
    // --- Identity & hierarchy ---
    /// Assigned by Host; `0` means unassigned (e.g. while in `pending_strokes`).
    #[serde(default)]
    pub vec_num: VecNum,
    #[serde(default)]
    pub layer_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<VectorNodeId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default = "default_true")]
    pub visible: bool,
    #[serde(default)]
    pub locked: bool,

    // --- Style & brush ---
    #[serde(default)]
    pub tool: VectorTool,
    #[serde(default)]
    pub curve_type: VectorCurveType,
    #[serde(default)]
    pub closed: bool,
    #[serde(default)]
    pub color: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fill_color: Option<String>,
    #[serde(default)]
    pub base_width: f32,
    #[serde(default = "default_one_f32")]
    pub opacity: f32,
    #[serde(default)]
    pub cap_style: VectorCapStyle,
    #[serde(default)]
    pub join_style: VectorJoinStyle,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub miter_limit: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brush_id: Option<String>,
    /// Phase C: content hash of the brush snapshot stored in `.ink` `brushes.json`
    /// (canonical SHA-256 of the `FullBrushConfig`). Lets decoupled-taper strokes render
    /// identically on another machine without the original preset library.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brush_hash: Option<String>,
    /// Phase C: content hash of a referenced binary asset in `assets/<sha256>.bin`
    /// (custom brush tip, paper grain, pasted image).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asset_hash: Option<String>,
    /// Phase C: content hash of a write-time `SparseSelectionMask` snapshot in
    /// `masks/<sha256>.bin`. This is the mask that clipped/bounded the stroke at write
    /// time (`alpha_lock` / active selection), kept distinct from compositor-time
    /// `clipped` / `layer_mask` flags that are evaluated during rendering.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_mask_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brush_overrides: Option<BrushOverrides>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<u64>,
    /// Camera zoom captured when the stroke was drawn (for screen-space heuristics).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draw_zoom: Option<f32>,
    /// When `true` (legacy / Pen Tool / SVG import), per-knot `knot.width` is authoritative.
    /// When `false` (new stylus strokes), width is derived non-destructively from raw
    /// `knot.pressure` + `brush_overrides` pressure curve + CSP taper (see
    /// `evaluate_stroke_widths`), never baked over `knot.width`.
    #[serde(default = "default_true")]
    pub baked_widths: bool,

    // --- Geometry ---
    #[serde(default)]
    pub knots: Vec<VectorKnot>,
    /// 2D affine matrix `[a, b, c, d, tx, ty]`. Applied on top of local `knots`.
    #[serde(default = "identity_transform")]
    pub transform: [f64; 6],
    /// Always kept in world-space (after multiplying by `transform`).
    #[serde(default)]
    pub bounds: Bounds,

    // --- Sync ---
    #[serde(default)]
    pub rev: u64,
}
