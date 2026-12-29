//! Pure-Rust vector stroke geometry, hit-testing, world-bounds calculation,
//! and basic quad-strip GPU mesh tessellation (Phase 2).

use super::input::{ActiveVectorToolStyle, InFlightVectorStroke, RawPointerSample};
use super::layer::VectorLayerState;
use super::stroke::{
    identity_transform, BezierHandleType, Bounds, VecNum, VectorCapStyle, VectorKnot, VectorStroke,
    VectorTool,
};
use crate::stroke::{evaluate_csp_taper_factors, CspTaperSettings, StrokePoint};
use crate::types::CameraState;
use crate::vector_mesh::VectorMeshData;

/// Converts canvas-local CSS pixels (`clientX - rect.left`, `clientY - rect.top`)
/// into `f64` document coordinates using the exact inverse of `vector_mesh::doc_to_ndc`.
#[inline]
pub fn canvas_css_to_doc(
    camera: &CameraState,
    doc_w: f64,
    doc_h: f64,
    screen_x: f64,
    screen_y: f64,
) -> (f64, f64) {
    let zoom = (camera.zoom as f64).max(1e-6);
    let dx = (screen_x - camera.pan_x as f64) / zoom;
    let dy = (screen_y - camera.pan_y as f64) / zoom;

    let (sin_r, cos_r) = (-(camera.rotation as f64).to_radians()).sin_cos();
    let rx = dx * cos_r - dy * sin_r;
    let ry = dx * sin_r + dy * cos_r;

    let flip_x = if camera.flip_x { -1.0 } else { 1.0 };
    let flip_y = if camera.flip_y { -1.0 } else { 1.0 };
    let cx = doc_w * 0.5;
    let cy = doc_h * 0.5;
    (cx + rx * flip_x, cy + ry * flip_y)
}

#[inline]
pub fn apply_affine(t: &[f64; 6], x: f64, y: f64) -> (f64, f64) {
    (t[0] * x + t[2] * y + t[4], t[1] * x + t[3] * y + t[5])
}

/// Computes the world-space axis-aligned bounding box of `knots` after multiplying
/// by `transform` and expanding by half of the maximum stroke width.
pub fn compute_world_bounds(knots: &[VectorKnot], transform: &[f64; 6], base_width: f32) -> Bounds {
    if knots.is_empty() {
        return Bounds::default();
    }
    let scale = transform[0].hypot(transform[1]).max(transform[2].hypot(transform[3])).max(1e-6);
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut max_half_w = (base_width.max(0.0) as f64) * 0.5;

    for k in knots {
        let (wx, wy) = apply_affine(transform, k.x, k.y);
        if wx < min_x {
            min_x = wx;
        }
        if wy < min_y {
            min_y = wy;
        }
        if wx > max_x {
            max_x = wx;
        }
        if wy > max_y {
            max_y = wy;
        }
        let hw = (k.width.max(0.0) as f64) * 0.5;
        if hw > max_half_w {
            max_half_w = hw;
        }
    }
    let pad = max_half_w * scale;
    Bounds {
        min_x: min_x - pad,
        min_y: min_y - pad,
        max_x: max_x + pad,
        max_y: max_y + pad,
    }
}

/// Converts a raw pointer sample into a `VectorKnot` with optional exponential smoothing.
pub fn sample_to_knot(
    doc_x: f64,
    doc_y: f64,
    sample: &RawPointerSample,
    style: &ActiveVectorToolStyle,
    prev: Option<&VectorKnot>,
) -> VectorKnot {
    let stab = style.stabilization.clamp(0.0, 0.95) as f64;
    let (x, y) = if let Some(p) = prev {
        if stab > 0.0 {
            let alpha = 1.0 - stab;
            (p.x + (doc_x - p.x) * alpha, p.y + (doc_y - p.y) * alpha)
        } else {
            (doc_x, doc_y)
        }
    } else {
        (doc_x, doc_y)
    };
    let pressure = sample.pressure.clamp(0.0, 1.0);
    let width = (style.base_width.max(0.1)) * (0.2 + 0.8 * pressure);
    VectorKnot {
        x,
        y,
        pressure,
        width,
        timestamp: sample.timestamp_ms,
        angle: None,
        handle_in: None,
        handle_out: None,
        handle_type: None,
        tilt_x: sample.tilt_x,
        tilt_y: sample.tilt_y,
        twist: sample.twist,
    }
}

/// Builds a committed/pending `VectorStroke` from an in-flight stroke buffer.
pub fn finalize_in_flight_stroke(in_flight: &InFlightVectorStroke) -> VectorStroke {
    let transform = identity_transform();
    let bounds = compute_world_bounds(&in_flight.knots, &transform, in_flight.style.base_width);
    VectorStroke {
        vec_num: 0,
        layer_id: in_flight.layer_id.clone(),
        parent_id: None,
        name: None,
        visible: true,
        locked: false,
        tool: in_flight.style.tool,
        curve_type: in_flight.style.curve_type,
        closed: false,
        color: in_flight.style.color.clone(),
        fill_color: in_flight.style.fill_color.clone(),
        base_width: in_flight.style.base_width,
        opacity: in_flight.style.opacity,
        cap_style: in_flight.style.cap_style,
        join_style: in_flight.style.join_style,
        miter_limit: in_flight.style.miter_limit,
        brush_id: in_flight.style.brush_id.clone(),
        brush_overrides: in_flight.style.brush_overrides.clone(),
        seed: in_flight.style.seed,
        knots: in_flight.knots.clone(),
        transform,
        bounds,
        rev: 0,
    }
}

/// Converts a stabilized `StrokePoint` from the native pipeline into a `VectorKnot`.
/// Corner flags and stylus telemetry survive; near-zero tilt/twist is omitted to save space.
pub fn stroke_point_to_vector_knot(pt: &StrokePoint) -> VectorKnot {
    VectorKnot {
        x: pt.x,
        y: pt.y,
        pressure: pt.pressure,
        width: pt.width,
        timestamp: pt.timestamp_ms,
        angle: None,
        handle_in: None,
        handle_out: None,
        handle_type: if pt.is_corner {
            Some(BezierHandleType::Corner)
        } else {
            None
        },
        tilt_x: if pt.tilt_x.abs() > 1e-4 {
            Some(pt.tilt_x)
        } else {
            None
        },
        tilt_y: if pt.tilt_y.abs() > 1e-4 {
            Some(pt.tilt_y)
        } else {
            None
        },
        twist: if pt.twist.abs() > 1e-4 {
            Some(pt.twist)
        } else {
            None
        },
    }
}

/// Applies CSP Starting/Ending taper (`CspTaperSettings`) to knot widths by cumulative arc length.
/// Runs BEFORE RDP simplification so the width metric keeps the taper's curvature at the tips.
pub fn apply_csp_taper_to_vector_knots(
    knots: &mut [VectorKnot],
    taper: &CspTaperSettings,
    exit_velocity: f64,
) {
    if !taper.is_active() || !taper.affect_size || knots.len() < 2 {
        return;
    }
    let mut cum = Vec::with_capacity(knots.len());
    let mut s = 0.0f64;
    cum.push(0.0f64);
    for i in 1..knots.len() {
        s += (knots[i].x - knots[i - 1].x).hypot(knots[i].y - knots[i - 1].y);
        cum.push(s);
    }
    let total_len = cum[knots.len() - 1];
    if total_len <= 1e-9 {
        return;
    }
    for (i, k) in knots.iter_mut().enumerate() {
        let factors = evaluate_csp_taper_factors(taper, cum[i], Some(total_len), exit_velocity);
        k.width = (k.width * factors.size).max(0.0);
    }
}

/// Width-aware Ramer douglas-Peucker simplification (parity with `simplifyPathPoints` in
/// `vectorEngine.ts`): preserves corner anchors (`handle_type == Corner`) and sharp width
/// changes so tapered tips and stabilizer corners never get removed.
pub fn simplify_vector_knots(knots: &[VectorKnot], tolerance: f64) -> Vec<VectorKnot> {
    if knots.len() <= 2 || tolerance <= 0.0 {
        return knots.to_vec();
    }
    let sq_tolerance = tolerance * tolerance;

    // Corner anchors split the stroke into fixed sub-ranges: RDP never crosses them.
    let mut boundaries: Vec<usize> = vec![0];
    for (i, k) in knots.iter().enumerate() {
        if i > 0 && i < knots.len() - 1 && k.handle_type == Some(BezierHandleType::Corner) {
            boundaries.push(i);
        }
    }
    let end = knots.len() - 1;
    if *boundaries.last().unwrap() != end {
        boundaries.push(end);
    }

    let mut result: Vec<VectorKnot> = Vec::with_capacity(knots.len());
    for pair in boundaries.windows(2) {
        let section = rdp_section(knots, pair[0], pair[1], sq_tolerance);
        if result.is_empty() {
            result.extend(section);
        } else {
            // Drop the duplicated junction anchor between sub-ranges.
            result.extend(section.into_iter().skip(1));
        }
    }
    if result.len() < 2 {
        return knots.to_vec();
    }
    result
}

/// Iterative RDP over `[start, end]` with a width-aware distance metric.
fn rdp_section(
    knots: &[VectorKnot],
    start: usize,
    end: usize,
    sq_tolerance: f64,
) -> Vec<VectorKnot> {
    let mut keep = vec![false; knots.len()];
    keep[start] = true;
    keep[end] = true;
    let mut stack: Vec<(usize, usize)> = vec![(start, end)];
    while let Some((a, b)) = stack.pop() {
        if b <= a + 1 {
            continue;
        }
        let p1 = knots[a];
        let p2 = knots[b];
        let dx = p2.x - p1.x;
        let dy = p2.y - p1.y;
        let len_sq = dx * dx + dy * dy;
        let mut max_sq_dist = 0.0f64;
        let mut index = a;
        for i in (a + 1)..b {
            let p = knots[i];
            let sq_dist = if len_sq < 1e-9 {
                let d_x = p.x - p1.x;
                let d_y = p.y - p1.y;
                let d_w = ((p.width - p1.width) as f64) * 0.5;
                d_x * d_x + d_y * d_y + d_w * d_w
            } else {
                let t = (((p.x - p1.x) * dx + (p.y - p1.y) * dy) / len_sq).clamp(0.0, 1.0);
                let proj_x = p1.x + t * dx;
                let proj_y = p1.y + t * dy;
                let proj_w = p1.width + (t as f32) * (p2.width - p1.width);
                let d_x = p.x - proj_x;
                let d_y = p.y - proj_y;
                let d_w = ((p.width - proj_w) as f64) * 0.5;
                d_x * d_x + d_y * d_y + d_w * d_w
            };
            if sq_dist > max_sq_dist {
                max_sq_dist = sq_dist;
                index = i;
            }
        }
        if max_sq_dist > sq_tolerance {
            keep[index] = true;
            stack.push((a, index));
            stack.push((index, b));
        }
    }
    (start..=end).filter(|&i| keep[i]).map(|i| knots[i]).collect()
}

/// Builds the finalized `VectorStroke` from pipeline output for all/P2R: converts stabilized
/// points to knots, applies CSP taper, runs width-aware RDP, and computes world bounds.
pub fn finalize_vector_stroke_from_points(
    in_flight: &InFlightVectorStroke,
    finalized_points: &[StrokePoint],
    taper: Option<&CspTaperSettings>,
    simplify_tolerance: f64,
) -> VectorStroke {
    let mut knots: Vec<VectorKnot> = finalized_points
        .iter()
        .map(stroke_point_to_vector_knot)
        .collect();
    if let Some(t) = taper {
        let exit_vel = finalized_points.last().map(|p| p.velocity).unwrap_or(0.0);
        apply_csp_taper_to_vector_knots(&mut knots, t, exit_vel);
    }
    if simplify_tolerance > 0.0 && knots.len() > 2 {
        knots = simplify_vector_knots(&knots, simplify_tolerance);
    }
    let transform = identity_transform();
    let bounds = compute_world_bounds(&knots, &transform, in_flight.style.base_width);
    VectorStroke {
        vec_num: 0,
        layer_id: in_flight.layer_id.clone(),
        parent_id: None,
        name: None,
        visible: true,
        locked: false,
        tool: in_flight.style.tool,
        curve_type: in_flight.style.curve_type,
        closed: false,
        color: in_flight.style.color.clone(),
        fill_color: in_flight.style.fill_color.clone(),
        base_width: in_flight.style.base_width,
        opacity: in_flight.style.opacity,
        cap_style: in_flight.style.cap_style,
        join_style: in_flight.style.join_style,
        miter_limit: in_flight.style.miter_limit,
        brush_id: in_flight.style.brush_id.clone(),
        brush_overrides: in_flight.style.brush_overrides.clone(),
        seed: in_flight.style.seed,
        knots,
        transform,
        bounds,
        rev: 0,
    }
}

#[inline]
fn point_to_segment_dist_sq(px: f64, py: f64, ax: f64, ay: f64, bx: f64, by: f64) -> f64 {
    let dx = bx - ax;
    let dy = by - ay;
    let len_sq = dx * dx + dy * dy;
    if len_sq <= 1e-12 {
        let ex = px - ax;
        let ey = py - ay;
        return ex * ex + ey * ey;
    }
    let t = (((px - ax) * dx + (py - ay) * dy) / len_sq).clamp(0.0, 1.0);
    let cx = ax + dx * t;
    let cy = ay + dy * t;
    let ex = px - cx;
    let ey = py - cy;
    ex * ex + ey * ey
}

/// Top-to-bottom hit-test across visible, unlocked strokes in document space.
pub fn hit_test_layer(
    state: &VectorLayerState,
    doc_x: f64,
    doc_y: f64,
    tolerance_doc: f64,
) -> Option<VecNum> {
    let tol = tolerance_doc.max(0.5);
    for &vec_num in state.order.iter().rev() {
        let Some(stroke) = state.strokes.get(&vec_num) else {
            continue;
        };
        if !stroke.visible || stroke.locked || stroke.knots.is_empty() {
            continue;
        }
        let b = stroke.bounds;
        if doc_x < b.min_x - tol
            || doc_x > b.max_x + tol
            || doc_y < b.min_y - tol
            || doc_y > b.max_y + tol
        {
            continue;
        }
        let scale = stroke.transform[0]
            .hypot(stroke.transform[1])
            .max(stroke.transform[2].hypot(stroke.transform[3]))
            .max(1e-6);
        if stroke.knots.len() == 1 {
            let (wx, wy) = apply_affine(&stroke.transform, stroke.knots[0].x, stroke.knots[0].y);
            let r = tol + (stroke.knots[0].width.max(stroke.base_width) as f64) * 0.5 * scale;
            if (doc_x - wx).hypot(doc_y - wy) <= r {
                return Some(vec_num);
            }
            continue;
        }
        let seg_count = if stroke.closed {
            stroke.knots.len()
        } else {
            stroke.knots.len() - 1
        };
        for i in 0..seg_count {
            let k0 = &stroke.knots[i];
            let k1 = &stroke.knots[(i + 1) % stroke.knots.len()];
            let (ax, ay) = apply_affine(&stroke.transform, k0.x, k0.y);
            let (bx, by) = apply_affine(&stroke.transform, k1.x, k1.y);
            let r = tol
                + (k0.width.max(k1.width).max(stroke.base_width) as f64) * 0.5 * scale;
            if point_to_segment_dist_sq(doc_x, doc_y, ax, ay, bx, by) <= r * r {
                return Some(vec_num);
            }
        }
    }
    None
}

/// Parses a single ASCII hex digit, returning `None` for any non-hex byte.
#[inline]
fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[inline]
fn hex_byte(hi: u8, lo: u8) -> Option<u8> {
    Some((hex_nibble(hi)? << 4) | hex_nibble(lo)?)
}

/// Parses `#rgb`, `#rgba`, `#rrggbb`, or `#rrggbbaa` into normalized `[r, g, b, a]` floats.
/// Safe on arbitrary UTF-8 strings (operates strictly on bytes, never char-boundary slices).
pub fn parse_hex_color(hex: &str) -> [f32; 4] {
    let s = hex.trim().trim_start_matches('#');
    let b = s.as_bytes();
    match b.len() {
        3 => {
            let r = hex_nibble(b[0]).unwrap_or(0) * 17;
            let g = hex_nibble(b[1]).unwrap_or(0) * 17;
            let bl = hex_nibble(b[2]).unwrap_or(0) * 17;
            [r as f32 / 255.0, g as f32 / 255.0, bl as f32 / 255.0, 1.0]
        }
        4 => {
            let r = hex_nibble(b[0]).unwrap_or(0) * 17;
            let g = hex_nibble(b[1]).unwrap_or(0) * 17;
            let bl = hex_nibble(b[2]).unwrap_or(0) * 17;
            let a = hex_nibble(b[3]).unwrap_or(15) * 17;
            [
                r as f32 / 255.0,
                g as f32 / 255.0,
                bl as f32 / 255.0,
                a as f32 / 255.0,
            ]
        }
        6 => {
            let r = hex_byte(b[0], b[1]).unwrap_or(0);
            let g = hex_byte(b[2], b[3]).unwrap_or(0);
            let bl = hex_byte(b[4], b[5]).unwrap_or(0);
            [r as f32 / 255.0, g as f32 / 255.0, bl as f32 / 255.0, 1.0]
        }
        8 => {
            let r = hex_byte(b[0], b[1]).unwrap_or(0);
            let g = hex_byte(b[2], b[3]).unwrap_or(0);
            let bl = hex_byte(b[4], b[5]).unwrap_or(0);
            let a = hex_byte(b[6], b[7]).unwrap_or(255);
            [
                r as f32 / 255.0,
                g as f32 / 255.0,
                bl as f32 / 255.0,
                a as f32 / 255.0,
            ]
        }
        _ => [0.0, 0.0, 0.0, 1.0],
    }
}

/// Parses a CSS color string into normalized straight `[r, g, b, a]` floats.
/// Returns `None` for empty strings, `"none"`, `"transparent"`, or unrecognized/non-ASCII inputs.
/// Completely safe on arbitrary UTF-8 (zero char-boundary slicing).
pub fn parse_css_color_opt(raw: &str) -> Option<[f32; 4]> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.eq_ignore_ascii_case("none") || trimmed.eq_ignore_ascii_case("transparent") {
        return None;
    }
    if let Some(hex) = trimmed.strip_prefix('#') {
        if !hex.is_ascii() {
            return None;
        }
        let b = hex.as_bytes();
        return match b.len() {
            3 => Some([
                (hex_nibble(b[0])? * 17) as f32 / 255.0,
                (hex_nibble(b[1])? * 17) as f32 / 255.0,
                (hex_nibble(b[2])? * 17) as f32 / 255.0,
                1.0,
            ]),
            4 => Some([
                (hex_nibble(b[0])? * 17) as f32 / 255.0,
                (hex_nibble(b[1])? * 17) as f32 / 255.0,
                (hex_nibble(b[2])? * 17) as f32 / 255.0,
                (hex_nibble(b[3])? * 17) as f32 / 255.0,
            ]),
            6 => Some([
                hex_byte(b[0], b[1])? as f32 / 255.0,
                hex_byte(b[2], b[3])? as f32 / 255.0,
                hex_byte(b[4], b[5])? as f32 / 255.0,
                1.0,
            ]),
            8 => Some([
                hex_byte(b[0], b[1])? as f32 / 255.0,
                hex_byte(b[2], b[3])? as f32 / 255.0,
                hex_byte(b[4], b[5])? as f32 / 255.0,
                hex_byte(b[6], b[7])? as f32 / 255.0,
            ]),
            _ => None,
        };
    }

    // Parse rgb(...) / rgba(...)
    if trimmed.is_ascii() {
        let lower = trimmed.to_ascii_lowercase();
        if let Some(inner) = lower
            .strip_prefix("rgba(")
            .or_else(|| lower.strip_prefix("rgb("))
            .and_then(|s| s.strip_suffix(')'))
        {
            let parts: Vec<&str> = inner
                .split([',', '/', ' '])
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .collect();
            if parts.len() >= 3 {
                let parse_chan = |s: &str| -> Option<f32> {
                    if let Some(pct) = s.strip_suffix('%') {
                        Some((pct.parse::<f32>().ok()? / 100.0).clamp(0.0, 1.0))
                    } else {
                        Some((s.parse::<f32>().ok()? / 255.0).clamp(0.0, 1.0))
                    }
                };
                let r = parse_chan(parts[0])?;
                let g = parse_chan(parts[1])?;
                let b = parse_chan(parts[2])?;
                let a = if let Some(a_str) = parts.get(3) {
                    if let Some(pct) = a_str.strip_suffix('%') {
                        (pct.parse::<f32>().ok()? / 100.0).clamp(0.0, 1.0)
                    } else {
                        a_str.parse::<f32>().ok()?.clamp(0.0, 1.0)
                    }
                } else {
                    1.0
                };
                return Some([r, g, b, a]);
            }
            return None;
        }
        return match lower.as_str() {
            "black" => Some([0.0, 0.0, 0.0, 1.0]),
            "white" => Some([1.0, 1.0, 1.0, 1.0]),
            "red" => Some([1.0, 0.0, 0.0, 1.0]),
            "green" => Some([0.0, 128.0 / 255.0, 0.0, 1.0]),
            "lime" => Some([0.0, 1.0, 0.0, 1.0]),
            "blue" => Some([0.0, 0.0, 1.0, 1.0]),
            "yellow" => Some([1.0, 1.0, 0.0, 1.0]),
            "cyan" | "aqua" => Some([0.0, 1.0, 1.0, 1.0]),
            "magenta" | "fuchsia" => Some([1.0, 0.0, 1.0, 1.0]),
            "gray" | "grey" => Some([128.0 / 255.0, 128.0 / 255.0, 128.0 / 255.0, 1.0]),
            "orange" => Some([1.0, 165.0 / 255.0, 0.0, 1.0]),
            "purple" => Some([128.0 / 255.0, 0.0, 128.0 / 255.0, 1.0]),
            _ => None,
        };
    }

    None
}

fn append_stroke_quad_strip(
    knots: &[VectorKnot],
    transform: &[f64; 6],
    base_width: f32,
    cap_style: VectorCapStyle,
    closed: bool,
    vertices: &mut Vec<f64>,
    indices: &mut Vec<u32>,
) {
    if knots.is_empty() {
        return;
    }

    // Single-point dot: 12-segment disc fan.
    if knots.len() == 1 {
        let k = &knots[0];
        let (cx, cy) = apply_affine(transform, k.x, k.y);
        let r = (k.width.max(base_width).max(0.5) as f64) * 0.5;
        let center_idx = (vertices.len() / 2) as u32;
        vertices.extend_from_slice(&[cx, cy]);
        const SEGS: usize = 12;
        for i in 0..SEGS {
            let ang = std::f64::consts::TAU * (i as f64) / (SEGS as f64);
            vertices.extend_from_slice(&[cx + r * ang.cos(), cy + r * ang.sin()]);
        }
        for i in 0..SEGS {
            let a = center_idx + 1 + i as u32;
            let b = center_idx + 1 + ((i + 1) % SEGS) as u32;
            indices.push(center_idx);
            indices.push(a);
            indices.push(b);
        }
        return;
    }

    // Optional fill fan for closed strokes (basic Phase 2 fill).
    if closed && knots.len() >= 3 {
        let base_idx = (vertices.len() / 2) as u32;
        for k in knots {
            let (wx, wy) = apply_affine(transform, k.x, k.y);
            vertices.extend_from_slice(&[wx, wy]);
        }
        for i in 1..(knots.len() - 1) {
            indices.push(base_idx);
            indices.push(base_idx + i as u32);
            indices.push(base_idx + i as u32 + 1);
        }
    }

    let n = knots.len();
    let mut left_idx = Vec::with_capacity(n);
    let mut right_idx = Vec::with_capacity(n);

    for i in 0..n {
        let (px, py) = apply_affine(transform, knots[i].x, knots[i].y);
        let (prev_x, prev_y) = if i == 0 {
            if closed {
                apply_affine(transform, knots[n - 1].x, knots[n - 1].y)
            } else {
                (px, py)
            }
        } else {
            apply_affine(transform, knots[i - 1].x, knots[i - 1].y)
        };
        let (next_x, next_y) = if i + 1 == n {
            if closed {
                apply_affine(transform, knots[0].x, knots[0].y)
            } else {
                (px, py)
            }
        } else {
            apply_affine(transform, knots[i + 1].x, knots[i + 1].y)
        };

        let mut tx = next_x - prev_x;
        let mut ty = next_y - prev_y;
        let tlen = tx.hypot(ty);
        if tlen < 1e-9 {
            tx = 1.0;
            ty = 0.0;
        } else {
            tx /= tlen;
            ty /= tlen;
        }
        let nx = -ty;
        let ny = tx;
        let half_w = (knots[i].width.max(base_width * 0.2).max(0.25) as f64) * 0.5;

        let li = (vertices.len() / 2) as u32;
        vertices.extend_from_slice(&[px + nx * half_w, py + ny * half_w]);
        let ri = (vertices.len() / 2) as u32;
        vertices.extend_from_slice(&[px - nx * half_w, py - ny * half_w]);
        left_idx.push(li);
        right_idx.push(ri);
    }

    let segs = if closed { n } else { n - 1 };
    for i in 0..segs {
        let j = (i + 1) % n;
        indices.push(left_idx[i]);
        indices.push(right_idx[i]);
        indices.push(left_idx[j]);

        indices.push(right_idx[i]);
        indices.push(right_idx[j]);
        indices.push(left_idx[j]);
    }

    // Simple round end caps for open strokes when requested.
    if !closed && cap_style == VectorCapStyle::Round {
        for end in [0usize, n - 1] {
            let (cx, cy) = apply_affine(transform, knots[end].x, knots[end].y);
            let r = (knots[end].width.max(base_width * 0.2).max(0.25) as f64) * 0.5;
            let c_idx = (vertices.len() / 2) as u32;
            vertices.extend_from_slice(&[cx, cy]);
            const CAP_SEGS: usize = 8;
            for i in 0..CAP_SEGS {
                let ang = std::f64::consts::TAU * (i as f64) / (CAP_SEGS as f64);
                vertices.extend_from_slice(&[cx + r * ang.cos(), cy + r * ang.sin()]);
            }
            for i in 0..CAP_SEGS {
                let a = c_idx + 1 + i as u32;
                let b = c_idx + 1 + ((i + 1) % CAP_SEGS) as u32;
                indices.push(c_idx);
                indices.push(a);
                indices.push(b);
            }
        }
    }
}

/// Builds a combined `VectorMeshData` for a layer directly in Rust:
/// committed `strokes` (in `order`) + `pending_strokes` (in `pending_order`) +
/// optional active `in_flight` preview stroke.
pub fn build_layer_mesh(
    state: &VectorLayerState,
    in_flight: Option<&InFlightVectorStroke>,
) -> Option<VectorMeshData> {
    let mut vertices = Vec::<f64>::new();
    let mut indices = Vec::<u32>::new();
    let mut first_color: Option<[f32; 4]> = None;
    let mut first_opacity: f32 = 1.0;

    for &vec_num in &state.order {
        let Some(stroke) = state.strokes.get(&vec_num) else {
            continue;
        };
        if !stroke.visible || stroke.knots.is_empty() {
            continue;
        }
        if first_color.is_none() {
            let color_hex = if stroke.color.is_empty() {
                stroke.fill_color.as_deref().unwrap_or("#000000")
            } else {
                stroke.color.as_str()
            };
            first_color = Some(parse_hex_color(color_hex));
            first_opacity = stroke.opacity;
        }
        append_stroke_quad_strip(
            &stroke.knots,
            &stroke.transform,
            stroke.base_width,
            stroke.cap_style,
            stroke.closed,
            &mut vertices,
            &mut indices,
        );
    }

    for temp_id in &state.pending_order {
        let Some(stroke) = state.pending_strokes.get(temp_id) else {
            continue;
        };
        if !stroke.visible || stroke.knots.is_empty() {
            continue;
        }
        if first_color.is_none() {
            let color_hex = if stroke.color.is_empty() {
                stroke.fill_color.as_deref().unwrap_or("#000000")
            } else {
                stroke.color.as_str()
            };
            first_color = Some(parse_hex_color(color_hex));
            first_opacity = stroke.opacity;
        }
        append_stroke_quad_strip(
            &stroke.knots,
            &stroke.transform,
            stroke.base_width,
            stroke.cap_style,
            stroke.closed,
            &mut vertices,
            &mut indices,
        );
    }

    if let Some(active) = in_flight {
        if active.style.tool != VectorTool::Eraser && !active.knots.is_empty() {
            if first_color.is_none() {
                let color_hex = if active.style.color.is_empty() {
                    active.style.fill_color.as_deref().unwrap_or("#000000")
                } else {
                    active.style.color.as_str()
                };
                first_color = Some(parse_hex_color(color_hex));
                first_opacity = active.style.opacity;
            }
            append_stroke_quad_strip(
                &active.knots,
                &identity_transform(),
                active.style.base_width,
                active.style.cap_style,
                false,
                &mut vertices,
                &mut indices,
            );
        }
    }

    if vertices.is_empty() || indices.is_empty() {
        return None;
    }

    Some(VectorMeshData {
        vertices,
        indices,
        color: first_color.unwrap_or([0.0, 0.0, 0.0, 1.0]),
        opacity: first_opacity,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vector::stroke::{VectorCapStyle, VectorCurveType, VectorJoinStyle};

    fn test_style(tool: VectorTool) -> ActiveVectorToolStyle {
        ActiveVectorToolStyle {
            tool,
            curve_type: VectorCurveType::CatmullRom,
            color: "#112233".to_string(),
            fill_color: None,
            base_width: 6.0,
            opacity: 1.0,
            cap_style: VectorCapStyle::Round,
            join_style: VectorJoinStyle::Round,
            miter_limit: None,
            brush_id: None,
            brush_overrides: None,
            seed: None,
            stabilization: 0.0,
            use_pressure: None,
            min_size_factor: None,
            pressure_curve_gamma: None,
            pressure_smoothing: None,
            pressure_input_min: None,
            pressure_input_max: None,
            ignore_global_pressure_curve: None,
            smoothing: None,
            sharp_corners: None,
            post_correction: None,
            stabilizer_mode: None,
            pull_string_radius: None,
            enable_flick_taper: None,
            natural_pressure_tips: None,
            taper: None,
            simplify_tolerance: None,
        }
    }

    #[test]
    fn canvas_css_to_doc_inverts_identity_camera() {
        let cam = CameraState {
            pan_x: 100.0,
            pan_y: 50.0,
            zoom: 2.0,
            rotation: 0.0,
            flip_x: false,
            flip_y: false,
        };
        let (dx, dy) = canvas_css_to_doc(&cam, 1000.0, 800.0, 100.0, 50.0);
        assert!((dx - 500.0).abs() < 1e-6);
        assert!((dy - 400.0).abs() < 1e-6);
    }

    #[test]
    fn canvas_css_to_doc_round_trips_non_identity_camera_with_dpr() {
        let cam = CameraState {
            pan_x: 320.0,
            pan_y: 210.0,
            zoom: 3.5,
            rotation: 37.5,
            flip_x: true,
            flip_y: false,
        };
        let doc_w = 1920.0_f64;
        let doc_h = 1080.0_f64;
        let dpr = 2.0_f64;
        let vp_w = 1600.0_f64; // physical px
        let vp_h = 1200.0_f64; // physical px
        let target_wx = 1234.5_f64;
        let target_wy = 678.25_f64;

        // Forward: doc -> NDC via canonical `vector_mesh::doc_to_ndc`
        let ndc = crate::vector_mesh::doc_to_ndc(
            target_wx,
            target_wy,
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
        // NDC -> physical px -> canvas-local CSS px
        let sx_phys = (ndc[0] as f64 + 1.0) * 0.5 * vp_w;
        let sy_phys = (1.0 - ndc[1] as f64) * 0.5 * vp_h;
        let sx_css = sx_phys / dpr;
        let sy_css = sy_phys / dpr;

        let (inv_x, inv_y) = canvas_css_to_doc(&cam, doc_w, doc_h, sx_css, sy_css);
        assert!(
            (inv_x - target_wx).abs() < 1e-3,
            "x mismatch: got {inv_x}, expected {target_wx}"
        );
        assert!(
            (inv_y - target_wy).abs() < 1e-3,
            "y mismatch: got {inv_y}, expected {target_wy}"
        );
    }

    #[test]
    fn hit_test_and_tessellate_work_on_committed_stroke() {
        let mut state = VectorLayerState::new();
        let style = test_style(VectorTool::Brush);
        let mut in_flight = InFlightVectorStroke {
            doc_id: "d".to_string(),
            layer_id: "l".to_string(),
            temp_id: "t1".to_string(),
            style: style.clone(),
            knots: vec![],
            erased_vec_nums: vec![],
        };
        in_flight.knots.push(sample_to_knot(
            10.0,
            10.0,
            &RawPointerSample {
                screen_x: 10.0,
                screen_y: 10.0,
                pressure: 1.0,
                tilt_x: None,
                tilt_y: None,
                twist: None,
                timestamp_ms: 0.0,
            },
            &style,
            None,
        ));
        in_flight.knots.push(sample_to_knot(
            100.0,
            10.0,
            &RawPointerSample {
                screen_x: 100.0,
                screen_y: 10.0,
                pressure: 1.0,
                tilt_x: None,
                tilt_y: None,
                twist: None,
                timestamp_ms: 10.0,
            },
            &style,
            in_flight.knots.last(),
        ));
        let v = state.insert_stroke(finalize_in_flight_stroke(&in_flight));
        assert_eq!(hit_test_layer(&state, 50.0, 12.0, 2.0), Some(v));
        assert_eq!(hit_test_layer(&state, 50.0, 80.0, 2.0), None);
        let mesh = build_layer_mesh(&state, None).expect("mesh should be generated");
        assert!(!mesh.vertices.is_empty());
        assert!(!mesh.indices.is_empty());
    }

    #[test]
    fn stroke_point_to_vector_knot_preserves_corner_and_stylus() {
        let pt = StrokePoint {
            x: 10.0,
            y: 20.0,
            pressure: 0.5,
            width: 3.0,
            tilt_x: 15.0,
            tilt_y: -8.0,
            twist: 45.0,
            velocity: 1.2,
            timestamp_ms: 123.0,
            is_corner: true,
        };
        let k = stroke_point_to_vector_knot(&pt);
        assert_eq!(k.handle_type, Some(BezierHandleType::Corner));
        assert_eq!(k.tilt_x, Some(15.0));
        assert_eq!(k.tilt_y, Some(-8.0));
        assert_eq!(k.twist, Some(45.0));
        assert!((k.x - 10.0).abs() < 1e-9);
        assert!((k.timestamp - 123.0).abs() < 1e-9);

        let zero = StrokePoint {
            tilt_x: 0.0,
            tilt_y: 0.0,
            twist: 0.0,
            is_corner: false,
            ..pt
        };
        let kz = stroke_point_to_vector_knot(&zero);
        assert_eq!(kz.handle_type, None);
        assert_eq!(kz.tilt_x, None);
        assert_eq!(kz.tilt_y, None);
        assert_eq!(kz.twist, None);
    }

    #[test]
    fn simplify_vector_knots_preserves_corners_and_width_changes() {
        // A mostly-straight path with one sharp corner in the middle: RDP may
        // remove collinear interior points, but the corner and width spike survive.
        let mut knots: Vec<VectorKnot> = (0..10)
            .map(|i| VectorKnot {
                x: i as f64 * 10.0,
                y: if i < 5 { 0.0 } else { 100.0 },
                pressure: 1.0,
                width: 2.0,
                timestamp: i as f64,
                angle: None,
                handle_in: None,
                handle_out: None,
                handle_type: if i == 5 {
                    Some(BezierHandleType::Corner)
                } else {
                    None
                },
                tilt_x: None,
                tilt_y: None,
                twist: None,
            })
            .collect();
        knots[3].width = 8.0; // sharp width change must not be simplified away
        let simplified = simplify_vector_knots(&knots, 0.5);
        assert!(
            simplified.len() < knots.len(),
            "collinear segments should simplify"
        );
        assert!(
            simplified
                .iter()
                .any(|k| k.handle_type == Some(BezierHandleType::Corner)),
            "corner anchor must survive RDP"
        );
        assert!(
            simplified.iter().any(|k| (k.width - 8.0).abs() < 1e-6),
            "sharp width change must survive RDP"
        );
    }

    #[test]
    fn apply_csp_taper_to_vector_knots_scales_head_and_tail() {
        let mut knots: Vec<VectorKnot> = (0..20)
            .map(|i| VectorKnot {
                x: i as f64 * 10.0,
                y: 0.0,
                pressure: 1.0,
                width: 10.0,
                timestamp: i as f64,
                angle: None,
                handle_in: None,
                handle_out: None,
                handle_type: None,
                tilt_x: None,
                tilt_y: None,
                twist: None,
            })
            .collect();
        let taper = CspTaperSettings {
            use_in: true,
            in_length: 50.0,
            use_out: true,
            out_length: 50.0,
            ..Default::default()
        };
        apply_csp_taper_to_vector_knots(&mut knots, &taper, 0.0);
        assert!(knots[0].width < 5.0, "head should taper");
        assert!(knots[19].width < 5.0, "tail should taper");
        assert!(knots[10].width > 8.0, "middle keeps full width");
    }

    #[test]
    fn native_pipeline_finalize_produces_valid_stroke() {
        use crate::stroke::{NativeStrokePipeline, StrokePipelineConfig};
        let mut pipe = NativeStrokePipeline::new();
        let cfg = StrokePipelineConfig {
            base_size: 8.0,
            stabilization: 18.0,
            sharp_corners: true,
            post_correction: 2,
            ..Default::default()
        };
        pipe.set_stabilizer_mode(crate::stroke::StabilizerMode::WeightedEma, 0.0);
        pipe.begin(10.0, 10.0, 0.8, 0.0, 0.0, 0.0, 0.0, false, None, cfg);
        for i in 1..=20 {
            pipe.push_move(
                10.0 + i as f64 * 5.0,
                10.0 + (i % 3) as f64 * 2.0,
                0.8,
                0.0,
                0.0,
                0.0,
                i as f64 * 16.0,
                false,
            );
        }
        let step = pipe.end(21.0 * 16.0);
        let finalized = step.finalized_points.expect("pipeline should finalize points");
        assert!(!finalized.is_empty());
        // The catch-up tail extends well past the last move sample.
        let last = finalized.last().unwrap();
        assert!(last.x > 60.0, "catch-up tail should extend past the last move");

        let in_flight = InFlightVectorStroke {
            doc_id: "d".to_string(),
            layer_id: "l".to_string(),
            temp_id: "t1".to_string(),
            style: test_style(VectorTool::Brush),
            knots: vec![],
            erased_vec_nums: vec![],
        };
        let stroke = finalize_vector_stroke_from_points(&in_flight, &finalized, None, 0.5);
        assert!(!stroke.knots.is_empty());
        assert!(stroke.bounds.max_x > stroke.bounds.min_x);
        assert!(stroke.bounds.max_y >= stroke.bounds.min_y);
    }

    #[test]
    fn pipeline_output_is_sample_rate_invariant() {
        use crate::stroke::{NativeStrokePipeline, StrokePipelineConfig};
        fn run(rate_hz: f64) -> Bounds {
            let mut pipe = NativeStrokePipeline::new();
            let cfg = StrokePipelineConfig {
                base_size: 8.0,
                stabilization: 18.0,
                ..Default::default()
            };
            pipe.begin(10.0, 10.0, 0.8, 0.0, 0.0, 0.0, 0.0, false, None, cfg);
            let dt = 1000.0 / rate_hz;
            let steps = (rate_hz as usize) * 2; // 2 seconds of drawing
            for i in 1..=steps {
                let frac = i as f64 / steps as f64;
                pipe.push_move(
                    10.0 + frac * 200.0,
                    10.0 + (frac * std::f64::consts::PI).sin() * 30.0,
                    0.8,
                    0.0,
                    0.0,
                    0.0,
                    i as f64 * dt,
                    false,
                );
            }
            let step = pipe.end(steps as f64 * dt);
            let finalized = step.finalized_points.unwrap();
            let in_flight = InFlightVectorStroke {
                doc_id: "d".into(),
                layer_id: "l".into(),
                temp_id: "t".into(),
                style: test_style(VectorTool::Brush),
                knots: vec![],
                erased_vec_nums: vec![],
            };
            let stroke = finalize_vector_stroke_from_points(&in_flight, &finalized, None, 0.5);
            stroke.bounds
        }
        let b60 = run(60.0);
        let b240 = run(240.0);
        // Both rates describe the same path: bounds must roughly agree.
        assert!((b60.min_x - b240.min_x).abs() < 30.0, "min_x diverged: {} vs {}", b60.min_x, b240.min_x);
        assert!((b60.max_x - b240.max_x).abs() < 30.0, "max_x diverged: {} vs {}", b60.max_x, b240.max_x);
        assert!((b60.min_y - b240.min_y).abs() < 30.0, "min_y diverged: {} vs {}", b60.min_y, b240.min_y);
        assert!((b60.max_y - b240.max_y).abs() < 30.0, "max_y diverged: {} vs {}", b60.max_y, b240.max_y);
    }

    #[test]
    fn pipeline_reset_allows_clean_restart() {
        use crate::stroke::{NativeStrokePipeline, StrokePipelineConfig};
        let mut pipe = NativeStrokePipeline::new();
        let cfg = StrokePipelineConfig::default();
        pipe.begin(0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, false, None, cfg.clone());
        pipe.push_move(10.0, 10.0, 1.0, 0.0, 0.0, 0.0, 16.0, false);
        pipe.reset();
        assert!(!pipe.is_active());
        assert!(pipe.committed_points().is_empty());
        // A fresh stroke starts clean at the new touchdown point.
        pipe.begin(100.0, 100.0, 1.0, 0.0, 0.0, 0.0, 32.0, false, None, cfg);
        assert!(pipe.is_active());
        assert_eq!(pipe.committed_points().len(), 1);
        let pt = pipe.committed_points()[0];
        assert!((pt.x - 100.0).abs() < 1e-6);
        assert!((pt.y - 100.0).abs() < 1e-6);
    }
}
