//! Shared vector rendering pipeline backed by `kurbo` (`f64` math & outlines),
//! `vello_gpu` (GPU sparse-strip renderer), and `vello_cpu` (CPU fallback, export, thumbnails).
//!
//! All paths emitted into [`VectorRenderSink`] are pre-transformed in `f64` into target
//! physical-pixel coordinates so downstream Vello renderers receive `Affine::IDENTITY`,
//! preventing `f32` precision jitter even at 25,600% zoom.

use super::input::InFlightVectorStroke;
use super::layer::VectorLayerState;
use super::cache::CachedStrokeGeometry;
use super::runtime::{compute_world_bounds, parse_css_color_opt, preview_stroke_from_in_flight};
use super::widths::{
    compute_world_bounds_with_widths, evaluate_stroke_widths, stroke_world_bounds,
    with_evaluated_widths, StrokeDefaultDynamics,
};
use super::stroke::{
    BezierHandleType, identity_transform, Bounds, VectorCapStyle, VectorCurveType,
    VectorJoinStyle, VectorKnot, VectorStroke, VectorTool,
};
use crate::types::CameraState;
use crate::stroke::{polyline_to_bezier_segments, CubicBezierSegment, StrokePoint};
use kurbo::{Affine, BezPath, Cap, Circle, Join, Point, Shape, Stroke};
use vello_cpu::color::{AlphaColor, Srgb};
use vello_cpu::peniko::Fill;
use vello_cpu::{Pixmap, RenderContext, Resources as CpuResources};

const MAX_INK_WIDTH: f64 = 1000.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VectorFillRule {
    NonZero,
    EvenOdd,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct VectorStrokeParams {
    pub width: f64,
    pub cap: VectorCapStyle,
    pub join: VectorJoinStyle,
    pub miter_limit: f64,
}

/// Unified drawing sink implemented by both `vello_gpu::Scene` and `vello_cpu::RenderContext`.
/// Paths passed to this trait are already transformed into target pixel coordinates (`f64`).
pub trait VectorRenderSink {
    fn fill_path(&mut self, path: &BezPath, fill_rule: VectorFillRule, rgba: [f32; 4]);
    fn stroke_path(&mut self, path: &BezPath, style: &VectorStrokeParams, rgba: [f32; 4]);
}

/// Exact `f64` camera transform mapping document coordinates to target physical pixels.
/// Mirrors `vector_mesh::doc_to_ndc` steps 1–4:
///   1. Center around `(doc_w / 2, doc_h / 2)`
///   2. Flip by `(flip_x, flip_y)`
///   3. Rotate by `camera.rotation` (degrees -> radians)
///   4. Scale by `camera.zoom`, translate by `(pan_x, pan_y)` (CSS px)
///   5. Scale by `dpr` -> physical pixels
#[inline]
pub fn doc_to_phys_affine(camera: &CameraState, doc_w: f64, doc_h: f64, dpr: f64) -> Affine {
    let flip_x = if camera.flip_x { -1.0 } else { 1.0 };
    let flip_y = if camera.flip_y { -1.0 } else { 1.0 };
    let zoom = camera.zoom as f64;
    let rot_rad = (camera.rotation as f64).to_radians();

    Affine::scale(dpr)
        * Affine::translate((camera.pan_x as f64, camera.pan_y as f64))
        * Affine::scale(zoom)
        * Affine::rotate(rot_rad)
        * Affine::scale_non_uniform(flip_x, flip_y)
        * Affine::translate((-doc_w * 0.5, -doc_h * 0.5))
}

#[inline]
pub fn to_kurbo_fill(rule: VectorFillRule) -> Fill {
    match rule {
        VectorFillRule::NonZero => Fill::NonZero,
        VectorFillRule::EvenOdd => Fill::EvenOdd,
    }
}

#[inline]
pub fn to_kurbo_stroke(params: &VectorStrokeParams) -> Stroke {
    let cap = match params.cap {
        VectorCapStyle::Round => Cap::Round,
        VectorCapStyle::Butt => Cap::Butt,
        VectorCapStyle::Square => Cap::Square,
    };
    let join = match params.join {
        VectorJoinStyle::Round => Join::Round,
        VectorJoinStyle::Miter => Join::Miter,
    };
    Stroke::new(params.width.max(0.01))
        .with_caps(cap)
        .with_join(join)
        .with_miter_limit(params.miter_limit.max(1.0))
}

#[inline]
fn resolve_knot_width(k: &VectorKnot, base_width: f32) -> f64 {
    let raw = if k.width > 0.0 && k.width.is_finite() {
        k.width as f64
    } else if base_width > 0.0 && base_width.is_finite() {
        base_width as f64
    } else {
        1.0
    };
    raw.clamp(0.0, MAX_INK_WIDTH)
}

#[inline]
fn affine_avg_scale(a: &Affine) -> f64 {
    let c = a.as_coeffs();
    let sx = c[0].hypot(c[1]);
    let sy = c[2].hypot(c[3]);
    ((sx + sy) * 0.5).max(1e-6)
}

#[inline]
fn bounds_are_empty(b: Bounds) -> bool {
    !b.min_x.is_finite()
        || !b.min_y.is_finite()
        || !b.max_x.is_finite()
        || !b.max_y.is_finite()
        || (b.min_x == 0.0 && b.min_y == 0.0 && b.max_x == 0.0 && b.max_y == 0.0)
        || b.max_x < b.min_x
        || b.max_y < b.min_y
}

/// Returns `true` if `world_bounds` transformed by `camera_affine` overlaps `[0..vp_w] × [0..vp_h]`.
#[inline]
fn bounds_intersect_viewport(
    world_bounds: Bounds,
    camera_affine: Affine,
    vp_w: f64,
    vp_h: f64,
) -> bool {
    let corners = [
        camera_affine * Point::new(world_bounds.min_x, world_bounds.min_y),
        camera_affine * Point::new(world_bounds.max_x, world_bounds.min_y),
        camera_affine * Point::new(world_bounds.max_x, world_bounds.max_y),
        camera_affine * Point::new(world_bounds.min_x, world_bounds.max_y),
    ];
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for p in corners {
        if !p.x.is_finite() || !p.y.is_finite() {
            return true;
        }
        min_x = min_x.min(p.x);
        min_y = min_y.min(p.y);
        max_x = max_x.max(p.x);
        max_y = max_y.max(p.y);
    }
    const PAD: f64 = 2.0;
    max_x >= -PAD && max_y >= -PAD && min_x <= vp_w + PAD && min_y <= vp_h + PAD
}

#[inline]
fn knots_have_bezier_handles(knots: &[VectorKnot]) -> bool {
    knots
        .iter()
        .any(|k| k.handle_in.is_some() || k.handle_out.is_some())
}

#[inline]
fn knots_have_variable_width(knots: &[VectorKnot], base_width: f32) -> bool {
    if knots.len() < 2 {
        return false;
    }
    let w0 = resolve_knot_width(&knots[0], base_width);
    knots
        .iter()
        .skip(1)
        .any(|k| (resolve_knot_width(k, base_width) - w0).abs() > 1e-3)
}

/// Adapter: promotes `VectorKnot`s (schema v2) into engine `StrokePoint`s for the
/// upstream centripetal Catmull–Rom spline (`stroke/spline.rs`). Coordinates are
/// already `f64`; width is resolved via `resolve_knot_width` and stays `f32` in
/// `StrokePoint`. `handle_type == Corner` maps to `is_corner` so the spline's
/// built-in C0 corner cutting, handle clamping, and monotone Hermite
/// `pressure_tan`/`width_tan` work out of the box.
fn knots_to_stroke_points(knots: &[VectorKnot], base_width: f32) -> Vec<StrokePoint> {
    let mut out: Vec<StrokePoint> = Vec::with_capacity(knots.len());
    for k in knots {
        if !k.x.is_finite() || !k.y.is_finite() {
            continue;
        }
        if let Some(last) = out.last() {
            if (last.x - k.x).abs() < 1e-9 && (last.y - k.y).abs() < 1e-9 {
                continue;
            }
        }
        out.push(StrokePoint {
            x: k.x,
            y: k.y,
            pressure: k.pressure.clamp(0.0, 1.0),
            width: resolve_knot_width(k, base_width) as f32,
            tilt_x: k.tilt_x.unwrap_or(0.0),
            tilt_y: k.tilt_y.unwrap_or(0.0),
            twist: k.twist.unwrap_or(0.0),
            velocity: 0.0,
            timestamp_ms: k.timestamp,
            is_corner: k.handle_type == Some(BezierHandleType::Corner),
        });
    }
    out
}

/// Builds centripetal Catmull–Rom Bézier segments for a `CatmullRom` vector stroke.
/// Open strokes delegate to `polyline_to_bezier_segments`; closed loops wrap the
/// first two points so the seam segment gets correct neighbours, then trim the
/// duplicated trailing segment.
fn catmull_rom_segments(points: &[StrokePoint], closed: bool) -> Vec<CubicBezierSegment> {
    if !closed || points.len() < 3 {
        return polyline_to_bezier_segments(points, 0.0);
    }
    let mut ext = Vec::with_capacity(points.len() + 2);
    ext.extend_from_slice(points);
    ext.push(points[0]);
    ext.push(points[1]);
    let segs = polyline_to_bezier_segments(&ext, 0.0);
    segs.into_iter().take(points.len()).collect()
}

/// Uniform-width `CatmullRom` centerline: true cubic Bézier segments from the
/// upstream spline (replaces the old polyline `line_to` approximation).
fn build_catmull_rom_centerline(knots: &[VectorKnot], base_width: f32, closed: bool) -> BezPath {
    let mut path = BezPath::new();
    let pts = knots_to_stroke_points(knots, base_width);
    if pts.is_empty() {
        return path;
    }
    let segs = catmull_rom_segments(&pts, closed);
    if segs.is_empty() {
        path.move_to((pts[0].x, pts[0].y));
        return path;
    }
    path.move_to((segs[0].p0.x, segs[0].p0.y));
    for seg in &segs {
        path.curve_to(
            (seg.cp1x, seg.cp1y),
            (seg.cp2x, seg.cp2y),
            (seg.p3.x, seg.p3.y),
        );
    }
    if closed {
        path.close_path();
    }
    path
}

/// Variable-width `CatmullRom` centerline sampled through the upstream spline:
/// `CubicBezierSegment::sample_point` interpolates width with monotone Hermite
/// (`width_tan`), so the outline thickness follows the spline, not a linear blend.
fn spline_centerline_for_outline(
    knots: &[VectorKnot],
    base_width: f32,
    closed: bool,
) -> Vec<GeoPt> {
    let pts = knots_to_stroke_points(knots, base_width);
    let segs = catmull_rom_segments(&pts, closed);
    let mut out = Vec::new();
    for seg in &segs {
        let chord = (seg.p3.x - seg.p0.x).hypot(seg.p3.y - seg.p0.y);
        let steps = ((chord / 3.0).ceil() as usize).clamp(4, 24);
        for s in 0..steps {
            let t = s as f64 / steps as f64;
            let sp = seg.sample_point(t);
            out.push(GeoPt {
                x: sp.x,
                y: sp.y,
                w: sp.width as f64,
            });
        }
    }
    if !closed {
        if let Some(last) = segs.last() {
            let sp = last.sample_point(1.0);
            out.push(GeoPt {
                x: sp.x,
                y: sp.y,
                w: sp.width as f64,
            });
        }
    }
    out
}

/// Builds a `kurbo::BezPath` from stroke knots, supporting absolute Cubic Bézier handles
/// (`handle_out` / `handle_in`) and closing the path when `closed == true`.
fn build_centerline_bezpath(
    knots: &[VectorKnot],
    base_width: f32,
    closed: bool,
    curve_type: VectorCurveType,
) -> BezPath {
    if curve_type == VectorCurveType::CatmullRom && !knots_have_bezier_handles(knots) {
        return build_catmull_rom_centerline(knots, base_width, closed);
    }
    let mut path = BezPath::new();
    if knots.is_empty() {
        return path;
    }
    path.move_to((knots[0].x, knots[0].y));
    let n = knots.len();
    let seg_count = if closed && n >= 2 { n } else { n.saturating_sub(1) };
    for i in 0..seg_count {
        let k0 = &knots[i];
        let k1 = &knots[(i + 1) % n];
        if k0.handle_out.is_some() || k1.handle_in.is_some() {
            let c1 = k0
                .handle_out
                .map(|h| (h.x, h.y))
                .unwrap_or((k0.x, k0.y));
            let c2 = k1
                .handle_in
                .map(|h| (h.x, h.y))
                .unwrap_or((k1.x, k1.y));
            path.curve_to(c1, c2, (k1.x, k1.y));
        } else {
            path.line_to((k1.x, k1.y));
        }
    }
    if closed && n >= 2 {
        path.close_path();
    }
    path
}

/// Smooth centerline sample used for variable-width outline generation.
#[derive(Clone, Copy)]
struct GeoPt {
    x: f64,
    y: f64,
    w: f64,
}

fn sanitize_knots_for_outline(knots: &[VectorKnot], base_width: f32) -> Vec<GeoPt> {
    let mut out = Vec::with_capacity(knots.len());
    for k in knots {
        if !k.x.is_finite() || !k.y.is_finite() {
            continue;
        }
        let w = resolve_knot_width(k, base_width);
        if let Some(last) = out.last() {
            let last: &GeoPt = last;
            if (last.x - k.x).abs() < 1e-9 && (last.y - k.y).abs() < 1e-9 {
                continue;
            }
        }
        out.push(GeoPt { x: k.x, y: k.y, w });
    }
    out
}

fn sample_bezier_for_outline(knots: &[VectorKnot], base_width: f32, closed: bool) -> Vec<GeoPt> {
    let n = knots.len();
    let segs = if closed && n >= 2 { n } else { n.saturating_sub(1) };
    let mut out = Vec::with_capacity(segs * 8 + 1);
    for i in 0..segs {
        let k0 = &knots[i];
        let k1 = &knots[(i + 1) % n];
        let w0 = resolve_knot_width(k0, base_width);
        let w1 = resolve_knot_width(k1, base_width);
        let p0 = (k0.x, k0.y);
        let p3 = (k1.x, k1.y);
        if k0.handle_out.is_some() || k1.handle_in.is_some() {
            let p1 = k0.handle_out.map(|h| (h.x, h.y)).unwrap_or(p0);
            let p2 = k1.handle_in.map(|h| (h.x, h.y)).unwrap_or(p3);
            let chord = (p3.0 - p0.0).hypot(p3.1 - p0.1);
            let steps = ((chord / 3.0).ceil() as usize).clamp(4, 24);
            for s in 0..steps {
                let t = s as f64 / steps as f64;
                let mt = 1.0 - t;
                let x = mt * mt * mt * p0.0
                    + 3.0 * mt * mt * t * p1.0
                    + 3.0 * mt * t * t * p2.0
                    + t * t * t * p3.0;
                let y = mt * mt * mt * p0.1
                    + 3.0 * mt * mt * t * p1.1
                    + 3.0 * mt * t * t * p2.1
                    + t * t * t * p3.1;
                out.push(GeoPt {
                    x,
                    y,
                    w: w0 + (w1 - w0) * t,
                });
            }
        } else {
            out.push(GeoPt {
                x: p0.0,
                y: p0.1,
                w: w0,
            });
        }
    }
    if !closed && n > 0 {
        let last = &knots[n - 1];
        out.push(GeoPt {
            x: last.x,
            y: last.y,
            w: resolve_knot_width(last, base_width),
        });
    }
    out
}

fn push_cap_points(
    outline: &mut Vec<(f64, f64)>,
    c: GeoPt,
    t: (f64, f64),
    dir: f64,
    cap_style: VectorCapStyle,
) {
    let h = c.w * 0.5;
    if h <= 0.0 || cap_style == VectorCapStyle::Butt {
        return;
    }
    let nx = -t.1;
    let ny = t.0;
    if cap_style == VectorCapStyle::Square {
        outline.push((c.x + nx * h + t.0 * dir * h, c.y + ny * h + t.1 * dir * h));
        outline.push((c.x - nx * h + t.0 * dir * h, c.y - ny * h + t.1 * dir * h));
        return;
    }
    let segs = (h.round() as usize).clamp(4, 16);
    for k in 1..segs {
        let theta = std::f64::consts::PI * (k as f64) / (segs as f64);
        let cos = theta.cos();
        let sin = theta.sin();
        outline.push((
            c.x + h * (cos * nx + dir * sin * t.0),
            c.y + h * (cos * ny + dir * sin * t.1),
        ));
    }
}

fn unit_tangent(a: GeoPt, b: GeoPt) -> (f64, f64) {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let len = dx.hypot(dy);
    if len < 1e-9 {
        (1.0, 0.0)
    } else {
        (dx / len, dy / len)
    }
}

fn push_offset_side(
    out: &mut Vec<(f64, f64)>,
    p: GeoPt,
    t_prev: (f64, f64),
    t_next: (f64, f64),
    side: f64,
    join_style: VectorJoinStyle,
    miter_limit: f64,
) {
    let h = p.w * 0.5;
    let n0 = (-t_prev.1 * side, t_prev.0 * side);
    let n1 = (-t_next.1 * side, t_next.0 * side);
    let dot = (n0.0 * n1.0 + n0.1 * n1.1).clamp(-1.0, 1.0);
    if dot > 0.999 {
        out.push((p.x + n1.0 * h, p.y + n1.1 * h));
        return;
    }
    match join_style {
        VectorJoinStyle::Miter => {
            let mut bx = n0.0 + n1.0;
            let mut by = n0.1 + n1.1;
            let blen = bx.hypot(by);
            if blen > 1e-6 {
                bx /= blen;
                by /= blen;
                let denom = (bx * n0.0 + by * n0.1).max(1e-6);
                let dist = h / denom;
                if dist <= h * miter_limit {
                    out.push((p.x + bx * dist, p.y + by * dist));
                    return;
                }
            }
            out.push((p.x + n0.0 * h, p.y + n0.1 * h));
            out.push((p.x + n1.0 * h, p.y + n1.1 * h));
        }
        VectorJoinStyle::Round => {
            let a0 = n0.1.atan2(n0.0);
            let mut da = n1.1.atan2(n1.0) - a0;
            while da > std::f64::consts::PI {
                da -= std::f64::consts::TAU;
            }
            while da < -std::f64::consts::PI {
                da += std::f64::consts::TAU;
            }
            let cross = t_prev.0 * t_next.1 - t_prev.1 * t_next.0;
            let is_outer = (side > 0.0 && cross < 0.0) || (side < 0.0 && cross > 0.0);
            if is_outer && da.abs() > 0.08 {
                let steps = ((da.abs() / 0.35).ceil() as usize).clamp(2, 8);
                for s in 0..=steps {
                    let ang = a0 + da * (s as f64 / steps as f64);
                    out.push((p.x + ang.cos() * h, p.y + ang.sin() * h));
                }
            } else {
                out.push((p.x + n0.0 * h, p.y + n0.1 * h));
                out.push((p.x + n1.0 * h, p.y + n1.1 * h));
            }
        }
    }
}

/// Builds a single closed variable-width outline `BezPath` in local stroke space.
/// Filling this single path avoids alpha double-blend on overlapping segments.
fn build_variable_width_outline(stroke: &VectorStroke) -> Option<BezPath> {
    let pts = if knots_have_bezier_handles(&stroke.knots) {
        sample_bezier_for_outline(&stroke.knots, stroke.base_width, stroke.closed)
    } else {
        let sanitized = sanitize_knots_for_outline(&stroke.knots, stroke.base_width);
        match stroke.curve_type {
            VectorCurveType::CatmullRom => {
                spline_centerline_for_outline(&stroke.knots, stroke.base_width, stroke.closed)
            }
            VectorCurveType::Bezier => sanitized,
        }
    };
    let n = pts.len();
    if n == 0 {
        return None;
    }
    if n == 1 {
        let p = pts[0];
        let r = (p.w * 0.5).max(0.25);
        return Some(Circle::new((p.x, p.y), r).to_path(0.1));
    }

    let miter_limit = stroke.miter_limit.unwrap_or(4.0).max(1.0) as f64;
    let mut left = Vec::with_capacity(n * 2);
    let mut right = Vec::with_capacity(n * 2);

    if stroke.closed && n >= 2 {
        for i in 0..n {
            let p_prev = pts[(i + n - 1) % n];
            let p = pts[i];
            let p_next = pts[(i + 1) % n];
            let t_prev = unit_tangent(p_prev, p);
            let t_next = unit_tangent(p, p_next);
            push_offset_side(&mut left, p, t_prev, t_next, 1.0, stroke.join_style, miter_limit);
            push_offset_side(&mut right, p, t_prev, t_next, -1.0, stroke.join_style, miter_limit);
        }
        let mut path = BezPath::new();
        if let Some(&first) = left.first() {
            path.move_to(first);
            for &pt in &left[1..] {
                path.line_to(pt);
            }
            path.close_path();
        }
        if let Some(&first) = right.last() {
            path.move_to(first);
            for &pt in right.iter().rev().skip(1) {
                path.line_to(pt);
            }
            path.close_path();
        }
        return Some(path);
    }

    // Open stroke: left forward -> end cap -> right reverse -> start cap -> close.
    for i in 0..n {
        let p = pts[i];
        if i == 0 {
            let t = unit_tangent(pts[0], pts[1]);
            let nx = -t.1;
            let ny = t.0;
            let h = p.w * 0.5;
            left.push((p.x + nx * h, p.y + ny * h));
            right.push((p.x - nx * h, p.y - ny * h));
        } else if i + 1 == n {
            let t = unit_tangent(pts[n - 2], pts[n - 1]);
            let nx = -t.1;
            let ny = t.0;
            let h = p.w * 0.5;
            left.push((p.x + nx * h, p.y + ny * h));
            right.push((p.x - nx * h, p.y - ny * h));
        } else {
            let t_prev = unit_tangent(pts[i - 1], p);
            let t_next = unit_tangent(p, pts[i + 1]);
            push_offset_side(&mut left, p, t_prev, t_next, 1.0, stroke.join_style, miter_limit);
            push_offset_side(&mut right, p, t_prev, t_next, -1.0, stroke.join_style, miter_limit);
        }
    }

    let t_start = unit_tangent(pts[0], pts[1]);
    let t_end = unit_tangent(pts[n - 2], pts[n - 1]);
    let mut outline = Vec::with_capacity(left.len() + right.len() + 32);
    outline.extend_from_slice(&left);
    push_cap_points(&mut outline, pts[n - 1], t_end, 1.0, stroke.cap_style);
    outline.extend(right.into_iter().rev());
    push_cap_points(&mut outline, pts[0], t_start, -1.0, stroke.cap_style);

    if outline.is_empty() {
        return None;
    }
    let mut path = BezPath::new();
    path.move_to(outline[0]);
    for &pt in &outline[1..] {
        path.line_to(pt);
    }
    path.close_path();
    Some(path)
}

/// Builds the cache entry for one committed stroke: evaluated widths, world bounds, and the
/// display geometry (variable-width outline or uniform centerline). Never touches storage.
pub fn build_stroke_geometry_cache(
    stroke: &VectorStroke,
    defaults: &StrokeDefaultDynamics,
    stroke_rev: u64,
    layer_brush_rev: u64,
) -> CachedStrokeGeometry {
    let widths = evaluate_stroke_widths(stroke, defaults);
    let bounds = compute_world_bounds_with_widths(
        &stroke.knots,
        &stroke.transform,
        &widths,
        stroke.base_width,
    );
    let effective = if stroke.baked_widths {
        None
    } else {
        Some(with_evaluated_widths(stroke, defaults))
    };
    let view = effective.as_ref().unwrap_or(stroke);
    let variable = if view.knots.len() >= 2 {
        let w0 = resolve_knot_width(&view.knots[0], view.base_width);
        view.knots
            .iter()
            .skip(1)
            .any(|k| (resolve_knot_width(k, view.base_width) - w0).abs() > 1e-3)
    } else {
        false
    };
    let (outline, centerline) = if view.knots.len() >= 2 {
        if variable {
            (build_variable_width_outline(view), None)
        } else {
            (
                None,
                Some(build_centerline_bezpath(
                    &view.knots,
                    view.base_width,
                    view.closed,
                    view.curve_type,
                )),
            )
        }
    } else {
        (None, None)
    };
    CachedStrokeGeometry {
        stroke_rev,
        layer_brush_rev,
        widths,
        bounds,
        outline,
        centerline,
    }
}

fn emit_single_stroke(
    stroke: &VectorStroke,
    defaults: &StrokeDefaultDynamics,
    cached: Option<&CachedStrokeGeometry>,
    camera_affine_f64: Affine,
    viewport_w: f64,
    viewport_h: f64,
    sink: &mut impl VectorRenderSink,
) {
    if !stroke.visible || stroke.knots.is_empty() {
        return;
    }
    let opacity = stroke.opacity.clamp(0.0, 1.0);
    if opacity <= 0.0005 {
        return;
    }

    let world_bounds = if let Some(c) = cached {
        c.bounds
    } else if stroke.baked_widths {
        if bounds_are_empty(stroke.bounds) {
            compute_world_bounds(&stroke.knots, &stroke.transform, stroke.base_width)
        } else {
            stroke.bounds
        }
    } else {
        stroke_world_bounds(stroke, defaults)
    };
    if !bounds_intersect_viewport(world_bounds, camera_affine_f64, viewport_w, viewport_h) {
        return;
    }

    // Non-baked strokes render through evaluated widths (taper/pressure never baked over
    // `knot.width`); baked strokes use `knot.width` as-is.
    let effective_storage;
    let evaluated_widths: Option<Vec<f32>> = if stroke.baked_widths {
        None
    } else {
        Some(evaluate_stroke_widths(stroke, defaults))
    };
    let view: &VectorStroke = if let Some(widths) = &evaluated_widths {
        let mut s = stroke.clone();
        for (k, w) in s.knots.iter_mut().zip(widths.iter()) {
            k.width = *w;
        }
        effective_storage = s;
        &effective_storage
    } else {
        stroke
    };

    let full_affine = camera_affine_f64 * Affine::new(stroke.transform);

    // 1. Closed fill — ONLY when `fill_color` is explicitly present and non-"none".
    if stroke.closed && stroke.knots.len() >= 2 {
        if let Some(fill_str) = stroke.fill_color.as_deref() {
            if let Some(mut fill_rgba) = parse_css_color_opt(fill_str) {
                fill_rgba[3] *= opacity;
                if fill_rgba[3] > 0.0005 {
                    let mut fill_path = build_centerline_bezpath(
                        &view.knots,
                        view.base_width,
                        true,
                        view.curve_type,
                    );
                    fill_path.apply_affine(full_affine);
                    sink.fill_path(&fill_path, VectorFillRule::NonZero, fill_rgba);
                }
            }
        }
    }

    // 2. Stroke body.
    if let Some(mut stroke_rgba) = parse_css_color_opt(&stroke.color) {
        stroke_rgba[3] *= opacity;
        if stroke_rgba[3] <= 0.0005 {
            return;
        }
        if stroke.knots.len() == 1 {
            let k = &stroke.knots[0];
            let w = evaluated_widths
                .as_ref()
                .and_then(|ws| ws.first().copied())
                .unwrap_or_else(|| resolve_knot_width(k, stroke.base_width) as f32);
            let r = (w.max(0.0) as f64 * 0.5).max(0.25);
            let mut dot = Circle::new((k.x, k.y), r).to_path(0.1);
            dot.apply_affine(full_affine);
            sink.fill_path(&dot, VectorFillRule::NonZero, stroke_rgba);
        } else if let Some(c) = cached {
            if let Some(outline) = &c.outline {
                let mut p = outline.clone();
                p.apply_affine(full_affine);
                sink.fill_path(&p, VectorFillRule::NonZero, stroke_rgba);
            } else if let Some(center) = &c.centerline {
                let mut path = center.clone();
                path.apply_affine(full_affine);
                let w = c.widths.first().copied().unwrap_or(1.0);
                let scale = affine_avg_scale(&full_affine);
                sink.stroke_path(
                    &path,
                    &VectorStrokeParams {
                        width: (w as f64 * scale).max(0.25),
                        cap: stroke.cap_style,
                        join: stroke.join_style,
                        miter_limit: stroke.miter_limit.unwrap_or(4.0).max(1.0) as f64,
                    },
                    stroke_rgba,
                );
            } else {
                // Single-knot or degenerate cache: nothing to draw.
            }
        } else if knots_have_variable_width(&view.knots, view.base_width) {
            if let Some(mut outline) = build_variable_width_outline(view) {
                outline.apply_affine(full_affine);
                sink.fill_path(&outline, VectorFillRule::NonZero, stroke_rgba);
            }
        } else {
            let mut path = build_centerline_bezpath(
                &view.knots,
                view.base_width,
                view.closed,
                view.curve_type,
            );
            path.apply_affine(full_affine);
            let w = resolve_knot_width(&view.knots[0], view.base_width);
            let scale = affine_avg_scale(&full_affine);
            sink.stroke_path(
                &path,
                &VectorStrokeParams {
                    width: (w * scale).max(0.25),
                    cap: stroke.cap_style,
                    join: stroke.join_style,
                    miter_limit: stroke.miter_limit.unwrap_or(4.0).max(1.0) as f64,
                },
                stroke_rgba,
            );
        }
    }
}

/// Emits all visible strokes in `state` (committed `order`, `pending_order`, and optional
/// active `in_flight` preview stroke) into `sink`, pre-transformed in `f64` and AABB-culled
/// against `[0..viewport_w] × [0..viewport_h]`.
///
/// Committed strokes resolve through the per-stroke geometry cache keyed by
/// `(stroke.rev, state.layer_brush_rev)`.
pub fn emit_vector_layer(
    state: &VectorLayerState,
    in_flight: Option<&InFlightVectorStroke>,
    camera_affine_f64: Affine,
    viewport_w: f64,
    viewport_h: f64,
    sink: &mut impl VectorRenderSink,
) {
    if viewport_w <= 0.0 || viewport_h <= 0.0 {
        return;
    }
    let defaults = state.brush_defaults();

    for &vec_num in &state.order {
        if let Some(stroke) = state.strokes.get(&vec_num) {
            let cached = if stroke.baked_widths {
                state
                    .geometry_cache
                    .get(vec_num, stroke.rev, state.layer_brush_rev)
            } else {
                state
                    .geometry_cache
                    .get(vec_num, stroke.rev, state.layer_brush_rev)
            };
            let cached = match cached {
                Some(c) => Some(c),
                None => {
                    let c = std::sync::Arc::new(build_stroke_geometry_cache(
                        stroke,
                        &defaults,
                        stroke.rev,
                        state.layer_brush_rev,
                    ));
                    state.geometry_cache.insert(vec_num, std::sync::Arc::clone(&c));
                    Some(c)
                }
            };
            emit_single_stroke(
                stroke,
                &defaults,
                cached.as_deref(),
                camera_affine_f64,
                viewport_w,
                viewport_h,
                sink,
            );
        }
    }

    for temp_id in &state.pending_order {
        if let Some(stroke) = state.pending_strokes.get(temp_id) {
            emit_single_stroke(stroke, &defaults, None, camera_affine_f64, viewport_w, viewport_h, sink);
        }
    }

    if let Some(active) = in_flight {
        if active.style.tool != VectorTool::Eraser && !active.knots.is_empty() {
            let preview = preview_stroke_from_in_flight(active);
            emit_single_stroke(&preview, &defaults, None, camera_affine_f64, viewport_w, viewport_h, sink);
        }
    }
}

/// Returns `true` if `state` or `in_flight` contains any visible stroke geometry to draw.
#[inline]
pub fn has_drawable_vector_geometry(
    state: Option<&VectorLayerState>,
    in_flight: Option<&InFlightVectorStroke>,
) -> bool {
    let has_in_flight =
        in_flight.is_some_and(|a| a.style.tool != VectorTool::Eraser && !a.knots.is_empty());
    if has_in_flight {
        return true;
    }
    state.is_some_and(|s| !s.order.is_empty() || !s.pending_order.is_empty())
}

// ============================================================================
// `vello_cpu` Backend (CPU fallback, PNG/JPG export, and 64×64 thumbnails)
// ============================================================================

impl VectorRenderSink for RenderContext {
    fn fill_path(&mut self, path: &BezPath, fill_rule: VectorFillRule, rgba: [f32; 4]) {
        self.set_transform(Affine::IDENTITY);
        self.set_fill_rule(to_kurbo_fill(fill_rule));
        self.set_paint(AlphaColor::<Srgb>::new(rgba));
        RenderContext::fill_path(self, path);
    }

    fn stroke_path(&mut self, path: &BezPath, style: &VectorStrokeParams, rgba: [f32; 4]) {
        self.set_transform(Affine::IDENTITY);
        self.set_stroke(to_kurbo_stroke(style));
        self.set_paint(AlphaColor::<Srgb>::new(rgba));
        RenderContext::stroke_path(self, path);
    }
}

/// Converts premultiplied RGBA8 bytes (from `vello_cpu::Pixmap`) into straight-alpha RGBA8.
#[inline]
pub fn unpremultiply_rgba8(bytes: &mut [u8]) {
    for px in bytes.chunks_exact_mut(4) {
        let a = px[3];
        if a == 0 || a == 255 {
            continue;
        }
        let a16 = u16::from(a);
        let half = a16 / 2;
        px[0] = ((u16::from(px[0]) * 255 + half) / a16).min(255) as u8;
        px[1] = ((u16::from(px[1]) * 255 + half) / a16).min(255) as u8;
        px[2] = ((u16::from(px[2]) * 255 + half) / a16).min(255) as u8;
    }
}

/// Renders a vector layer on CPU via `vello_cpu` into premultiplied RGBA8 pixels.
pub fn render_vector_layer_cpu_premul(
    state: &VectorLayerState,
    in_flight: Option<&InFlightVectorStroke>,
    camera_affine_f64: Affine,
    out_w: u32,
    out_h: u32,
) -> Vec<u8> {
    if out_w == 0 || out_h == 0 {
        return Vec::new();
    }
    let w = out_w.min(u16::MAX as u32) as u16;
    let h = out_h.min(u16::MAX as u32) as u16;
    let mut ctx = RenderContext::new(w, h);
    emit_vector_layer(
        state,
        in_flight,
        camera_affine_f64,
        w as f64,
        h as f64,
        &mut ctx,
    );
    ctx.flush();
    let mut pixmap = Pixmap::new(w, h);
    let mut resources = CpuResources::new();
    ctx.render(&mut pixmap, &mut resources);

    if w as u32 == out_w && h as u32 == out_h {
        pixmap.data_as_u8_slice().to_vec()
    } else {
        let mut out = vec![0u8; (out_w as usize) * (out_h as usize) * 4];
        let src = pixmap.data_as_u8_slice();
        let row_bytes = (w as usize) * 4;
        for y in 0..(h as usize) {
            let s0 = y * row_bytes;
            let d0 = y * (out_w as usize) * 4;
            out[d0..d0 + row_bytes].copy_from_slice(&src[s0..s0 + row_bytes]);
        }
        out
    }
}

/// Renders a vector layer on CPU via `vello_cpu` into straight-alpha RGBA8 pixels
/// (matching `io::compositor_cpu`'s pixel convention).
pub fn render_vector_layer_cpu_straight(
    state: &VectorLayerState,
    in_flight: Option<&InFlightVectorStroke>,
    camera_affine_f64: Affine,
    out_w: u32,
    out_h: u32,
) -> Vec<u8> {
    let mut buf = render_vector_layer_cpu_premul(state, in_flight, camera_affine_f64, out_w, out_h);
    unpremultiply_rgba8(&mut buf);
    buf
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vector::runtime::parse_hex_color;
    use crate::vector::stroke::{Point2D, VectorCurveType};
    use kurbo::PathEl;
    use kurbo::Vec2;

    fn make_knot(x: f64, y: f64, width: f32) -> VectorKnot {
        VectorKnot {
            x,
            y,
            pressure: 1.0,
            width,
            timestamp: 0.0,
            angle: None,
            handle_in: None,
            handle_out: None,
            handle_type: None,
            tilt_x: None,
            tilt_y: None,
            twist: None,
            velocity: None,
        }
    }

    fn make_stroke(
        color: &str,
        fill_color: Option<&str>,
        base_width: f32,
        opacity: f32,
        closed: bool,
        knots: Vec<VectorKnot>,
    ) -> VectorStroke {
        let transform = identity_transform();
        let bounds = compute_world_bounds(&knots, &transform, base_width);
        VectorStroke {
            vec_num: 0,
            layer_id: "l1".to_string(),
            parent_id: None,
            name: None,
            visible: true,
            locked: false,
            tool: VectorTool::Brush,
            curve_type: VectorCurveType::CatmullRom,
            closed,
            color: color.to_string(),
            fill_color: fill_color.map(str::to_string),
            base_width,
            opacity,
            cap_style: VectorCapStyle::Round,
            join_style: VectorJoinStyle::Round,
            miter_limit: None,
            brush_id: None,
            brush_hash: None,
            asset_hash: None,
            active_mask_hash: None,
            brush_overrides: None,
            seed: None,
            knots,
            transform,
            bounds,
            rev: 0,
            draw_zoom: None,
            baked_widths: true,
        }
    }

    fn pixel_at(buf: &[u8], w: u32, x: u32, y: u32) -> [u8; 4] {
        let i = ((y * w + x) * 4) as usize;
        [buf[i], buf[i + 1], buf[i + 2], buf[i + 3]]
    }

    #[test]
    fn doc_to_phys_affine_matches_doc_to_ndc() {
        let cam = CameraState {
            pan_x: 320.0,
            pan_y: 210.0,
            zoom: 3.5,
            rotation: 37.5,
            flip_x: true,
            flip_y: false,
        };
        let doc_w = 1920.0;
        let doc_h = 1080.0;
        let dpr = 2.0;
        let vp_w = 1600.0;
        let vp_h = 1200.0;
        let wx = 1234.5;
        let wy = 678.25;

        let aff = doc_to_phys_affine(&cam, doc_w, doc_h, dpr);
        let p = aff * Point::new(wx, wy);

        let ndc = crate::vector_mesh::doc_to_ndc(
            wx,
            wy,
            doc_w * 0.5,
            doc_h * 0.5,
            cam.pan_x as f64,
            cam.pan_y as f64,
            cam.zoom as f64,
            (cam.rotation as f64).to_radians(),
            if cam.flip_x { -1.0 } else { 1.0 },
            if cam.flip_y { -1.0 } else { 1.0 },
            dpr,
            vp_w,
            vp_h,
        );
        let expected_x = (ndc[0] as f64 + 1.0) * 0.5 * vp_w;
        let expected_y = (1.0 - ndc[1] as f64) * 0.5 * vp_h;
        assert!(
            (p.x - expected_x).abs() < 1e-3 && (p.y - expected_y).abs() < 1e-3,
            "got ({}, {}), expected ({}, {})",
            p.x,
            p.y,
            expected_x,
            expected_y
        );
    }

    #[test]
    fn color_parsers_safe_on_non_ascii_utf8() {
        for s in ["ก", "กขค", "#กข", "#สวัสดี", "🎨", "rgba(1,2,3,0.5)", "none", "transparent"] {
            let _ = parse_hex_color(s);
            let _ = parse_css_color_opt(s);
        }
        assert_eq!(parse_css_color_opt("none"), None);
        assert_eq!(parse_css_color_opt("transparent"), None);
        assert_eq!(parse_css_color_opt(""), None);
        assert_eq!(parse_css_color_opt("#0f0"), Some([0.0, 1.0, 0.0, 1.0]));
        assert_eq!(parse_css_color_opt("#ff000080").unwrap()[0], 1.0);
        assert!((parse_css_color_opt("#ff000080").unwrap()[3] - 128.0 / 255.0).abs() < 1e-4);
    }

    struct RecordingSink {
        fills: usize,
        strokes: usize,
        max_coord: f64,
    }

    impl VectorRenderSink for RecordingSink {
        fn fill_path(&mut self, path: &BezPath, _fill_rule: VectorFillRule, _rgba: [f32; 4]) {
            self.fills += 1;
            let bb = path.bounding_box();
            self.max_coord = self
                .max_coord
                .max(bb.x0.abs())
                .max(bb.y0.abs())
                .max(bb.x1.abs())
                .max(bb.y1.abs());
        }
        fn stroke_path(&mut self, path: &BezPath, _style: &VectorStrokeParams, _rgba: [f32; 4]) {
            self.strokes += 1;
            let bb = path.bounding_box();
            self.max_coord = self
                .max_coord
                .max(bb.x0.abs())
                .max(bb.y0.abs())
                .max(bb.x1.abs())
                .max(bb.y1.abs());
        }
    }

    #[test]
    fn aabb_culling_at_25600_percent_zoom() {
        let mut state = VectorLayerState::new();
        // Visible stroke at document center (500, 500)
        state.insert_stroke(make_stroke(
            "#ff0000",
            None,
            2.0,
            1.0,
            false,
            vec![make_knot(499.0, 500.0, 2.0), make_knot(501.0, 500.0, 2.0)],
        ));
        // Off-screen stroke far away at (10, 10)
        state.insert_stroke(make_stroke(
            "#0000ff",
            None,
            2.0,
            1.0,
            false,
            vec![make_knot(10.0, 10.0, 2.0), make_knot(20.0, 10.0, 2.0)],
        ));

        let cam = CameraState {
            pan_x: 400.0,
            pan_y: 300.0,
            zoom: 256.0,
            rotation: 0.0,
            flip_x: false,
            flip_y: false,
        };
        let aff = doc_to_phys_affine(&cam, 1000.0, 1000.0, 1.0);
        let mut sink = RecordingSink {
            fills: 0,
            strokes: 0,
            max_coord: 0.0,
        };
        emit_vector_layer(&state, None, aff, 800.0, 600.0, &mut sink);
        assert_eq!(sink.strokes, 1, "off-screen stroke should be culled");
        assert!(
            sink.max_coord < 2000.0,
            "visible path should be pre-transformed to viewport range, got {}",
            sink.max_coord
        );
    }

    #[test]
    fn vello_cpu_renders_multicolor_opacity_bezier_fill_and_transform() {
        // 1. Multi-color strokes on same layer
        let mut state = VectorLayerState::new();
        state.insert_stroke(make_stroke(
            "#ff0000",
            None,
            10.0,
            1.0,
            false,
            vec![make_knot(10.0, 20.0, 10.0), make_knot(60.0, 20.0, 10.0)],
        ));
        state.insert_stroke(make_stroke(
            "#0000ff",
            None,
            10.0,
            1.0,
            false,
            vec![make_knot(10.0, 50.0, 10.0), make_knot(60.0, 50.0, 10.0)],
        ));
        let buf = render_vector_layer_cpu_straight(&state, None, Affine::IDENTITY, 80, 80);
        let p_red = pixel_at(&buf, 80, 35, 20);
        let p_blue = pixel_at(&buf, 80, 35, 50);
        assert!(p_red[0] > 200 && p_red[2] < 40 && p_red[3] > 200, "red: {p_red:?}");
        assert!(p_blue[2] > 200 && p_blue[0] < 40 && p_blue[3] > 200, "blue: {p_blue:?}");

        // 2. Per-stroke opacity on variable-width stroke (no double-blend)
        let mut var_state = VectorLayerState::new();
        var_state.insert_stroke(make_stroke(
            "#ff0000",
            None,
            10.0,
            0.5,
            false,
            vec![
                make_knot(10.0, 40.0, 6.0),
                make_knot(35.0, 40.0, 14.0),
                make_knot(60.0, 40.0, 8.0),
            ],
        ));
        let vbuf = render_vector_layer_cpu_straight(&var_state, None, Affine::IDENTITY, 80, 80);
        let p_mid = pixel_at(&vbuf, 80, 35, 40);
        assert!(
            p_mid[3] > 100 && p_mid[3] < 160,
            "expected ~128 alpha without double-blend, got {p_mid:?}"
        );

        // 3. Closed stroke: fill_color None vs Some("#00ff00")
        let sq = vec![
            make_knot(10.0, 10.0, 4.0),
            make_knot(60.0, 10.0, 4.0),
            make_knot(60.0, 60.0, 4.0),
            make_knot(10.0, 60.0, 4.0),
        ];
        let mut no_fill = VectorLayerState::new();
        no_fill.insert_stroke(make_stroke("#000000", None, 4.0, 1.0, true, sq.clone()));
        let nf_buf = render_vector_layer_cpu_straight(&no_fill, None, Affine::IDENTITY, 80, 80);
        assert_eq!(pixel_at(&nf_buf, 80, 35, 35)[3], 0, "interior must stay transparent when fill_color is None");

        let mut with_fill = VectorLayerState::new();
        with_fill.insert_stroke(make_stroke("#000000", Some("#00ff00"), 4.0, 1.0, true, sq));
        let wf_buf = render_vector_layer_cpu_straight(&with_fill, None, Affine::IDENTITY, 80, 80);
        let p_in = pixel_at(&wf_buf, 80, 35, 35);
        assert!(p_in[1] > 200 && p_in[3] > 200, "interior must be green: {p_in:?}");

        // 4. Cubic Bézier bends away from straight chord
        let mut k0 = make_knot(10.0, 60.0, 6.0);
        k0.handle_out = Some(Point2D { x: 10.0, y: 10.0 });
        let mut k1 = make_knot(70.0, 60.0, 6.0);
        k1.handle_in = Some(Point2D { x: 70.0, y: 10.0 });
        let mut bez_state = VectorLayerState::new();
        bez_state.insert_stroke(make_stroke("#ff00ff", None, 6.0, 1.0, false, vec![k0, k1]));
        let bbuf = render_vector_layer_cpu_straight(&bez_state, None, Affine::IDENTITY, 80, 80);
        let p_apex = pixel_at(&bbuf, 80, 40, 22);
        let p_chord = pixel_at(&bbuf, 80, 40, 60);
        assert!(p_apex[3] > 180, "curve apex should be lit: {p_apex:?}");
        assert_eq!(p_chord[3], 0, "straight chord should be empty: {p_chord:?}");

        // 5. Transform translates & scales stroke width
        let mut t_state = VectorLayerState::new();
        let mut t_stroke = make_stroke(
            "#00ff00",
            None,
            4.0,
            1.0,
            false,
            vec![make_knot(5.0, 5.0, 4.0), make_knot(25.0, 5.0, 4.0)],
        );
        t_stroke.transform = [2.0, 0.0, 0.0, 2.0, 10.0, 30.0];
        t_stroke.bounds = compute_world_bounds(&t_stroke.knots, &t_stroke.transform, t_stroke.base_width);
        t_state.insert_stroke(t_stroke);
        let tbuf = render_vector_layer_cpu_straight(&t_state, None, Affine::IDENTITY, 80, 80);
        let p_moved = pixel_at(&tbuf, 80, 40, 40);
        let p_orig = pixel_at(&tbuf, 80, 15, 5);
        assert!(p_moved[1] > 200 && p_moved[3] > 200, "transformed stroke should be at (40,40): {p_moved:?}");
        assert_eq!(p_orig[3], 0, "original location (15,5) should be empty: {p_orig:?}");
    }

    /// Corner knots must keep a sharp C0 break: both segments adjacent to the apex
    /// become straight chords (no overshoot, no hairpin loop).
    #[test]
    fn catmull_rom_corner_preserves_sharp_c0() {
        let mut apex = make_knot(100.0, 0.0, 4.0);
        apex.handle_type = Some(BezierHandleType::Corner);
        let knots = vec![
            make_knot(0.0, 0.0, 4.0),
            apex,
            make_knot(50.0, -60.0, 4.0),
        ];
        let path = build_catmull_rom_centerline(&knots, 4.0, false);
        let curves: Vec<(kurbo::Point, kurbo::Point, kurbo::Point)> = path
            .elements()
            .iter()
            .filter_map(|el| match el {
                PathEl::CurveTo(c1, c2, p) => Some((*c1, *c2, *p)),
                _ => None,
            })
            .collect();
        assert_eq!(curves.len(), 2, "V-stroke should emit 2 cubic segments");
        let (c1, c2, end) = curves[1];
        let start = kurbo::Point::new(100.0, 0.0);
        let cross = |a: kurbo::Vec2, b: kurbo::Vec2| a.x * b.y - a.y * b.x;
        let to_vec = |p: kurbo::Point| kurbo::Vec2::new(p.x, p.y);
        let chord = to_vec(end) - to_vec(start);
        assert!(
            cross(chord, to_vec(c1) - to_vec(start)).abs() < 1e-6
                && cross(chord, to_vec(c2) - to_vec(start)).abs() < 1e-6,
            "corner segment must stay on the chord (got c1={c1:?}, c2={c2:?})"
        );
        // No overshoot: every path point stays inside the knots' bounding box.
        let bb = path.bounding_box();
        assert!(bb.x0 >= -1e-6 && bb.x1 <= 100.0 + 1e-6, "x overshoot: {bb:?}");
        assert!(bb.y0 >= -60.0 - 1e-6 && bb.y1 <= 1e-6, "y overshoot: {bb:?}");
    }

    /// Uniform-width CatmullRom must emit true cubic Bézier segments, not polylines.
    #[test]
    fn uniform_catmull_rom_emits_curve_to() {
        let knots = vec![
            make_knot(0.0, 0.0, 4.0),
            make_knot(30.0, -10.0, 4.0),
            make_knot(60.0, 0.0, 4.0),
        ];
        let path = build_catmull_rom_centerline(&knots, 4.0, false);
        let els = path.elements();
        let curve_count = els.iter().filter(|el| matches!(el, PathEl::CurveTo(..))).count();
        assert_eq!(curve_count, 2, "expected 2 cubic segments, got {curve_count}");
        assert!(
            !els.iter().any(|el| matches!(el, PathEl::LineTo(..))),
            "uniform CatmullRom should not emit LineTo"
        );
    }

    /// Variable-width outline and closed loops must produce finite geometry (no NaN).
    #[test]
    fn variable_width_and_closed_catmull_rom_no_nan() {
        let assert_finite_path = |path: &BezPath| {
            for el in path.elements() {
                match el {
                    PathEl::MoveTo(p) | PathEl::LineTo(p) => {
                        assert!(p.x.is_finite() && p.y.is_finite(), "NaN point in path");
                    }
                    PathEl::QuadTo(c, p) => {
                        assert!(c.x.is_finite() && c.y.is_finite() && p.x.is_finite() && p.y.is_finite(), "NaN control point in path");
                    }
                    PathEl::CurveTo(c1, c2, p) => {
                        assert!(
                            c1.x.is_finite()
                                && c1.y.is_finite()
                                && c2.x.is_finite()
                                && c2.y.is_finite()
                                && p.x.is_finite()
                                && p.y.is_finite(),
                            "NaN control point in path"
                        );
                    }
                    PathEl::ClosePath => {}
                }
            }
        };
        let var_stroke = make_stroke(
            "#ff0000",
            None,
            8.0,
            1.0,
            false,
            vec![
                make_knot(10.0, 40.0, 4.0),
                make_knot(40.0, 30.0, 14.0),
                make_knot(70.0, 40.0, 6.0),
            ],
        );
        let outline = build_variable_width_outline(&var_stroke)
            .expect("variable-width outline should not be None");
        assert_finite_path(&outline);

        let closed_stroke = make_stroke(
            "#00ff00",
            Some("#00ff00"),
            4.0,
            1.0,
            true,
            vec![
                make_knot(10.0, 70.0, 4.0),
                make_knot(50.0, 60.0, 4.0),
                make_knot(70.0, 80.0, 4.0),
            ],
        );
        let loop_path = build_centerline_bezpath(
            &closed_stroke.knots,
            closed_stroke.base_width,
            true,
            closed_stroke.curve_type,
        );
        assert_finite_path(&loop_path);

        // Full CPU render smoke test: both strokes rasterize without crashing.
        let mut state = VectorLayerState::new();
        state.insert_stroke(var_stroke);
        state.insert_stroke(closed_stroke);
        let buf = render_vector_layer_cpu_straight(&state, None, Affine::IDENTITY, 80, 80);
        assert_eq!(buf.len(), 80 * 80 * 4);
    }
}
