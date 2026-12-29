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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra: Option<serde_json::Value>,
}

/// Single control/sample point along a vector stroke.
/// `velocity` is intentionally omitted — compute on the fly from `timestamp` & distance.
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brush_overrides: Option<BrushOverrides>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<u64>,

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
