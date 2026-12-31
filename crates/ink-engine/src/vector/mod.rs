//! Rust-first typed Vector Layer state, runtime input processing, and mesh rebuild (schema v2).

pub mod cache;
pub mod input;
pub mod layer;
pub mod render;
pub mod runtime;
pub mod simplify;
pub mod stroke;
pub mod tile_cache;
pub mod tile_scheduler;
pub mod widths;

pub use input::{
    ActiveVectorToolStyle, InFlightVectorStroke, RawPointerSample, VectorLayerSummary,
    VectorStrokeEndResult, VectorStrokeSummaryItem,
};
pub use layer::{
    PendingPromoteError, VectorLayerState, VectorLayerStateWire, VectorOp, VectorOpKind,
    VectorOrderMove, VectorSpatialIndex, VectorStrokePatch, DEFAULT_MAX_VECTOR_HISTORY,
};
pub use render::{
    doc_to_phys_affine, emit_vector_layer, has_drawable_vector_geometry,
    render_vector_layer_cpu_premul, render_vector_layer_cpu_straight, to_kurbo_fill,
    to_kurbo_stroke, unpremultiply_rgba8, VectorFillRule, VectorRenderSink, VectorStrokeParams,
};
pub use runtime::{
    apply_affine, build_layer_mesh, canvas_css_to_doc, compute_world_bounds,
    finalize_in_flight_stroke, finalize_vector_stroke_from_points, hit_test_layer,
    parse_css_color_opt, parse_hex_color, stroke_point_to_vector_knot,
};
pub use cache::{CachedStrokeGeometry, VectorGeometryCache};
pub use widths::{
    compute_stroke_bounds, evaluate_stroke_widths, knots_with_evaluated_widths, stroke_world_bounds,
    with_evaluated_widths, StrokeDefaultDynamics,
};
pub use simplify::{
    apply_csp_taper_to_vector_knots, detect_chord_window_cusps, resolve_effective_tolerance,
    simplify_vector_knots, simplify_vector_knots_with_zoom,
};
pub use stroke::{
    identity_transform, BezierHandleType, Bounds, BrushOverrides, Point2D, TempId, VecNum,
    VectorCapStyle, VectorCurveType, VectorJoinStyle, VectorKnot, VectorNodeId, VectorStroke,
    VectorTool,
};
