//! Central non-destructive stroke width evaluation + per-stroke geometry cache (Phase B).
//!
//! `evaluate_stroke_widths` is the single source of truth for per-knot widths:
//! - `baked_widths == true` (legacy / Pen Tool / SVG import): `knot.width` (fallback
//!   `base_width * pressure`, then `base_width`) is authoritative.
//! - `baked_widths == false` (new stylus strokes): width is derived from the raw calibrated
//!   `knot.pressure` through the pressure response curve (`brush_overrides.pressure_curve`)
//!   and then multiplied by the CSP taper size factor computed from cumulative arc length.
//!   Nothing is ever baked over `knot.width`.
//!
//! `StrokeDefaultDynamics` is the fallback brush defaults filled in from the active full brush
//! when the stroke itself lacks an override (so a stroke drawn without explicit pressure
//! overrides still reconstructs the same width).

use super::stroke::{BrushOverrides, VectorKnot, VectorStroke};
use crate::stroke::{calculate_stroke_width, evaluate_csp_taper_factors, CspTaperSettings};

/// Defaults for width evaluation when the stroke has no `brush_overrides` field for a given
/// parameter. Mirrors the parts of `NativeBrushConfig` / `StrokePipelineConfig` that affect
/// width. `None` means "use the neutral default" (use_pressure = true, min_size = 0.05,
/// gamma = 1.0, no LUT).
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StrokeDefaultDynamics {
    pub use_pressure: Option<bool>,
    pub min_size_factor: Option<f32>,
    pub pressure_curve: Option<Vec<[f32; 2]>>,
    pub taper: Option<CspTaperSettings>,
}

impl StrokeDefaultDynamics {
    pub fn from_brush(brush: &crate::brush::NativeBrushConfig) -> Self {
        Self {
            use_pressure: Some(brush.use_pressure),
            min_size_factor: Some(brush.min_size_factor),
            pressure_curve: brush.effective_pressure_curve().map(|p| p.to_vec()),
            taper: brush.taper.clone(),
        }
    }
}

#[inline]
fn resolve_pressure_curve<'a>(
    stroke: &'a VectorStroke,
    defaults: &'a StrokeDefaultDynamics,
) -> Option<&'a [[f32; 2]]> {
    let bo = stroke.brush_overrides.as_ref();
    bo.and_then(|b| b.pressure_curve.as_deref())
        .filter(|p| p.len() >= 2)
        .or_else(|| defaults.pressure_curve.as_deref().filter(|p| p.len() >= 2))
}

#[inline]
fn resolve_taper<'a>(
    stroke: &'a VectorStroke,
    defaults: &'a StrokeDefaultDynamics,
) -> Option<&'a CspTaperSettings> {
    stroke
        .brush_overrides
        .as_ref()
        .and_then(|b| b.taper.as_ref())
        .filter(|t| t.is_active())
        .or_else(|| defaults.taper.as_ref().filter(|t| t.is_active()))
}

/// Evaluates the per-knot effective width for `stroke`, returning one `f32` per knot in the
/// same order as `stroke.knots`.
///
/// - `baked_widths == true`: `knot.width` when positive/finite, else `base_width * pressure`,
///   else `base_width`, clamped to `[0, 1000]`.
/// - `baked_widths == false`: derived from calibrated `knot.pressure` through the pressure
///   response (`calculate_stroke_width`, gamma 1.0 — calibration already happened upstream),
///   then multiplied by the CSP taper size factor (in/out spans, speed scaling, sharpness),
///   clamped to `[0, 1000]`.
pub fn evaluate_stroke_widths(
    stroke: &VectorStroke,
    defaults: &StrokeDefaultDynamics,
) -> Vec<f32> {
    let n = stroke.knots.len();
    if n == 0 {
        return Vec::new();
    }
    let base = if stroke.base_width.is_finite() {
        stroke.base_width.max(0.0)
    } else {
        0.0
    };

    if stroke.baked_widths {
        return stroke
            .knots
            .iter()
            .map(|k| legacy_knot_width(k, base))
            .collect();
    }

    let bo = stroke.brush_overrides.as_ref();
    let use_pressure = bo
        .and_then(|b| b.use_pressure)
        .or(defaults.use_pressure)
        .unwrap_or(true);
    let min_size_factor = bo
        .and_then(|b| b.min_size_factor)
        .or(defaults.min_size_factor)
        .unwrap_or(0.05);
    let lut = resolve_pressure_curve(stroke, defaults)
        .filter(|pts| pts.len() >= 2)
        .map(crate::stroke::CompiledCurveLut::compile);

    let mut widths: Vec<f32> = Vec::with_capacity(n);
    for k in &stroke.knots {
        let p = if k.pressure.is_finite() {
            k.pressure.clamp(0.0, 1.0)
        } else {
            0.0
        };
        let w = calculate_stroke_width(p, base, use_pressure, min_size_factor, 1.0, lut.as_ref());
        widths.push(w.clamp(0.0, 1000.0));
    }

    // Apply CSP taper by cumulative arc length (only when taper is active and affects size).
    if let Some(taper) = resolve_taper(stroke, defaults) {
        if taper.affect_size && n >= 2 {
            let mut cum = Vec::with_capacity(n);
            let mut s = 0.0f64;
            cum.push(0.0f64);
            for i in 1..n {
                s += (stroke.knots[i].x - stroke.knots[i - 1].x)
                    .hypot(stroke.knots[i].y - stroke.knots[i - 1].y);
                cum.push(s);
            }
            let total_len = cum[n - 1];
            // Exit velocity for `in_out_by_speed`: last knot's persisted velocity (doc px/ms).
            let exit_vel = stroke
                .knots
                .last()
                .and_then(|k| k.velocity)
                .filter(|v| v.is_finite())
                .map(f64::from)
                .unwrap_or(0.0);
            if total_len > 1e-9 {
                for (i, w) in widths.iter_mut().enumerate() {
                    let f = evaluate_csp_taper_factors(taper, cum[i], Some(total_len), exit_vel);
                    *w = (*w * f.size).clamp(0.0, 1000.0);
                }
            }
        }
    }

    widths
}

#[inline]
fn legacy_knot_width(k: &VectorKnot, base_width: f32) -> f32 {
    let raw = if k.width > 0.0 && k.width.is_finite() {
        k.width
    } else if base_width > 0.0 && base_width.is_finite() {
        // Parity with TS `resolveKnotWidth`: fallback is `baseWidth * pressure`
        // (pressure defaults to 1 when absent/non-finite).
        let p = if k.pressure.is_finite() {
            k.pressure.clamp(0.0, 1.0)
        } else {
            1.0
        };
        base_width * p
    } else {
        1.0
    };
    raw.clamp(0.0, 1000.0)
}

/// Builds a duplicate of `stroke` with `knot.width` populated from `evaluate_stroke_widths`.
/// Used by consumers that operate on baked knots (e.g. Bezier outline / PDF tessellation) and
/// by the legacy in-flight/pen paths. Not used for storage of non-baked strokes.
pub fn with_evaluated_widths(
    stroke: &VectorStroke,
    defaults: &StrokeDefaultDynamics,
) -> VectorStroke {
    if stroke.baked_widths {
        return stroke.clone();
    }
    let widths = evaluate_stroke_widths(stroke, defaults);
    let mut s = stroke.clone();
    for (k, w) in s.knots.iter_mut().zip(widths) {
        k.width = w;
    }
    s
}

/// Smallest positive safe default for a knot width when everything is zero/NaN.
pub const MIN_EVALUATED_WIDTH: f32 = 0.0;

/// Convenience: resolves the width list for a stroke that may carry its own dynamics and
/// optional external defaults. `defaults` is typically the active brush's dynamics.
pub fn stroke_width_resolver(
    stroke: &VectorStroke,
    defaults: Option<&StrokeDefaultDynamics>,
) -> Vec<f32> {
    match defaults {
        Some(d) => evaluate_stroke_widths(stroke, d),
        None => evaluate_stroke_widths(stroke, &StrokeDefaultDynamics::default()),
    }
}

/// Merges per-stroke brush overrides into a derived `BrushOverrides` for parent propagation.
pub fn merge_overrides(base: Option<&BrushOverrides>, patch: &BrushOverrides) -> BrushOverrides {
    let mut out = base.cloned().unwrap_or_default();
    if patch.hardness.is_some() {
        out.hardness = patch.hardness;
    }
    if patch.spacing.is_some() {
        out.spacing = patch.spacing;
    }
    if patch.taper_start.is_some() {
        out.taper_start = patch.taper_start;
    }
    if patch.taper_end.is_some() {
        out.taper_end = patch.taper_end;
    }
    if patch.pressure_min.is_some() {
        out.pressure_min = patch.pressure_min;
    }
    if patch.pressure_max.is_some() {
        out.pressure_max = patch.pressure_max;
    }
    if patch.stabilization.is_some() {
        out.stabilization = patch.stabilization;
    }
    if patch.taper.is_some() {
        out.taper = patch.taper.clone();
    }
    if patch.use_pressure.is_some() {
        out.use_pressure = patch.use_pressure;
    }
    if patch.min_size_factor.is_some() {
        out.min_size_factor = patch.min_size_factor;
    }
    if patch.pressure_curve_gamma.is_some() {
        out.pressure_curve_gamma = patch.pressure_curve_gamma;
    }
    if patch.pressure_input_min.is_some() {
        out.pressure_input_min = patch.pressure_input_min;
    }
    if patch.pressure_input_max.is_some() {
        out.pressure_input_max = patch.pressure_input_max;
    }
    if patch.pressure_curve.is_some() {
        out.pressure_curve = patch.pressure_curve.clone();
    }
    if patch.ignore_global_pressure_curve.is_some() {
        out.ignore_global_pressure_curve = patch.ignore_global_pressure_curve;
    }
    if patch.extra.is_some() {
        out.extra = patch.extra.clone();
    }
    out
}


/// World-space AABB of `knots` after `transform`, padded by half the largest evaluated
/// width (plus the base width as a safety floor).
pub fn compute_world_bounds_with_widths(
    knots: &[VectorKnot],
    transform: &[f64; 6],
    widths: &[f32],
    base_width: f32,
) -> crate::vector::stroke::Bounds {
    use crate::vector::stroke::Bounds;
    if knots.is_empty() {
        return Bounds::default();
    }
    let scale = transform[0]
        .hypot(transform[1])
        .max(transform[2].hypot(transform[3]))
        .max(1e-6);
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut max_half_w = (base_width.max(0.0) as f64) * 0.5;
    for (i, k) in knots.iter().enumerate() {
        let (wx, wy) = apply_affine(transform, k.x, k.y);
        if wx < min_x { min_x = wx; }
        if wy < min_y { min_y = wy; }
        if wx > max_x { max_x = wx; }
        if wy > max_y { max_y = wy; }
        let w = widths.get(i).copied().unwrap_or(k.width);
        let hw = (w.max(0.0) as f64) * 0.5;
        if hw > max_half_w { max_half_w = hw; }
    }
    let pad = max_half_w * scale;
    Bounds {
        min_x: min_x - pad,
        min_y: min_y - pad,
        max_x: max_x + pad,
        max_y: max_y + pad,
    }
}

/// World-space AABB of a stroke using its evaluated (non-destructive) widths.
pub fn stroke_world_bounds(
    stroke: &VectorStroke,
    defaults: &StrokeDefaultDynamics,
) -> crate::vector::stroke::Bounds {
    let widths = evaluate_stroke_widths(stroke, defaults);
    compute_world_bounds_with_widths(&stroke.knots, &stroke.transform, &widths, stroke.base_width)
}

#[inline]
fn apply_affine(t: &[f64; 6], x: f64, y: f64) -> (f64, f64) {
    (t[0] * x + t[2] * y + t[4], t[1] * x + t[3] * y + t[5])
}


/// Returns a copy of `stroke.knots` with each `knot.width` replaced by the evaluated width.
/// Consumers that walk `VectorKnot::width` (bounds, hit-test, mesh, outlines, PDF) can use
/// this so baked and non-baked strokes resolve through one path.
pub fn knots_with_evaluated_widths(
    stroke: &VectorStroke,
    defaults: &StrokeDefaultDynamics,
) -> (Vec<VectorKnot>, Vec<f32>) {
    let widths = evaluate_stroke_widths(stroke, defaults);
    let knots = stroke
        .knots
        .iter()
        .zip(widths.iter())
        .map(|(k, &w)| {
            let mut kk = *k;
            kk.width = w;
            kk
        })
        .collect();
    (knots, widths)
}


/// World-space AABB for a committed stroke using its evaluated widths and the layer's
/// brush defaults. Used by render/viewport culling and hit-testing.
pub fn compute_stroke_bounds(
    stroke: &VectorStroke,
    defaults: &StrokeDefaultDynamics,
) -> crate::vector::stroke::Bounds {
    if stroke.baked_widths {
        // Legacy fast path: identical to `compute_world_bounds` using `knot.width`.
        compute_world_bounds_with_widths(&stroke.knots, &stroke.transform, &[], stroke.base_width)
    } else {
        stroke_world_bounds(stroke, defaults)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stroke::CspTaperSettings;
    use crate::vector::stroke::{identity_transform, Bounds, VectorStroke, VectorTool};

    fn knot(x: f64, pressure: f32, width: f32) -> VectorKnot {
        VectorKnot {
            x,
            y: 0.0,
            pressure,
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

    fn stroke_with(knots: Vec<VectorKnot>, baked: bool, overrides: Option<BrushOverrides>) -> VectorStroke {
        VectorStroke {
            vec_num: 0,
            layer_id: "l".into(),
            parent_id: None,
            name: None,
            visible: true,
            locked: false,
            tool: VectorTool::Brush,
            curve_type: Default::default(),
            closed: false,
            color: "#000".into(),
            fill_color: None,
            base_width: 10.0,
            opacity: 1.0,
            cap_style: Default::default(),
            join_style: Default::default(),
            miter_limit: None,
            brush_id: None,
            brush_hash: None,
            asset_hash: None,
            active_mask_hash: None,
            brush_overrides: overrides,
            seed: None,
            draw_zoom: None,
            baked_widths: baked,
            knots,
            transform: identity_transform(),
            bounds: Bounds::default(),
            rev: 0,
        }
    }

    #[test]
    fn baked_stroke_uses_knot_width_and_legacy_fallback() {
        let s = stroke_with(
            vec![knot(0.0, 0.5, 7.0), knot(10.0, 0.5, 0.0)],
            true,
            None,
        );
        let w = evaluate_stroke_widths(&s, &StrokeDefaultDynamics::default());
        assert_eq!(w[0], 7.0);
        // Zero width falls back to base_width * pressure (TS resolveKnotWidth parity).
        assert!((w[1] - 5.0).abs() < 1e-5);
    }

    #[test]
    fn non_baked_stroke_derives_pressure_and_taper_without_mutating_knot_width() {
        let mut ks: Vec<VectorKnot> = (0..=20)
            .map(|i| {
                let mut k = knot(i as f64 * 10.0, if i == 0 || i == 20 { 0.25 } else { 1.0 }, 123.0);
                k.velocity = Some(0.5);
                k
            })
            .collect();
        ks[10].pressure = 0.5;
        let taper = CspTaperSettings {
            use_in: true,
            in_length: 50.0,
            use_out: true,
            out_length: 50.0,
            ..Default::default()
        };
        let bo = BrushOverrides {
            taper: Some(taper),
            use_pressure: Some(true),
            min_size_factor: Some(0.0),
            ..Default::default()
        };
        let s = stroke_with(ks, false, Some(bo));
        let w = evaluate_stroke_widths(&s, &StrokeDefaultDynamics::default());
        // Pressure 1.0 in middle => 10.0; pressure 0.5 => 5.0.
        assert!((w[10] - 5.0).abs() < 1e-4, "mid pressure width: {}", w[10]);
        assert!((w[15] - 10.0).abs() < 1e-4, "full pressure width: {}", w[15]);
        // Taper tips are strictly smaller than the body.
        assert!(w[0] < w[10], "head should taper: {} vs {}", w[0], w[10]);
        assert!(w[20] < w[10], "tail should taper: {} vs {}", w[20], w[10]);
        // Original knot.width untouched (non-destructive).
        assert_eq!(s.knots[10].width, 123.0);
    }

    #[test]
    fn non_baked_use_pressure_false_is_constant_base() {
        let bo = BrushOverrides {
            use_pressure: Some(false),
            ..Default::default()
        };
        let s = stroke_with(
            vec![knot(0.0, 0.1, 0.0), knot(10.0, 0.9, 0.0)],
            false,
            Some(bo),
        );
        let w = evaluate_stroke_widths(&s, &StrokeDefaultDynamics::default());
        assert!((w[0] - 10.0).abs() < 1e-4);
        assert!((w[1] - 10.0).abs() < 1e-4);
    }

    #[test]
    fn non_baked_pressure_curve_lut_modulates_width() {
        let mut bo = BrushOverrides::default();
        bo.pressure_curve = Some(vec![[0.0, 0.0], [0.5, 0.1], [1.0, 1.0]]);
        bo.min_size_factor = Some(0.0);
        let s = stroke_with(
            vec![knot(0.0, 0.5, 0.0), knot(10.0, 1.0, 0.0)],
            false,
            Some(bo),
        );
        let w = evaluate_stroke_widths(&s, &StrokeDefaultDynamics::default());
        // Curve maps 0.5 -> 0.1, so width ~= 1.0 vs 10.0 at full pressure.
        assert!(w[0] < 3.0, "LUT should pinch mid pressure: {}", w[0]);
        assert!((w[1] - 10.0).abs() < 1e-4);
    }

    #[test]
    fn non_baked_in_out_by_speed_scales_tail() {
        let taper = CspTaperSettings {
            use_out: true,
            out_length: 50.0,
            in_out_by_speed: true,
            ..Default::default()
        };
        let mut ks: Vec<VectorKnot> = (0..=20)
            .map(|i| knot(i as f64 * 10.0, 1.0, 0.0))
            .collect();
        ks[20].velocity = Some(2.0); // fast exit => longer tail
        let bo = BrushOverrides {
            taper: Some(taper.clone()),
            use_pressure: Some(true),
            min_size_factor: Some(0.0),
            ..Default::default()
        };
        let fast = stroke_with(ks.clone(), false, Some(bo.clone()));
        let w_fast = evaluate_stroke_widths(&fast, &StrokeDefaultDynamics::default());
        ks[20].velocity = Some(0.0);
        let slow = stroke_with(ks, false, Some(bo));
        let w_slow = evaluate_stroke_widths(&slow, &StrokeDefaultDynamics::default());
        // A faster exit extends the ending taper so the knot before the tip is thinner.
        assert!(w_fast[18] < w_slow[18], "fast exit should widen taper zone: {} vs {}", w_fast[18], w_slow[18]);
    }

    #[test]
    fn stroke_bounds_expand_with_evaluated_taper() {
        let taper = CspTaperSettings {
            use_in: false,
            use_out: false,
            ..Default::default()
        };
        let mut ks: Vec<VectorKnot> = (0..5)
            .map(|i| knot(i as f64 * 10.0, 1.0, 0.0))
            .collect();
        ks[2].pressure = 1.0;
        let bo = BrushOverrides {
            taper: Some(taper),
            use_pressure: Some(true),
            min_size_factor: Some(0.0),
            ..Default::default()
        };
        let s = stroke_with(ks, false, Some(bo));
        let b = stroke_world_bounds(&s, &StrokeDefaultDynamics::default());
        assert!(b.max_x >= 44.0, "bounds include half width: {}", b.max_x);
    }
}
