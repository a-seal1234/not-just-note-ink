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
}