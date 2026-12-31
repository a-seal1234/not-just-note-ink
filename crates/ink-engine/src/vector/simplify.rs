//! Pure-math vector stroke post-processing: CSP tip taper, corner-anchor-preserving
//! Ramer–Douglas–Peucker simplification with a width-aware metric.
//!
//! Extracted from `runtime.rs` so the simplification math lives in one self-contained,
//! dependency-free module (only `VectorKnot` schema + shared CSP taper settings).

use super::stroke::{BezierHandleType, VectorKnot};
use crate::stroke::{evaluate_csp_taper_factors, CspTaperSettings};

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

/// Upper bound on the effective simplification tolerance in document (canvas) pixels.
/// Protects large brushes at low zoom from losing detail when brush size changes
/// retroactively: no single simplification step may exceed 1.0 canvas px.
pub const MAX_EFFECTIVE_TOLERANCE_DOC_PX: f64 = 1.0;

/// Resolves the effective simplification tolerance in document units.
///
/// `user_tol` is in screen/CSS pixels (0 or non-finite disables simplification).
/// `zoom` converts screen pixels to document units, `pen_px` caps the tolerance so a
/// stroke can never lose more than 45% of its pen width to simplification, and the
/// final value is capped at [`MAX_EFFECTIVE_TOLERANCE_DOC_PX`] (1.0 canvas px).
pub fn resolve_effective_tolerance(user_tol: f64, zoom: f64, pen_px: f64) -> f64 {
    if !user_tol.is_finite() || user_tol <= 0.0 {
        return 0.0;
    }
    let zoom = if !zoom.is_finite() || zoom <= 0.0 {
        1.0
    } else {
        zoom.clamp(0.05, 64.0)
    };
    let pen_px = if !pen_px.is_finite() || pen_px <= 0.0 {
        1.0
    } else {
        pen_px
    };
    (user_tol / zoom)
        .min(0.45 * pen_px)
        .min(MAX_EFFECTIVE_TOLERANCE_DOC_PX)
        .max(0.0)
}

/// Marks interior apexes whose incoming/outgoing chord directions turn sharply.
///
/// `chord_px` is the minimum chord window in screen pixels; it is converted to document
/// units with `zoom` (clamped to >= 0.05). A knot is marked `handle_type = Some(Corner)`
/// when the two chords over at least that arc-length window make an angle >= 60 degrees
/// (cos < 0.5). Optionally, a sharp velocity drop relative to the incoming chord is also
/// treated as a cusp (only when velocities are present). Returns the number of knots marked.
pub fn detect_chord_window_cusps(knots: &mut [VectorKnot], zoom: f64, chord_px: f64) -> usize {
    let n = knots.len();
    if n < 3 {
        return 0;
    }
    let zoom = if zoom.is_finite() && zoom > 0.0 {
        zoom
    } else {
        1.0
    };
    let chord_px = if chord_px.is_finite() && chord_px > 0.0 {
        chord_px
    } else {
        2.5
    };
    let chord_doc = (chord_px / zoom.clamp(0.05, 64.0)).max(1e-6);

    // Precompute cumulative arc length so each chord walk is O(1) amortized.
    let mut cum: Vec<f64> = Vec::with_capacity(n);
    let mut s = 0.0f64;
    cum.push(0.0);
    for i in 1..n {
        s += (knots[i].x - knots[i - 1].x).hypot(knots[i].y - knots[i - 1].y);
        cum.push(s);
    }
    let total_len = s;
    if total_len <= 1e-9 {
        return 0;
    }

    let mut marked = 0usize;
    for i in 1..(n - 1) {
        // Walk backward from i until the accumulated chord reaches chord_doc.
        let mut j = i;
        while j > 0 && cum[i] - cum[j] < chord_doc {
            j -= 1;
        }
        // Walk forward from i until the accumulated chord reaches chord_doc.
        let mut k = i;
        while k < n - 1 && cum[k] - cum[i] < chord_doc {
            k += 1;
        }
        // Need a real window on both sides; otherwise no reliable direction.
        if j == i || k == i {
            continue;
        }
        let in_dx = knots[i].x - knots[j].x;
        let in_dy = knots[i].y - knots[j].y;
        let out_dx = knots[k].x - knots[i].x;
        let out_dy = knots[k].y - knots[i].y;
        let in_len = in_dx.hypot(in_dy);
        let out_len = out_dx.hypot(out_dy);
        if in_len <= 1e-9 || out_len <= 1e-9 {
            continue;
        }
        let cos = ((in_dx * out_dx + in_dy * out_dy) / (in_len * out_len)).clamp(-1.0, 1.0);
        let mut is_cusp = cos < 0.5;

        // Optional velocity-drop heuristic: an abrupt speed collapse at the apex.
        if !is_cusp {
            if let (Some(v_in), Some(v_out), Some(v_here)) =
                (knots[j].velocity, knots[k].velocity, knots[i].velocity)
            {
                let v_in = v_in as f64;
                let v_out = v_out as f64;
                let v_here = v_here as f64;
                if v_in > 0.0
                    && v_out > 0.0
                    && v_here >= 0.0
                    && v_in.is_finite()
                    && v_out.is_finite()
                    && v_here.is_finite()
                {
                    let neighbor = (v_in + v_out) * 0.5;
                    let drops = (v_in - v_here).max(0.0) / (v_in + 1e-9);
                    if neighbor > 0.0 && drops > 0.6 && v_here < neighbor * 0.35 {
                        is_cusp = true;
                    }
                }
            }
        }

        if is_cusp {
            knots[i].handle_type = Some(BezierHandleType::Corner);
            marked += 1;
        }
    }
    marked
}

/// Width-aware Ramer douglas-Peucker simplification (parity with `simplifyPathPoints` in
/// `vectorEngine.ts`): preserves corner anchors (`handle_type == Corner`) and sharp width
/// changes so tapered tips and stabilizer corners never get removed.
pub fn simplify_vector_knots(knots: &[VectorKnot], tolerance: f64) -> Vec<VectorKnot> {
    simplify_vector_knots_with_zoom(knots, tolerance, 1.0)
}

/// Zoom-aware variant of [`simplify_vector_knots`]: the pre-RDP cusp chord window is
/// expressed in screen pixels and converted to document units with `zoom`.
pub fn simplify_vector_knots_with_zoom(
    knots: &[VectorKnot],
    tolerance: f64,
    zoom: f64,
) -> Vec<VectorKnot> {
    simplify_vector_knots_with_zoom_and_widths(knots, tolerance, zoom, None)
}

/// Zoom-aware RDP with explicit per-knot evaluated widths (for non-baked strokes whose
/// `knot.width` is not authoritative) and an attribute-aware error metric covering width,
/// pressure, tilt and velocity so dynamics changes survive simplification.
pub fn simplify_vector_knots_with_zoom_and_widths(
    knots: &[VectorKnot],
    tolerance: f64,
    zoom: f64,
    widths: Option<&[f32]>,
) -> Vec<VectorKnot> {
    if knots.len() <= 2 || !tolerance.is_finite() || tolerance <= 0.0 {
        return knots.to_vec();
    }
    let sq_tolerance = tolerance * tolerance;

    // Pre-RDP cusp pass: runs before boundary splitting so detected apexes become
    // fixed RDP boundaries and survive simplification. Default zoom is 1.0 and the
    // chord window is 2.5 screen px (=> 2.5 doc units at zoom 1).
    let mut work: Vec<VectorKnot> = knots.to_vec();
    detect_chord_window_cusps(&mut work, zoom, 2.5);

    // Corner anchors split the stroke into fixed sub-ranges: RDP never crosses them.
    let mut boundaries: Vec<usize> = vec![0];
    for (i, k) in work.iter().enumerate() {
        if i > 0 && i < work.len() - 1 && k.handle_type == Some(BezierHandleType::Corner) {
            boundaries.push(i);
        }
    }
    let end = work.len() - 1;
    if *boundaries.last().unwrap() != end {
        boundaries.push(end);
    }

    let metric_widths: Vec<f32> = match widths {
        Some(w) if w.len() == knots.len() => w.to_vec(),
        Some(w) if w.len() == work.len() => w.to_vec(),
        _ => work.iter().map(|k| k.width).collect(),
    };

    let mut result: Vec<VectorKnot> = Vec::with_capacity(work.len());
    for pair in boundaries.windows(2) {
        let section = rdp_section(&work, &metric_widths, pair[0], pair[1], sq_tolerance);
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

/// Attribute-aware RDP error weights (Phase B). Deviations of pressure / tilt / velocity
/// from the chord interpolation are converted into document-pixel equivalents so they
/// contribute to the RDP error in the same units as geometric distance.
/// - pressure deviation 0..1 is scaled by half the reference width (a full swing is
///   as visually significant as half the pen width).
/// - tilt deviation (degrees) is scaled by `width_ref * 0.002` per degree.
/// - velocity deviation (doc px/ms) is scaled by `VELOCITY_WEIGHT_PX_PER_VEL`.
pub const PRESSURE_WEIGHT_WIDTH_FRAC: f64 = 0.5;
pub const TILT_WEIGHT_WIDTH_FRAC_PER_DEG: f64 = 0.002;
pub const VELOCITY_WEIGHT_PX_PER_VEL: f64 = 2.0;

/// Computes the combined squared RDP error for knot `p` against the chord `p1 -> p2` at
/// parameter `t`, including geometry, width (evaluated) and pressure/tilt/velocity.
#[inline]
fn rdp_error_sq(
    p: &VectorKnot,
    w: f32,
    p1: &VectorKnot,
    w1: f32,
    p2: &VectorKnot,
    w2: f32,
    t: f64,
) -> f64 {
    let proj_x = p1.x + t * (p2.x - p1.x);
    let proj_y = p1.y + t * (p2.y - p1.y);
    let d_x = p.x - proj_x;
    let d_y = p.y - proj_y;
    let proj_w = w1 as f64 + t * (w2 as f64 - w1 as f64);
    let d_w = ((w as f64) - proj_w) * 0.5;
    let mut e = d_x * d_x + d_y * d_y + d_w * d_w;

    let width_ref = (w as f64).max(proj_w).max(1.0);
    let p1f = p1.pressure as f64;
    let p2f = p2.pressure as f64;
    let pf = p.pressure as f64;
    if p.pressure.is_finite() && p1.pressure.is_finite() && p2.pressure.is_finite() {
        let proj_p = p1f + t * (p2f - p1f);
        let d_p = pf - proj_p;
        let sp = d_p * PRESSURE_WEIGHT_WIDTH_FRAC * width_ref;
        e += sp * sp;
    }

    let tilt_scale = width_ref * TILT_WEIGHT_WIDTH_FRAC_PER_DEG;
    let tx1 = p1.tilt_x.unwrap_or(0.0) as f64;
    let tx2 = p2.tilt_x.unwrap_or(0.0) as f64;
    let tx = p.tilt_x.unwrap_or(0.0) as f64;
    if p.tilt_x.is_some() || p1.tilt_x.is_some() || p2.tilt_x.is_some() {
        let proj = tx1 + t * (tx2 - tx1);
        let d = (tx - proj) * tilt_scale;
        e += d * d;
    }
    let ty1 = p1.tilt_y.unwrap_or(0.0) as f64;
    let ty2 = p2.tilt_y.unwrap_or(0.0) as f64;
    let ty = p.tilt_y.unwrap_or(0.0) as f64;
    if p.tilt_y.is_some() || p1.tilt_y.is_some() || p2.tilt_y.is_some() {
        let proj = ty1 + t * (ty2 - ty1);
        let d = (ty - proj) * tilt_scale;
        e += d * d;
    }

    if p.velocity.is_some() || p1.velocity.is_some() || p2.velocity.is_some() {
        let v1 = p1.velocity.unwrap_or(0.0) as f64;
        let v2 = p2.velocity.unwrap_or(0.0) as f64;
        let v = p.velocity.unwrap_or(0.0) as f64;
        let proj = v1 + t * (v2 - v1);
        let d = (v - proj) * VELOCITY_WEIGHT_PX_PER_VEL;
        e += d * d;
    }
    e
}

/// Iterative RDP over `[start, end]` with an attribute-aware distance metric
/// (geometry + evaluated width + pressure/tilt/velocity deviations).
fn rdp_section(
    knots: &[VectorKnot],
    widths: &[f32],
    start: usize,
    end: usize,
    sq_tolerance: f64,
) -> Vec<VectorKnot> {
    // Section-sized mask indexed by `i - start` => O(end - start + 1) instead of O(N) per section.
    let mut keep = vec![false; end - start + 1];
    keep[0] = true;
    keep[end - start] = true;
    let mut stack: Vec<(usize, usize)> = vec![(start, end)];
    while let Some((a, b)) = stack.pop() {
        if b <= a + 1 {
            continue;
        }
        let p1 = knots[a];
        let p2 = knots[b];
        let w1 = widths.get(a).copied().unwrap_or(p1.width);
        let w2 = widths.get(b).copied().unwrap_or(p2.width);
        let dx = p2.x - p1.x;
        let dy = p2.y - p1.y;
        let len_sq = dx * dx + dy * dy;
        let mut max_sq_dist = 0.0f64;
        let mut index = a;
        for i in (a + 1)..b {
            let p = knots[i];
            let w = widths.get(i).copied().unwrap_or(p.width);
            let t = if len_sq < 1e-9 {
                0.0
            } else {
                (((p.x - p1.x) * dx + (p.y - p1.y) * dy) / len_sq).clamp(0.0, 1.0)
            };
            let sq_dist = rdp_error_sq(&p, w, &p1, w1, &p2, w2, t);
            if sq_dist > max_sq_dist {
                max_sq_dist = sq_dist;
                index = i;
            }
        }
        if max_sq_dist > sq_tolerance {
            keep[index - start] = true;
            stack.push((a, index));
            stack.push((index, b));
        }
    }
    (start..=end)
        .filter(|&i| keep[i - start])
        .map(|i| knots[i])
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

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
                velocity: None,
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
                velocity: None,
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
    fn rdp_attribute_metric_keeps_pressure_spike_on_straight_line() {
        // Perfectly collinear knots: geometry alone would drop every interior point, but a
        // mid-stroke pressure spike must survive via the pressure weight in the metric.
        let mut knots: Vec<VectorKnot> = (0..=10)
            .map(|i| {
                let mut k = chord_knot(i as f64 * 10.0, 0.0);
                k.width = 20.0;
                k.pressure = 0.2;
                k
            })
            .collect();
        knots[5].pressure = 1.0;
        let widths: Vec<f32> = knots
            .iter()
            .map(|k| k.pressure * 20.0)
            .collect();
        let simplified = simplify_vector_knots_with_zoom_and_widths(&knots, 0.5, 1.0, Some(&widths));
        assert!(
            simplified.iter().any(|k| (k.x - 50.0).abs() < 1e-6),
            "pressure spike must survive RDP: {:?}",
            simplified.iter().map(|k| (k.x, k.pressure)).collect::<Vec<_>>()
        );
    }

    #[test]
    fn rdp_attribute_metric_keeps_velocity_spike() {
        let mut knots: Vec<VectorKnot> = (0..=10)
            .map(|i| {
                let mut k = chord_knot(i as f64 * 10.0, 0.0);
                k.width = 10.0;
                k.pressure = 1.0;
                k.velocity = Some(0.5);
                k
            })
            .collect();
        knots[4].velocity = Some(4.0);
        let widths: Vec<f32> = vec![10.0; knots.len()];
        let simplified = simplify_vector_knots_with_zoom_and_widths(&knots, 0.5, 1.0, Some(&widths));
        assert!(
            simplified.iter().any(|k| (k.x - 40.0).abs() < 1e-6),
            "velocity spike must survive RDP"
        );
    }

    #[test]
    fn rdp_attribute_metric_keeps_tilt_spike() {
        let mut knots: Vec<VectorKnot> = (0..=10)
            .map(|i| {
                let mut k = chord_knot(i as f64 * 10.0, 0.0);
                k.width = 20.0;
                k.pressure = 1.0;
                k.tilt_x = Some(0.0);
                k
            })
            .collect();
        knots[6].tilt_x = Some(45.0);
        let widths: Vec<f32> = vec![20.0; knots.len()];
        let simplified = simplify_vector_knots_with_zoom_and_widths(&knots, 0.5, 1.0, Some(&widths));
        assert!(
            simplified.iter().any(|k| (k.x - 60.0).abs() < 1e-6),
            "tilt spike must survive RDP"
        );
    }

    #[test]
    fn rdp_linear_attribute_signal_still_simplifies_collinear_points() {
        // Pressure ramps linearly along a straight line -> no deviation -> collinear knots drop.
        let knots: Vec<VectorKnot> = (0..=10)
            .map(|i| {
                let mut k = chord_knot(i as f64 * 10.0, 0.0);
                k.width = 10.0;
                k.pressure = i as f32 / 10.0;
                k
            })
            .collect();
        let widths: Vec<f32> = knots.iter().map(|k| k.pressure * 10.0).collect();
        let simplified = simplify_vector_knots_with_zoom_and_widths(&knots, 0.5, 1.0, Some(&widths));
        assert!(simplified.len() < knots.len(), "linear pressure must simplify");
    }

    #[test]
    fn resolve_effective_tolerance_guards_and_caps() {
        assert_eq!(resolve_effective_tolerance(f64::NAN, 1.0, 4.0), 0.0);
        assert_eq!(resolve_effective_tolerance(-1.0, 1.0, 4.0), 0.0);
        assert_eq!(resolve_effective_tolerance(f64::INFINITY, 1.0, 4.0), 0.0);
        assert_eq!(resolve_effective_tolerance(0.0, 1.0, 4.0), 0.0);
        // Zoom divides screen tolerance into document units.
        assert!((resolve_effective_tolerance(2.0, 2.0, 100.0) - 1.0).abs() < 1e-9);
        // Pen-size cap: 0.45 * pen width.
        assert!((resolve_effective_tolerance(2.0, 0.1, 2.0) - 0.9).abs() < 1e-9);
        // Bad zoom falls back to 1.0; bad pen falls back to 1.0 (cap 0.45).
        assert!((resolve_effective_tolerance(0.2, f64::NAN, 100.0) - 0.2).abs() < 1e-9);
        assert!((resolve_effective_tolerance(2.0, 1.0, 0.0) - 0.45).abs() < 1e-9);
        assert!((resolve_effective_tolerance(1.0, -5.0, 100.0) - 1.0).abs() < 1e-9);
        // Upper clamp: never exceed 1.0 canvas px even for huge brushes / low zoom.
        assert_eq!(resolve_effective_tolerance(8.0, 1.0, 1000.0), 1.0);
        assert_eq!(resolve_effective_tolerance(5.0, 0.05, 1000.0), 1.0);
        assert_eq!(resolve_effective_tolerance(0.6, 0.5, 1000.0), 1.0);
        // Pen cap still wins when tighter than the 1.0 canvas-px ceiling.
        assert!((resolve_effective_tolerance(2.0, 1.0, 2.0) - 0.9).abs() < 1e-9);
    }

    fn chord_knot(x: f64, y: f64) -> VectorKnot {
        VectorKnot {
            x,
            y,
            pressure: 1.0,
            width: 2.0,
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

    #[test]
    fn chord_window_cusp_marks_sharp_apex_and_survives_rdp() {
        // Straight along +x, then a 90-degree turn upward; spacing 5 doc units, zoom 1.
        let mut knots: Vec<VectorKnot> =
            (0..=10).map(|i| chord_knot(i as f64 * 5.0, 0.0)).collect();
        for i in 1..=10 {
            knots.push(chord_knot(50.0, i as f64 * 5.0));
        }
        let mut probe = knots.clone();
        let marked = detect_chord_window_cusps(&mut probe, 1.0, 2.5);
        assert!(marked >= 1, "sharp 90-degree cusp must be detected");
        assert_eq!(probe[10].handle_type, Some(BezierHandleType::Corner));

        let simplified = simplify_vector_knots(&knots, 2.0);
        assert!(
            simplified
                .iter()
                .any(|k| k.handle_type == Some(BezierHandleType::Corner)
                    && (k.x - 50.0).abs() < 1e-6
                    && k.y.abs() < 1e-6),
            "corner apex must survive RDP"
        );
        assert!(
            simplified.len() < knots.len(),
            "straight arms should simplify"
        );
    }

    #[test]
    fn chord_window_cusp_leaves_smooth_arc_unmarked() {
        // Smooth arc: radius 60, 6-degree steps => gentle turn per chord window.
        let knots: Vec<VectorKnot> = (0..=20)
            .map(|i| {
                let a = (i as f64 * 6.0).to_radians();
                chord_knot(60.0 * a.cos(), 60.0 * a.sin())
            })
            .collect();
        let mut probe = knots.clone();
        let marked = detect_chord_window_cusps(&mut probe, 1.0, 2.5);
        assert_eq!(marked, 0, "smooth arc must not be marked as cusp");
        for k in &probe {
            assert_ne!(k.handle_type, Some(BezierHandleType::Corner));
        }
    }

    #[test]
    fn simplify_vector_knots_unchanged_for_corner_split_path() {
        // Two straight arms meeting at a pre-marked corner: RDP output keeps the corner
        // and only collinear interior points are dropped.
        let mut knots: Vec<VectorKnot> = (0..=5).map(|i| chord_knot(i as f64 * 4.0, 0.0)).collect();
        for i in 1..=5 {
            knots.push(chord_knot(20.0, i as f64 * 4.0));
        }
        knots[5].handle_type = Some(BezierHandleType::Corner);
        let simplified = simplify_vector_knots(&knots, 0.5);
        assert_eq!(simplified.len(), 3, "only start, corner, end survive");
        assert_eq!(simplified[0].x, 0.0);
        assert_eq!(simplified[1].x, 20.0);
        assert_eq!(simplified[1].handle_type, Some(BezierHandleType::Corner));
        assert_eq!(simplified[2].y, 20.0);
    }
}
