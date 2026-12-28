//! Full CSP Multi-Sensor & Brush Dynamics Evaluator (`dynamics.rs`).
//!
//! Ports from `src/engine/BrushEngine.ts`:
//! - `compute_csp_tilt_magnitude` (spherical stylus tilt in `[0, 1]`)
//! - `evaluate_csp_sensor` (pressure + tilt + velocity + distance + random, all with curves/inverts)
//! - `compute_tip_stamp_dimensions` (`thickness` + `thicknessVertical` + natural tip aspect)
//! - `compute_elliptical_step_distance` + angular-sweep stepping
//! - `compute_gap_adjusted_alpha` (`adjustDensityByGap`)
//! - All 7 `CspAngleDynamicsMode`s
//! - All 6 `CspSubTipOrder`s & `flipH`/`flipV` (`none`/`random`/`alternate`)
//! - HSV + warm/cool temperature + FG/BG color dynamics (per-stroke & per-dab)
//! - Multi-axis jitter (`count` 1..10, `scatter`, `scatterBothAxes`, `sizeJitter`, `angleJitter`,
//!   `roundnessJitter`, `flowJitter`) & `CspSpraySettings` particle emitter
//! - Outputs packed GPU `GpuBrushDab` instances (80 bytes, 16-byte aligned) ready for
//!   zero-copy upload to DX12 instanced vertex/storage buffers.

use super::config::{
    BrushDynamics, ColorChangeTarget, CspAngleDynamicsMode, CspSensorConfig, CspSubTipOrder,
    CspTipFlipMode, NativeBrushConfig,
};
use super::prng::Xoshiro256StarStar;
use crate::stroke::{
    evaluate_csp_taper_factors, ArcLengthResampler, CompiledCurveLut, CubicBezierSegment,
    StrokePoint,
};
use bytemuck::{Pod, Zeroable};

/// Minimum rasterized dab half-extent in document px (mirrors `MIN_DAB_HALF_PX` in
/// `SUBPIXEL_FOOTPRINT_WGSL`). Thinner dabs keep their exact coverage via an alpha gain.
pub const MIN_DAB_HALF_PX: f32 = 0.7;

/// Packed GPU instanced brush dab (`80 bytes`, five `vec4<f32>` attributes).
#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
pub struct GpuBrushDab {
    /// `[center_x_doc, center_y_doc, half_w_doc, half_h_doc]`
    pub pos_size: [f32; 4],
    /// `[cos_theta, sin_theta, sub_tip_layer_f32, hardness]`
    pub rot_tip: [f32; 4],
    /// `[fg_r, fg_g, fg_b, dab_alpha]` (straight RGB + premult alpha multiplier)
    pub color_rgba: [f32; 4],
    /// `[bg_r, bg_g, bg_b, grain_strength]` (BG color for dual-tone tips + effective per-dab grain)
    pub bg_grain: [f32; 4],
    /// `[flip_x_sign * opacity_ceiling, flip_y_sign, pressure, stroke_angle_rad]`
    ///
    /// Sign of `extra[0]` encodes horizontal tip flip (`+1` or `-1`); `abs(extra[0])` encodes the
    /// per-dab stroke Opacity ceiling (`0.004..=1.0`, default `1.0` = uncapped).
    pub extra: [f32; 4],
}

impl GpuBrushDab {
    #[inline]
    pub fn flip_x_sign(&self) -> f32 {
        if self.extra[0] < 0.0 {
            -1.0
        } else {
            1.0
        }
    }

    #[inline]
    pub fn opacity_ceiling(&self) -> f32 {
        self.extra[0].abs().clamp(0.004, 1.0)
    }

    /// Axis-aligned document-space bounding box `(min_x, min_y, max_x, max_y)` including
    /// dynamic anti-aliasing & filter margin (covers up to `aa_level = 3` quad pad).
    #[inline]
    pub fn doc_bounds(&self) -> (f32, f32, f32, f32) {
        let cx = self.pos_size[0];
        let cy = self.pos_size[1];
        // Sub-pixel dabs are rasterized at the shaders' area-preserving minimum footprint.
        let hw = self.pos_size[2].abs().max(MIN_DAB_HALF_PX);
        let hh = self.pos_size[3].abs().max(MIN_DAB_HALF_PX);
        let c = self.rot_tip[0].abs();
        let s = self.rot_tip[1].abs();
        let ex = hw * c + hh * s + 3.0;
        let ey = hw * s + hh * c + 3.0;
        (cx - ex, cy - ey, cx + ex, cy + ey)
    }
}

/// Per-dab physical telemetry side-channel recorded 1:1 with [`GpuBrushDab`] instances so
/// ColorMixingStamp & Natural Paint sensors receive exact tilt, screen velocity, arc distance,
/// un-scattered spine step distance, and CSP taper multipliers.
#[derive(Debug, Clone, Copy)]
pub struct DabPaintTelemetry {
    pub tilt_mag: f32,
    pub velocity_screen: f32,
    pub arc_distance: f32,
    pub spine_step_dist: f32,
    pub taper_amount: f32,
    pub taper_density: f32,
    pub taper_load: f32,
}

impl Default for DabPaintTelemetry {
    fn default() -> Self {
        Self {
            tilt_mag: 0.0,
            velocity_screen: 0.0,
            arc_distance: 0.0,
            spine_step_dist: 0.0,
            taper_amount: 1.0,
            taper_density: 1.0,
            taper_load: 1.0,
        }
    }
}

/// Computes CSP spherical stylus tilt magnitude in `[0.0, 1.0]` from `tilt_x`, `tilt_y` in degrees `[-90, 90]`.
#[inline]
pub fn compute_csp_tilt_magnitude(tilt_x_deg: f32, tilt_y_deg: f32) -> f32 {
    let tx = (tilt_x_deg.clamp(-89.0, 89.0)).to_radians();
    let ty = (tilt_y_deg.clamp(-89.0, 89.0)).to_radians();
    let sx = tx.sin();
    let sy = ty.sin();
    let mag = (sx * sx + sy * sy).sqrt();
    // Normalize smoothly against 75-degree max practical stylus tilt
    (mag / 75.0f32.to_radians().sin()).clamp(0.0, 1.0)
}

/// Computes stylus tilt azimuth angle in radians (`atan2(tilt_y, tilt_x)`).
#[inline]
pub fn compute_tilt_azimuth_rad(tilt_x_deg: f32, tilt_y_deg: f32) -> f32 {
    if tilt_x_deg.abs() < 0.5 && tilt_y_deg.abs() < 0.5 {
        return 0.0;
    }
    tilt_y_deg.atan2(tilt_x_deg)
}

/// Pre-compiled curve LUTs for a [`CspSensorConfig`] so per-dab evaluation is O(1).
#[derive(Debug, Clone, Default)]
pub struct CompiledSensorLuts {
    pub pressure_lut: Option<CompiledCurveLut>,
    pub tilt_lut: Option<CompiledCurveLut>,
    pub velocity_lut: Option<CompiledCurveLut>,
}

impl CompiledSensorLuts {
    pub fn from_sensor(sensor: Option<&CspSensorConfig>) -> Self {
        Self::from_sensor_with_fallback(sensor, None)
    }

    pub fn from_sensor_with_fallback(
        sensor: Option<&CspSensorConfig>,
        fallback_pressure_lut: Option<&CompiledCurveLut>,
    ) -> Self {
        let Some(s) = sensor else {
            return Self::default();
        };
        let pressure_lut = s
            .pressure_curve
            .as_ref()
            .filter(|c| c.len() >= 2)
            .map(|c| CompiledCurveLut::compile(c))
            .or_else(|| fallback_pressure_lut.cloned());
        Self {
            pressure_lut,
            tilt_lut: s
                .tilt_curve
                .as_ref()
                .filter(|c| c.len() >= 2)
                .map(|c| CompiledCurveLut::compile(c)),
            velocity_lut: s
                .velocity_curve
                .as_ref()
                .filter(|c| c.len() >= 2)
                .map(|c| CompiledCurveLut::compile(c)),
        }
    }
}

/// Evaluates a multi-axis [`CspSensorConfig`] returning a combined multiplier.
///
/// Supports CSP `tilt_min..tilt_max` enlargement ceilings (e.g. `tilt_min: 1.0, tilt_max: 1.5`
/// for pen tilt swell on G-Pen, Real G-Pen, Rough Pen, and Sumi Brush Pen).
#[allow(clippy::too_many_arguments)]
pub fn evaluate_csp_sensor(
    sensor: &CspSensorConfig,
    luts: Option<&CompiledSensorLuts>,
    pressure: f32,
    tilt_mag: f32,
    velocity_doc_per_ms: f32,
    arc_distance_doc: f32,
    rand_01: f32,
) -> f32 {
    evaluate_csp_sensor_channels(
        sensor,
        luts,
        pressure,
        tilt_mag,
        velocity_doc_per_ms,
        arc_distance_doc,
        rand_01,
        false,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn evaluate_csp_sensor_channels(
    sensor: &CspSensorConfig,
    luts: Option<&CompiledSensorLuts>,
    pressure: f32,
    tilt_mag: f32,
    velocity_doc_per_ms: f32,
    arc_distance_doc: f32,
    rand_01: f32,
    skip_pressure: bool,
) -> f32 {
    let mut factor = 1.0f32;
    let mut max_cap = 1.0f32;

    if !skip_pressure && sensor.use_pressure {
        let raw = pressure.clamp(0.0, 1.0);
        let mapped = luts
            .and_then(|l| l.pressure_lut.as_ref())
            .map(|lut| lut.evaluate(raw))
            .unwrap_or(raw);
        let lo = sensor.pressure_min.clamp(0.0, 1.0);
        factor *= lo + (1.0 - lo) * mapped;
    }

    if sensor.use_tilt {
        let raw_mag = tilt_mag.clamp(0.0, 1.0);
        // Bypass tilt scaling when no stylus tilt is present (mouse / upright zero-tilt hardware)
        if raw_mag > 1e-4 {
            let has_tilt_curve = luts.and_then(|l| l.tilt_lut.as_ref()).is_some()
                || sensor.tilt_curve.as_ref().is_some_and(|c| c.len() >= 2);
            // CSP tilt curves (`tilt_curve` present, e.g. G-Pen, Real G-Pen, Rough Pen, .sut)
            // are authored in CSP altitude convention: x = 0 (flat/90°) .. x = 1 (upright/0°).
            // Linear tilt-without-curve presets (built-in Sketch/Pencil & unit tests) use raw
            // inclination magnitude: 0 = upright -> tilt_min, 1 = flat -> tilt_max.
            let mut input_t = if has_tilt_curve {
                1.0 - raw_mag
            } else {
                raw_mag
            };
            if sensor.tilt_invert {
                input_t = 1.0 - input_t;
            }
            let mapped = if let Some(lut) = luts.and_then(|l| l.tilt_lut.as_ref()) {
                lut.evaluate(input_t)
            } else if let Some(curve) = sensor.tilt_curve.as_ref().filter(|c| c.len() >= 2) {
                crate::stroke::evaluate_fast_spline(curve, input_t)
            } else {
                input_t
            };
            let lo = sensor.tilt_min.clamp(0.0, 10.0);
            let hi = if sensor.tilt_max > 0.0 {
                sensor.tilt_max.clamp(lo, 10.0)
            } else {
                1.0f32.max(lo)
            };
            factor *= lo + (hi - lo) * mapped;
            max_cap = max_cap.max(hi);
        }
    }

    if sensor.use_velocity {
        // Normalize velocity (`px/ms`) against CSP ~2.5 px/ms fast gesture reference
        let mut raw = (velocity_doc_per_ms / 2.5).clamp(0.0, 1.0);
        if sensor.velocity_invert {
            raw = 1.0 - raw;
        }
        let mapped = luts
            .and_then(|l| l.velocity_lut.as_ref())
            .map(|lut| lut.evaluate(raw))
            .unwrap_or(raw);
        let lo = sensor.velocity_min.clamp(0.0, 1.0);
        factor *= lo + (1.0 - lo) * mapped;
    }

    if sensor.use_random {
        let lo = sensor.random_min.clamp(0.0, 1.0);
        factor *= lo + (1.0 - lo) * rand_01.clamp(0.0, 1.0);
    }

    if sensor.use_distance {
        let max_d = sensor.distance_max_px.max(1.0);
        let mut raw = (arc_distance_doc / max_d).clamp(0.0, 1.0);
        if sensor.distance_invert {
            raw = 1.0 - raw;
        }
        let lo = sensor.distance_min.clamp(0.0, 1.0);
        factor *= lo + (1.0 - lo) * raw;
    }

    factor.clamp(0.0, max_cap)
}

/// Computes stamp half-extents `(half_w, half_h)` preserving tip natural aspect ratio
/// (`tip_w / tip_h`), CSP `thickness` (`0.05..=20.0`, matching `brushMath.ts` `maxRaw`
/// normalization so `Rough Pen` `1.5` and `.sut` tips up to `2000%` are never squashed),
/// and `thickness_vertical`.
#[inline]
pub fn compute_tip_stamp_dimensions(
    diameter: f32,
    thickness: f32,
    thickness_vertical: bool,
    tip_aspect_w_over_h: f32,
) -> (f32, f32) {
    let d = diameter.max(0.25);
    let eff_thick = thickness.clamp(0.05, 20.0);
    let safe_w = tip_aspect_w_over_h.clamp(0.05, 20.0);
    let safe_h = 1.0f32;

    let raw_w = if thickness_vertical {
        safe_w * eff_thick
    } else {
        safe_w
    };
    let raw_h = if thickness_vertical {
        safe_h
    } else {
        safe_h * eff_thick
    };
    let max_raw = raw_w.max(raw_h).max(1e-4);
    let w = (d * raw_w) / max_raw;
    let h = (d * raw_h) / max_raw;

    ((w * 0.5).max(0.125), (h * 0.5).max(0.125))
}

/// Computes CSP-accurate elliptical step distance projected along the stroke direction so
/// flat/calligraphy/chisel tips step cleanly without scalloping along either axis.
#[inline]
pub fn compute_elliptical_step_distance(
    half_w: f32,
    half_h: f32,
    spacing_ratio: f32,
    stroke_angle_rad: f64,
    tip_angle_rad: f64,
) -> f64 {
    let rel = stroke_angle_rad - tip_angle_rad;
    let c = rel.cos();
    let s = rel.sin();
    let rx = (half_w as f64).max(0.25);
    let ry = (half_h as f64).max(0.25);
    // Support radius of rotated ellipse along stroke tangent
    let proj_radius = ((rx * c).powi(2) + (ry * s).powi(2)).sqrt();
    let eff_diam = proj_radius * 2.0;
    (eff_diam * (spacing_ratio as f64).clamp(0.01, 4.0)).max(0.35)
}

/// Computes CSP `adjustDensityByGap` per-dab alpha compensation.
#[inline]
pub fn compute_gap_adjusted_alpha(
    base_alpha: f32,
    spacing_ratio: f32,
    adjust_by_gap: bool,
) -> f32 {
    let a = base_alpha.clamp(0.0, 1.0);
    if !adjust_by_gap || a >= 0.995 || a <= 0.001 {
        return a;
    }
    // Reference CSP overlap factor calibrated at spacing = 0.25
    let ref_spacing = 0.25f32;
    let ratio = (spacing_ratio.clamp(0.02, 2.0) / ref_spacing).clamp(0.08, 4.0);
    (1.0 - (1.0 - a).powf(ratio)).clamp(0.004, 1.0)
}

/// Resolves horizontal and vertical flip signs (`+1.0` or `-1.0`).
#[inline]
pub fn resolve_tip_flip_signs(
    flip_h: CspTipFlipMode,
    flip_v: CspTipFlipMode,
    dab_index: u32,
    rand_h: f32,
    rand_v: f32,
) -> (f32, f32) {
    let sx = match flip_h {
        CspTipFlipMode::None => 1.0,
        CspTipFlipMode::Random => {
            if rand_h < 0.5 {
                -1.0
            } else {
                1.0
            }
        }
        CspTipFlipMode::Alternate => {
            if dab_index % 2 == 1 {
                -1.0
            } else {
                1.0
            }
        }
    };
    let sy = match flip_v {
        CspTipFlipMode::None => 1.0,
        CspTipFlipMode::Random => {
            if rand_v < 0.5 {
                -1.0
            } else {
                1.0
            }
        }
        CspTipFlipMode::Alternate => {
            if (dab_index / 2) % 2 == 1 {
                -1.0
            } else {
                1.0
            }
        }
    };
    (sx, sy)
}

/// Selects the active sub-tip layer index across all 6 CSP `subTipOrder` modes.
#[inline]
pub fn select_sub_tip_index(
    count: usize,
    order: CspSubTipOrder,
    dab_index: u32,
    last_idx: usize,
    stroke_angle_rad: f64,
    rand_val: f32,
) -> usize {
    if count <= 1 {
        return 0;
    }
    match order {
        CspSubTipOrder::Sequential => (dab_index as usize) % count,
        CspSubTipOrder::Reverse => {
            let i = (dab_index as usize) % count;
            count - 1 - i
        }
        CspSubTipOrder::Random => ((rand_val.clamp(0.0, 0.9999) * count as f32) as usize).min(count - 1),
        CspSubTipOrder::RandomNoRepeat => {
            let raw = ((rand_val.clamp(0.0, 0.9999) * (count - 1) as f32) as usize).min(count - 2);
            if raw >= last_idx {
                (raw + 1) % count
            } else {
                raw
            }
        }
        CspSubTipOrder::Once => (dab_index as usize).min(count - 1),
        CspSubTipOrder::Direction => {
            let norm = (stroke_angle_rad.rem_euclid(std::f64::consts::TAU)
                / std::f64::consts::TAU) as f32;
            ((norm * count as f32) as usize).min(count - 1)
        }
    }
}

/// Resolves dab rotation in radians across all 7 CSP `angleDynamics` modes.
#[allow(clippy::too_many_arguments)]
pub fn resolve_dab_angle_rad(
    base_angle_deg: f32,
    mode: CspAngleDynamicsMode,
    rotation_random_scale: f32,
    angle_jitter: f32,
    stroke_angle_rad: f64,
    initial_angle_rad: f64,
    tilt_x: f32,
    tilt_y: f32,
    twist_deg: f32,
    rand_signed: f32,
) -> f64 {
    resolve_dab_angle_rad_independent(
        base_angle_deg,
        mode,
        rotation_random_scale,
        angle_jitter,
        stroke_angle_rad,
        initial_angle_rad,
        tilt_x,
        tilt_y,
        twist_deg,
        rand_signed,
        rand_signed,
    )
}

/// Resolves dab rotation using independent random draws for `Random`/`DirectionRandom` mode
/// and `angle_jitter` so combined randomization is never artificially correlated.
#[allow(clippy::too_many_arguments)]
pub fn resolve_dab_angle_rad_independent(
    base_angle_deg: f32,
    mode: CspAngleDynamicsMode,
    rotation_random_scale: f32,
    angle_jitter: f32,
    stroke_angle_rad: f64,
    initial_angle_rad: f64,
    tilt_x: f32,
    tilt_y: f32,
    twist_deg: f32,
    rand_mode_signed: f32,
    rand_jitter_signed: f32,
) -> f64 {
    let base = (base_angle_deg as f64).to_radians();
    let dyn_rad = match mode {
        CspAngleDynamicsMode::None => 0.0,
        CspAngleDynamicsMode::InitialDirection => initial_angle_rad,
        CspAngleDynamicsMode::Direction => stroke_angle_rad,
        CspAngleDynamicsMode::Tilt => compute_tilt_azimuth_rad(tilt_x, tilt_y) as f64,
        CspAngleDynamicsMode::Twist => (twist_deg as f64).to_radians(),
        CspAngleDynamicsMode::Random => {
            let scale = if rotation_random_scale > 0.001 {
                rotation_random_scale as f64
            } else {
                1.0
            };
            (rand_mode_signed as f64) * std::f64::consts::PI * scale
        }
        CspAngleDynamicsMode::DirectionRandom => {
            let scale = rotation_random_scale.clamp(0.0, 1.0) as f64;
            stroke_angle_rad + (rand_mode_signed as f64) * std::f64::consts::PI * scale
        }
    };
    let jitter_rad =
        (rand_jitter_signed as f64) * std::f64::consts::PI * (angle_jitter.clamp(0.0, 1.0) as f64);
    base + dyn_rad + jitter_rad
}

/// RGB `(0..=1)` -> HSV `(h in 0..=1, s in 0..=1, v in 0..=1)`.
#[inline]
fn rgb_to_hsv(rgb: [f32; 3]) -> [f32; 3] {
    let r = rgb[0].clamp(0.0, 1.0);
    let g = rgb[1].clamp(0.0, 1.0);
    let b = rgb[2].clamp(0.0, 1.0);
    let max_c = r.max(g).max(b);
    let min_c = r.min(g).min(b);
    let delta = max_c - min_c;

    let h = if delta < 1e-6 {
        0.0
    } else if max_c == r {
        (((g - b) / delta).rem_euclid(6.0)) / 6.0
    } else if max_c == g {
        (((b - r) / delta) + 2.0) / 6.0
    } else {
        (((r - g) / delta) + 4.0) / 6.0
    };
    let s = if max_c < 1e-6 { 0.0 } else { delta / max_c };
    [h, s, max_c]
}

/// HSV -> RGB `(0..=1)`.
#[inline]
fn hsv_to_rgb(hsv: [f32; 3]) -> [f32; 3] {
    let h = hsv[0].rem_euclid(1.0) * 6.0;
    let s = hsv[1].clamp(0.0, 1.0);
    let v = hsv[2].clamp(0.0, 1.0);
    let i = h.floor() as i32;
    let f = h - i as f32;
    let p = v * (1.0 - s);
    let q = v * (1.0 - f * s);
    let t = v * (1.0 - (1.0 - f) * s);
    match i % 6 {
        0 => [v, t, p],
        1 => [q, v, p],
        2 => [p, v, t],
        3 => [p, q, v],
        4 => [t, p, v],
        _ => [v, p, q],
    }
}

/// Pen state the color-jitter sensors read for one dab (or the neutral state for per-stroke color).
#[derive(Debug, Clone, Copy)]
pub(crate) struct ColorSensorInput {
    pub pressure: f32,
    pub tilt_mag: f32,
    pub velocity_screen: f32,
    pub arc_distance: f32,
    pub skip_pressure: bool,
}

impl ColorSensorInput {
    /// Per-stroke color is picked before any pen sample exists: full pressure, no tilt or speed.
    pub const NEUTRAL: Self = Self {
        pressure: 1.0,
        tilt_mag: 0.0,
        velocity_screen: 0.0,
        arc_distance: 0.0,
        skip_pressure: false,
    };
}

/// Compiled curve LUTs for the four CSP color-jitter sensors.
#[derive(Debug, Clone, Default)]
pub(crate) struct ColorJitterSensorLuts {
    fg_bg: CompiledSensorLuts,
    hue: CompiledSensorLuts,
    saturation: CompiledSensorLuts,
    luminance: CompiledSensorLuts,
}

impl ColorJitterSensorLuts {
    pub(crate) fn compile(dyn_cfg: &BrushDynamics) -> Self {
        Self {
            fg_bg: CompiledSensorLuts::from_sensor(dyn_cfg.fg_bg_jitter_sensor.as_ref()),
            hue: CompiledSensorLuts::from_sensor(dyn_cfg.hue_jitter_sensor.as_ref()),
            saturation: CompiledSensorLuts::from_sensor(dyn_cfg.saturation_jitter_sensor.as_ref()),
            luminance: CompiledSensorLuts::from_sensor(dyn_cfg.luminance_jitter_sensor.as_ref()),
        }
    }
}

/// Sensor multipliers `[fg_bg, hue, saturation, luminance]` for one dab.
///
/// CSP color-jitter effectors almost always carry "Random" with a -100% minimum: that random
/// *is* the signed jitter [`apply_color_dynamics_scaled`] already draws, so the random channel
/// stays neutral here and only pressure, tilt, speed and distance scale the amount. No RNG is
/// drawn, so brushes keep their dab sequence.
pub(crate) fn color_jitter_sensor_mults(
    dyn_cfg: &BrushDynamics,
    luts: &ColorJitterSensorLuts,
    input: ColorSensorInput,
) -> [f32; 4] {
    let eval = |sensor: Option<&CspSensorConfig>, lut: &CompiledSensorLuts| -> f32 {
        let Some(s) = sensor else { return 1.0 };
        if !s.is_any_enabled_channels(input.skip_pressure) {
            return 1.0;
        }
        let r = 1.0;
        evaluate_csp_sensor_channels(
            s,
            Some(lut),
            input.pressure,
            input.tilt_mag,
            input.velocity_screen,
            input.arc_distance,
            r,
            input.skip_pressure,
        )
    };
    [
        eval(dyn_cfg.fg_bg_jitter_sensor.as_ref(), &luts.fg_bg),
        eval(dyn_cfg.hue_jitter_sensor.as_ref(), &luts.hue),
        eval(dyn_cfg.saturation_jitter_sensor.as_ref(), &luts.saturation),
        eval(dyn_cfg.luminance_jitter_sensor.as_ref(), &luts.luminance),
    ]
}

/// Applies InkStudio HSV + warm/cool temperature + FG/BG mixing color dynamics.
#[allow(clippy::too_many_arguments)]
pub fn apply_color_dynamics(
    fg: [f32; 3],
    bg: [f32; 3],
    dyn_cfg: &BrushDynamics,
    r_fg_bg: f32,
    r_hue: f32,
    r_sat: f32,
    r_lum: f32,
    r_temp: f32,
) -> [f32; 3] {
    apply_color_dynamics_scaled(
        fg,
        bg,
        dyn_cfg,
        [1.0; 4],
        r_fg_bg,
        r_hue,
        r_sat,
        r_lum,
        r_temp,
    )
}

/// [`apply_color_dynamics`] with sensor multipliers `[fg_bg, hue, saturation, luminance]`
/// applied to the jitter amounts (see [`color_jitter_sensor_mults`]).
#[allow(clippy::too_many_arguments)]
pub fn apply_color_dynamics_scaled(
    fg: [f32; 3],
    bg: [f32; 3],
    dyn_cfg: &BrushDynamics,
    sensor_mults: [f32; 4],
    r_fg_bg: f32,
    r_hue: f32,
    r_sat: f32,
    r_lum: f32,
    r_temp: f32,
) -> [f32; 3] {
    if !dyn_cfg.color_jitter_enabled {
        return fg;
    }
    let [m_fg_bg, m_hue, m_sat, m_lum] = sensor_mults.map(|m| m.clamp(0.0, 1.0));
    let fg_bg_jitter = dyn_cfg.fg_bg_jitter.clamp(0.0, 1.0) * m_fg_bg;
    let saturation_jitter = dyn_cfg.saturation_jitter.clamp(0.0, 1.0) * m_sat;
    let luminance_jitter = dyn_cfg.luminance_jitter.clamp(0.0, 1.0) * m_lum;

    // 1. FG/BG blend jitter
    let mut rgb = fg;
    if fg_bg_jitter > 0.001 {
        let mix_t = (r_fg_bg.clamp(0.0, 1.0) * fg_bg_jitter).clamp(0.0, 1.0);
        rgb = [
            rgb[0] + (bg[0] - rgb[0]) * mix_t,
            rgb[1] + (bg[1] - rgb[1]) * mix_t,
            rgb[2] + (bg[2] - rgb[2]) * mix_t,
        ];
    }

    // 2. HSV jitter
    let hue_shift = dyn_cfg.hue_shift * m_hue;
    let saturation_shift = dyn_cfg.saturation_shift * m_sat;
    let luminance_shift = dyn_cfg.luminance_shift * m_lum;
    let shifts = hue_shift.abs().max(saturation_shift.abs()).max(luminance_shift.abs()) > 0.001;
    if shifts
        || dyn_cfg.hue_jitter > 0.001
        || saturation_jitter > 0.001
        || luminance_jitter > 0.001
    {
        let mut hsv = rgb_to_hsv(rgb);
        // hue_jitter can be specified either normalized (0..1) or degrees (0..180)
        let hue_span = if dyn_cfg.hue_jitter > 1.0 {
            (dyn_cfg.hue_jitter / 360.0).clamp(0.0, 0.5)
        } else {
            dyn_cfg.hue_jitter.clamp(0.0, 1.0) * 0.5
        } * m_hue;
        hsv[0] = (hsv[0] + r_hue * hue_span + hue_shift).rem_euclid(1.0);
        hsv[1] = (hsv[1] + r_sat * saturation_jitter + saturation_shift).clamp(0.0, 1.0);
        hsv[2] = (hsv[2] + r_lum * luminance_jitter + luminance_shift).clamp(0.0, 1.0);
        rgb = hsv_to_rgb(hsv);
    }

    // 3. Painterly warm/cool color temperature jitter
    if dyn_cfg.temperature_jitter > 0.001 {
        let shift = r_temp * dyn_cfg.temperature_jitter.clamp(0.0, 1.0) * 0.35;
        rgb[0] = (rgb[0] + shift).clamp(0.0, 1.0);
        rgb[1] = (rgb[1] + shift * 0.2).clamp(0.0, 1.0);
        rgb[2] = (rgb[2] - shift).clamp(0.0, 1.0);
    }

    rgb
}

/// Color dynamics for the main and the second color with one set of random draws
/// (`[fg_bg, hue, saturation, luminance, temperature]`).
fn draw_color_dynamics(
    fg: [f32; 3],
    bg: [f32; 3],
    dyn_cfg: &BrushDynamics,
    mults: [f32; 4],
    rng: &mut Xoshiro256StarStar,
) -> ([f32; 3], [f32; 3]) {
    let r = [
        rng.next_f32(),
        rng.next_signed_f32(),
        rng.next_signed_f32(),
        rng.next_signed_f32(),
        rng.next_signed_f32(),
    ];
    let change = |color: [f32; 3]| {
        apply_color_dynamics_scaled(color, bg, dyn_cfg, mults, r[0], r[1], r[2], r[3], r[4])
    };
    match dyn_cfg.color_change_target {
        ColorChangeTarget::Main => (change(fg), bg),
        ColorChangeTarget::Sub => (fg, change(bg)),
        ColorChangeTarget::Both => (change(fg), change(bg)),
    }
}

/// Stateful per-stroke dab emitter generating GPU-ready [`GpuBrushDab`] instances
/// for one brush stream (either primary brush or Dual Brush secondary pass).
#[derive(Debug, Clone)]
pub struct StrokeDabEmitter {
    config: NativeBrushConfig,
    tip_count: usize,
    tip_aspect: f32,
    viewport_zoom: f32,
    resampler: ArcLengthResampler,
    rng: Xoshiro256StarStar,
    size_luts: CompiledSensorLuts,
    opacity_luts: CompiledSensorLuts,
    density_luts: CompiledSensorLuts,
    thickness_luts: CompiledSensorLuts,
    interval_luts: CompiledSensorLuts,
    angle_luts: CompiledSensorLuts,
    tex_density_luts: CompiledSensorLuts,
    spray_size_luts: CompiledSensorLuts,
    spray_density_luts: CompiledSensorLuts,
    spray_direction_luts: CompiledSensorLuts,
    color_jitter_luts: ColorJitterSensorLuts,
    /// Main and second color of the stroke before any per-dab change.
    stroke_colors: ([f32; 3], [f32; 3]),
    pub stroke_grain_offset: [f32; 2],
    last_tip_idx: usize,
    dab_counter: u32,
    pending_initial_point: Option<StrokePoint>,
    record_telemetry: bool,
    last_batch_telemetry: Vec<DabPaintTelemetry>,
}

impl StrokeDabEmitter {
    pub fn new(
        config: NativeBrushConfig,
        stroke_seed: u64,
        tip_count: usize,
        tip_aspect_w_over_h: f32,
    ) -> Self {
        let mut rng = Xoshiro256StarStar::seed_from_u64(stroke_seed);
        let color_jitter_luts = ColorJitterSensorLuts::compile(&config.dynamics);
        let mut stroke_colors = (config.fg_color, config.bg_color);
        if config.dynamics.color_jitter_enabled
            && config.dynamics.stroke_jitter.iter().any(|&j| j > 0.001)
        {
            let [fg_bg_jitter, hue_jitter, saturation_jitter, luminance_jitter] =
                config.dynamics.stroke_jitter;
            let per_stroke = BrushDynamics {
                color_jitter_enabled: true,
                fg_bg_jitter,
                hue_jitter,
                saturation_jitter,
                luminance_jitter,
                color_change_target: config.dynamics.color_change_target,
                ..BrushDynamics::default()
            };
            stroke_colors = draw_color_dynamics(
                stroke_colors.0,
                stroke_colors.1,
                &per_stroke,
                [1.0; 4],
                &mut rng,
            );
        }
        if config.dynamics.color_jitter_enabled && !config.dynamics.color_jitter_per_dab {
            let mults = color_jitter_sensor_mults(
                &config.dynamics,
                &color_jitter_luts,
                ColorSensorInput::NEUTRAL,
            );
            stroke_colors = draw_color_dynamics(
                stroke_colors.0,
                stroke_colors.1,
                &config.dynamics,
                mults,
                &mut rng,
            );
        }
        let stroke_grain_offset = [rng.next_f32(), rng.next_f32()];

        let brush_pressure_lut = config
            .effective_pressure_curve()
            .map(CompiledCurveLut::compile);

        let size_luts = CompiledSensorLuts::from_sensor_with_fallback(
            config.size_sensor.as_ref(),
            brush_pressure_lut.as_ref(),
        );
        let opacity_luts = CompiledSensorLuts::from_sensor_with_fallback(
            config.opacity_sensor.as_ref(),
            brush_pressure_lut.as_ref(),
        );
        let density_luts = CompiledSensorLuts::from_sensor_with_fallback(
            config.density_sensor.as_ref(),
            brush_pressure_lut.as_ref(),
        );
        let thickness_luts = CompiledSensorLuts::from_sensor(config.thickness_sensor.as_ref());
        let interval_luts = CompiledSensorLuts::from_sensor(config.interval_sensor.as_ref());
        let angle_luts = CompiledSensorLuts::from_sensor(config.angle_sensor.as_ref());
        let tex_density_luts = CompiledSensorLuts::from_sensor(config.texture_density_sensor.as_ref());
        let spray_size_luts = CompiledSensorLuts::from_sensor(
            config.spray.as_ref().and_then(|s| s.size_sensor.as_ref()),
        );
        let spray_density_luts = CompiledSensorLuts::from_sensor(
            config.spray.as_ref().and_then(|s| s.density_sensor.as_ref()),
        );
        let spray_direction_luts = CompiledSensorLuts::from_sensor(
            config.spray.as_ref().and_then(|s| s.direction_sensor.as_ref()),
        );

        let record_telemetry =
            config.is_color_mixing_stamp_brush() && config.secondary_size_mode.is_none();

        Self {
            config,
            tip_count: tip_count.max(1),
            tip_aspect: tip_aspect_w_over_h.clamp(0.05, 20.0),
            viewport_zoom: 1.0,
            resampler: ArcLengthResampler::new(),
            rng,
            size_luts,
            opacity_luts,
            density_luts,
            thickness_luts,
            interval_luts,
            angle_luts,
            tex_density_luts,
            spray_size_luts,
            spray_density_luts,
            spray_direction_luts,
            color_jitter_luts,
            stroke_colors,
            stroke_grain_offset,
            last_tip_idx: 0,
            dab_counter: 0,
            pending_initial_point: None,
            record_telemetry,
            last_batch_telemetry: Vec::new(),
        }
    }

    /// Sets current camera zoom so velocity sensors and `in_out_by_speed` tapers calibrate
    /// zoom-invariantly in physical screen pixels per millisecond.
    #[inline]
    pub fn set_viewport_zoom(&mut self, zoom: f32) {
        self.viewport_zoom = zoom.clamp(0.05, 64.0);
    }

    /// Enables or disables recording per-dab physical telemetry (`last_batch_telemetry`).
    /// Enabled automatically ONLY for primary `ColorMixingStamp` emitters; disabled on standard
    /// `Stamp` and secondary Dual Brush emitters so memory never grows unboundedly.
    #[inline]
    pub fn set_record_telemetry(&mut self, enabled: bool) {
        self.record_telemetry = enabled;
        if !enabled {
            self.last_batch_telemetry.clear();
        }
    }

    /// Lightweight clone for 120–240 Hz ephemeral prediction: never clones `last_batch_telemetry`
    /// and disables telemetry recording on the temporary prediction emitter.
    pub fn clone_for_prediction(&self) -> Self {
        Self {
            config: self.config.clone(),
            tip_count: self.tip_count,
            tip_aspect: self.tip_aspect,
            viewport_zoom: self.viewport_zoom,
            resampler: self.resampler.clone(),
            rng: self.rng,
            size_luts: self.size_luts.clone(),
            opacity_luts: self.opacity_luts.clone(),
            density_luts: self.density_luts.clone(),
            thickness_luts: self.thickness_luts.clone(),
            interval_luts: self.interval_luts.clone(),
            angle_luts: self.angle_luts.clone(),
            tex_density_luts: self.tex_density_luts.clone(),
            spray_size_luts: self.spray_size_luts.clone(),
            spray_density_luts: self.spray_density_luts.clone(),
            spray_direction_luts: self.spray_direction_luts.clone(),
            color_jitter_luts: self.color_jitter_luts.clone(),
            stroke_colors: self.stroke_colors,
            stroke_grain_offset: self.stroke_grain_offset,
            last_tip_idx: self.last_tip_idx,
            dab_counter: self.dab_counter,
            pending_initial_point: self.pending_initial_point,
            record_telemetry: false,
            last_batch_telemetry: Vec::new(),
        }
    }

    /// Drains per-dab physical telemetry recorded since the last call (1:1 with emitted dabs).
    #[inline]
    pub fn take_telemetry(&mut self) -> Vec<DabPaintTelemetry> {
        std::mem::take(&mut self.last_batch_telemetry)
    }

    #[inline]
    pub fn clear_telemetry(&mut self) {
        self.last_batch_telemetry.clear();
    }

    pub fn config(&self) -> &NativeBrushConfig {
        &self.config
    }

    #[inline]
    fn needs_deferred_initial_dab(&self) -> bool {
        matches!(
            self.config.custom_tip_angle_dynamics,
            CspAngleDynamicsMode::Direction
                | CspAngleDynamicsMode::InitialDirection
                | CspAngleDynamicsMode::DirectionRandom
        ) || self.config.sub_tip_order == CspSubTipOrder::Direction
            || self.config.spray.as_ref().is_some_and(|s| {
                s.enabled
                    && matches!(
                        s.direction_dynamics,
                        CspAngleDynamicsMode::Direction
                            | CspAngleDynamicsMode::InitialDirection
                            | CspAngleDynamicsMode::DirectionRandom
                    )
            })
    }

    /// Emits dab(s) for a single contact point (pointer-down dot before any drag, or stationary
    /// press-and-swell update).
    ///
    /// - For directional tips (`Direction`, `InitialDirection`, `DirectionRandom`, directional
    ///   sub-tip order/spray), defers stamping until the first segment establishes the real initial
    ///   tangent (or `flush_pending_initial_point` is called on pen-up tap), eliminating the
    ///   0-degree horizontal bowtie artifact!
    /// - Whenever an initial dab is stamped, advances resampler state via `mark_initial_dab_stamped`
    ///   so `emit_segment` never double-stamps `s = 0.0`!
    pub fn emit_initial_point(
        &mut self,
        pt: &StrokePoint,
        total_length: Option<f64>,
        exit_vel: f64,
        out: &mut Vec<GpuBrushDab>,
    ) {
        if !self.resampler.has_emitted_first {
            if self.needs_deferred_initial_dab() {
                self.pending_initial_point = Some(*pt);
                return;
            }
            self.emit_at_sample(pt, 0.0, 0.0, 0.0, total_length, exit_vel, out);
            self.resampler.mark_initial_dab_stamped();
        } else {
            // Stationary press-and-swell or explicit repeated single-point stamp
            let ang = if self.resampler.has_last_angle {
                self.resampler.last_angle_rad
            } else {
                0.0
            };
            let arc = self.resampler.total_arc_length;
            self.emit_at_sample(pt, ang, arc, 0.0, total_length, exit_vel, out);
        }
    }

    /// Flushes a deferred directional initial contact point on pen-up tap when no motion segments
    /// were ever produced. No-op if the stroke already moved or stamped.
    pub fn flush_pending_initial_point(
        &mut self,
        total_length: Option<f64>,
        exit_vel: f64,
        out: &mut Vec<GpuBrushDab>,
    ) {
        if let Some(pt) = self.pending_initial_point.take() {
            if !self.resampler.has_emitted_first {
                self.emit_at_sample(&pt, 0.0, 0.0, 0.0, total_length, exit_vel, out);
                self.resampler.mark_initial_dab_stamped();
            }
        }
    }

    /// Computes true post-sensor, post-taper, secondary-scaled `(diameter, thickness)` for a point.
    #[allow(clippy::too_many_arguments)]
    fn eval_diameter_and_thickness(
        config: &NativeBrushConfig,
        size_luts: &CompiledSensorLuts,
        thickness_luts: &CompiledSensorLuts,
        pt: &StrokePoint,
        tilt_mag: f32,
        vel_screen: f32,
        arc_f: f32,
        taper_size: f32,
        r_size: f32,
        r_thick: f32,
    ) -> (f32, f32) {
        let mut diameter = if let Some((primary_base, link_size, has_own_size_sensor)) =
            config.secondary_size_mode
        {
            if !link_size || has_own_size_sensor {
                // Independent Dual Brush size (link_size == false) or dedicated Dual Brush sizeSensor:
                // start from secondary base size directly instead of primary pressure-scaled width.
                config.size.max(0.25)
            } else {
                // Linked Dual Brush without dedicated sensor: scale primary live width proportionally.
                let ratio = config.size.max(0.25) / primary_base.max(0.25);
                (pt.width * ratio).max(0.2)
            }
        } else {
            pt.width.max(0.2)
        };

        if let Some(ref ss) = config.size_sensor {
            let skip_pressure = match config.secondary_size_mode {
                Some((_, _, true)) => config.sensors_skip_pressure(),
                _ => true,
            };
            if ss.is_any_enabled_channels(skip_pressure) {
                let mult = evaluate_csp_sensor_channels(
                    ss,
                    Some(size_luts),
                    pt.pressure,
                    tilt_mag,
                    vel_screen,
                    arc_f,
                    r_size,
                    skip_pressure,
                );
                diameter *= mult;
            }
        }
        if config.use_tilt && tilt_mag > 0.01 {
            let spread = 1.0 + tilt_mag * (config.tilt_scale.clamp(0.5, 4.0) - 1.0).max(0.0);
            diameter *= spread;
        }
        diameter = (diameter * taper_size).max(0.25);

        let skip_pressure = config.sensors_skip_pressure();
        let mut thickness = config.thickness.clamp(0.05, 20.0);
        if let Some(ref ts) = config.thickness_sensor {
            if ts.is_any_enabled_channels(skip_pressure) {
                let mult = evaluate_csp_sensor_channels(
                    ts,
                    Some(thickness_luts),
                    pt.pressure,
                    tilt_mag,
                    vel_screen,
                    arc_f,
                    r_thick,
                    skip_pressure,
                );
                thickness = (thickness * mult).clamp(0.05, 20.0);
            }
        }

        (diameter, thickness)
    }

    /// Resamples a sealed cubic Bézier segment using dimensionless normalized spacing phase
    /// against true post-sensor, post-taper, secondary-scaled dab dimensions and appends GPU dabs.
    pub fn emit_segment(
        &mut self,
        seg: &CubicBezierSegment,
        total_length: Option<f64>,
        exit_vel: f64,
        out: &mut Vec<GpuBrushDab>,
    ) {
        let config = &self.config;
        let base_spacing = config.effective_spacing();
        let thickness_vert = config.thickness_vertical;
        let tip_aspect = self.tip_aspect;
        let base_angle_deg = config.custom_tip_angle;
        let angle_mode = config.custom_tip_angle_dynamics;
        let interval_sensor = config.interval_sensor.as_ref();
        let interval_luts = &self.interval_luts;
        let size_luts = &self.size_luts;
        let thickness_luts = &self.thickness_luts;
        let viewport_zoom = self.viewport_zoom;
        let exit_vel_screen = exit_vel * (viewport_zoom as f64);
        let has_init_ang = self.resampler.has_initial_angle;
        let init_ang_rad = self.resampler.initial_angle_rad;
        let any_tilt = config.use_tilt
            || interval_sensor.is_some_and(|s| s.use_tilt)
            || config.size_sensor.as_ref().is_some_and(|s| s.use_tilt)
            || config.thickness_sensor.as_ref().is_some_and(|s| s.use_tilt);

        let samples = self.resampler.resample_segment_with_arc(seg, |pt, angle_rad, arc_dist| {
            let tilt_mag = if any_tilt {
                compute_csp_tilt_magnitude(pt.tilt_x, pt.tilt_y)
            } else {
                0.0
            };
            let vel_screen = (pt.velocity as f32) * viewport_zoom;
            let arc_f = arc_dist as f32;
            let taper_size = config
                .taper
                .as_ref()
                .map(|t| evaluate_csp_taper_factors(t, arc_dist, total_length, exit_vel_screen).size)
                .unwrap_or(1.0);
            let (eff_diam, eff_thick) = Self::eval_diameter_and_thickness(
                config,
                size_luts,
                thickness_luts,
                pt,
                tilt_mag,
                vel_screen,
                arc_f,
                taper_size,
                0.5,
                0.5,
            );
            let (hw, hh) =
                compute_tip_stamp_dimensions(eff_diam, eff_thick, thickness_vert, tip_aspect);
            let approx_tip_angle = match angle_mode {
                CspAngleDynamicsMode::Direction | CspAngleDynamicsMode::DirectionRandom => {
                    angle_rad + (base_angle_deg as f64).to_radians()
                }
                CspAngleDynamicsMode::InitialDirection => {
                    (if has_init_ang { init_ang_rad } else { angle_rad })
                        + (base_angle_deg as f64).to_radians()
                }
                CspAngleDynamicsMode::Tilt => {
                    (compute_tilt_azimuth_rad(pt.tilt_x, pt.tilt_y) as f64)
                        + (base_angle_deg as f64).to_radians()
                }
                CspAngleDynamicsMode::Twist => {
                    (pt.twist as f64).to_radians() + (base_angle_deg as f64).to_radians()
                }
                _ => (base_angle_deg as f64).to_radians(),
            };
            let interval_mult = if let Some(isen) = interval_sensor {
                if isen.is_any_enabled() {
                    evaluate_csp_sensor(
                        isen,
                        Some(interval_luts),
                        pt.pressure,
                        tilt_mag,
                        vel_screen,
                        arc_f,
                        0.5,
                    )
                    .max(0.15)
                } else {
                    1.0
                }
            } else {
                1.0
            };
            compute_elliptical_step_distance(
                hw,
                hh,
                base_spacing * interval_mult,
                angle_rad,
                approx_tip_angle,
            )
        });

        if !samples.is_empty() {
            self.pending_initial_point = None;
        }

        for s in samples {
            self.emit_at_sample(
                &s.point,
                s.angle_rad,
                s.arc_distance,
                s.step_distance,
                total_length,
                exit_vel,
                out,
            );
        }
    }

    /// Evaluates all CSP sensors, taper, jitter, spray, color dynamics, flip, and sub-tip selection
    /// for a single resampled point and appends 1..N [`GpuBrushDab`]s to `out`.
    #[allow(clippy::too_many_arguments)]
    fn emit_at_sample(
        &mut self,
        pt: &StrokePoint,
        stroke_angle_rad: f64,
        arc_dist: f64,
        step_dist: f64,
        total_length: Option<f64>,
        exit_vel: f64,
        out: &mut Vec<GpuBrushDab>,
    ) {
        let any_tilt = self.config.use_tilt
            || self.config.size_sensor.as_ref().is_some_and(|s| s.use_tilt)
            || self.config.opacity_sensor.as_ref().is_some_and(|s| s.use_tilt)
            || self.config.density_sensor.as_ref().is_some_and(|s| s.use_tilt)
            || self.config.thickness_sensor.as_ref().is_some_and(|s| s.use_tilt)
            || self.config.angle_sensor.as_ref().is_some_and(|s| s.use_tilt)
            || self.config.texture_density_sensor.as_ref().is_some_and(|s| s.use_tilt)
            || self.config.color_mixing;
        let tilt_mag = if any_tilt {
            compute_csp_tilt_magnitude(pt.tilt_x, pt.tilt_y)
        } else {
            0.0
        };
        let vel_screen = (pt.velocity as f32) * self.viewport_zoom;
        let exit_vel_screen = exit_vel * (self.viewport_zoom as f64);
        let arc_f = arc_dist as f32;

        // 1. Evaluate CSP Starting/Ending Taper factors (zoom-invariant screen exit velocity)
        let taper_factors = self
            .config
            .taper
            .as_ref()
            .map(|t| evaluate_csp_taper_factors(t, arc_dist, total_length, exit_vel_screen))
            .unwrap_or_default();

        // 2 & 3. Size & Thickness sensors + secondary Dual Brush sizing + tilt + taper
        let r_size = self.rng.next_f32();
        let r_thick = self.rng.next_f32();
        let (diameter, thickness) = Self::eval_diameter_and_thickness(
            &self.config,
            &self.size_luts,
            &self.thickness_luts,
            pt,
            tilt_mag,
            vel_screen,
            arc_f,
            taper_factors.size,
            r_size,
            r_thick,
        );

        let skip_pressure = self.config.sensors_skip_pressure();

        // 4. Separate per-dab Flow buildup from stroke-level Opacity ceiling!
        // - Flow (`flow * brush_density * density_sensor * taper.density`, gap-adjusted by actual
        //   step / diameter / count) controls per-dab accumulation rate.
        // - Opacity ceiling (`opacity_sensor * taper.opacity`) caps maximum alpha so overlapping
        //   dabs never pile up past the sensor-modulated ceiling.
        let mut flow_base =
            self.config.flow.clamp(0.01, 1.0) * self.config.brush_density.clamp(0.01, 1.0);
        if let Some(ref ds) = self.config.density_sensor {
            if ds.is_any_enabled_channels(skip_pressure) {
                let r = self.rng.next_f32();
                flow_base *= evaluate_csp_sensor_channels(
                    ds,
                    Some(&self.density_luts),
                    pt.pressure,
                    tilt_mag,
                    vel_screen,
                    arc_f,
                    r,
                    skip_pressure,
                );
            }
        }
        flow_base *= taper_factors.density;

        let mut op_ceiling = taper_factors.opacity;
        if let Some(ref os) = self.config.opacity_sensor {
            if os.is_any_enabled_channels(skip_pressure) {
                let r = self.rng.next_f32();
                op_ceiling *= evaluate_csp_sensor_channels(
                    os,
                    Some(&self.opacity_luts),
                    pt.pressure,
                    tilt_mag,
                    vel_screen,
                    arc_f,
                    r,
                    skip_pressure,
                );
            }
        }
        op_ceiling = op_ceiling.clamp(0.004, 1.0);
        // InkStudio brushes also thin every dab by the opacity; in CSP it only limits the stroke.
        // Color mixing has no ceiling step, so there the dab has to carry it.
        let dab_opacity = if self.config.csp_rules && !self.config.color_mixing {
            1.0
        } else {
            op_ceiling
        };

        let count_f = self.config.dynamics.count.clamp(1, 10) as f32;
        let is_spray = self.config.spray.as_ref().is_some_and(|s| s.enabled);
        let actual_spacing_ratio = if step_dist > 1e-4 {
            let base_r = step_dist as f32 / diameter.max(0.25);
            if is_spray {
                base_r
            } else {
                base_r / count_f
            }
        } else if is_spray {
            self.config.effective_spacing()
        } else {
            self.config.effective_spacing() / count_f
        };
        let flow_alpha = compute_gap_adjusted_alpha(
            flow_base,
            actual_spacing_ratio,
            self.config.adjust_density_by_gap,
        );

        let extra_angle_rad = if let Some(ref asen) = self.config.angle_sensor {
            if asen.is_any_enabled_channels(skip_pressure) {
                let r = self.rng.next_f32();
                let mult = evaluate_csp_sensor_channels(
                    asen,
                    Some(&self.angle_luts),
                    pt.pressure,
                    tilt_mag,
                    vel_screen,
                    arc_f,
                    r,
                    skip_pressure,
                );
                (mult as f64) * std::f64::consts::TAU
            } else {
                0.0
            }
        } else {
            0.0
        };

        // 5. Texture density sensor
        let mut grain_strength = self.config.effective_grain_strength();
        if grain_strength > 0.001 {
            if let Some(ref tds) = self.config.texture_density_sensor {
                if tds.is_any_enabled_channels(skip_pressure) {
                    let r = self.rng.next_f32();
                    grain_strength *= evaluate_csp_sensor_channels(
                        tds,
                        Some(&self.tex_density_luts),
                        pt.pressure,
                        tilt_mag,
                        vel_screen,
                        arc_f,
                        r,
                        skip_pressure,
                    );
                }
            }
        }

        let initial_angle = if self.resampler.has_initial_angle {
            self.resampler.initial_angle_rad
        } else {
            stroke_angle_rad
        };

        let telemetry = DabPaintTelemetry {
            tilt_mag,
            velocity_screen: vel_screen,
            arc_distance: arc_f,
            spine_step_dist: step_dist as f32,
            taper_amount: taper_factors.amount_of_paint,
            taper_density: taper_factors.density_of_paint,
            taper_load: taper_factors.load,
        };

        // 6. Spraying Effect mode (borrowed by reference — ZERO per-dab clone!)
        if let Some(ref spray) = self.config.spray {
            if spray.enabled {
                let spray_radius = (diameter * 0.5).max(1.0);
                let mut p_count_f = spray.density.clamp(1.0, 20.0);
                if let Some(ref dsen) = spray.density_sensor {
                    if dsen.is_any_enabled() {
                        let r = self.rng.next_f32();
                        p_count_f *= evaluate_csp_sensor(
                            dsen,
                            Some(&self.spray_density_luts),
                            pt.pressure,
                            tilt_mag,
                            vel_screen,
                            arc_f,
                            r,
                        );
                    }
                }
                let p_count = (p_count_f.round() as usize).clamp(1, 24);
                let mut p_diam = if spray.link_size {
                    (spray.particle_size * (diameter / self.config.size.max(1.0))).max(0.5)
                } else {
                    spray.particle_size.max(0.5)
                };
                if let Some(ref ssen) = spray.size_sensor {
                    if ssen.is_any_enabled() {
                        let r = self.rng.next_f32();
                        p_diam *= evaluate_csp_sensor(
                            ssen,
                            Some(&self.spray_size_luts),
                            pt.pressure,
                            tilt_mag,
                            vel_screen,
                            arc_f,
                            r,
                        );
                    }
                }

                // CSP "random" particle direction with a 0% random amount means a fixed direction.
                let (dir_mode, dir_random_scale) = match spray.direction_random {
                    Some(s)
                        if s <= 0.001
                            && spray.direction_dynamics == CspAngleDynamicsMode::Random =>
                    {
                        (CspAngleDynamicsMode::None, 1.0)
                    }
                    Some(s) => (spray.direction_dynamics, s.clamp(0.0, 1.0)),
                    None => (spray.direction_dynamics, 1.0),
                };
                let dir_sensor_active = spray
                    .direction_sensor
                    .as_ref()
                    .is_some_and(|s| s.is_any_enabled_channels(skip_pressure));
                let color_input = ColorSensorInput {
                    pressure: pt.pressure,
                    tilt_mag,
                    velocity_screen: vel_screen,
                    arc_distance: arc_f,
                    skip_pressure,
                };

                // Deviation biases particles toward center (<0) or rim (>0)
                let dev = spray.deviation.clamp(-1.0, 1.0);
                let radial_exp = if dev >= 0.0 {
                    0.5 * (1.0 - dev * 0.75)
                } else {
                    0.5 + (-dev) * 1.4
                };

                for _ in 0..p_count {
                    let theta = self.rng.next_f32() * std::f32::consts::TAU;
                    let r_frac = self.rng.next_f32().powf(radial_exp);
                    let dist = r_frac * spray_radius;
                    let px = pt.x as f32 + theta.cos() * dist;
                    let py = pt.y as f32 + theta.sin() * dist;

                    let size_j =
                        1.0 - self.rng.next_f32() * self.config.dynamics.size_jitter.clamp(0.0, 0.95);
                    let d = (p_diam * size_j).max(0.4);
                    let (hw, hh) = compute_tip_stamp_dimensions(
                        d,
                        thickness,
                        self.config.thickness_vertical,
                        self.tip_aspect,
                    );
                    let r_ang_mode = self.rng.next_signed_f32();
                    let r_ang_jitter = self.rng.next_signed_f32();
                    let dir_sensor_rad = match spray.direction_sensor.as_ref() {
                        Some(dsen) if dir_sensor_active => {
                            let r = self.rng.next_f32();
                            (evaluate_csp_sensor_channels(
                                dsen,
                                Some(&self.spray_direction_luts),
                                pt.pressure,
                                tilt_mag,
                                vel_screen,
                                arc_f,
                                r,
                                skip_pressure,
                            ) as f64)
                                * std::f64::consts::TAU
                        }
                        _ => 0.0,
                    };
                    let angle_rad = dir_sensor_rad + resolve_dab_angle_rad_independent(
                        spray.direction,
                        dir_mode,
                        dir_random_scale,
                        self.config.dynamics.angle_jitter,
                        stroke_angle_rad,
                        initial_angle,
                        pt.tilt_x,
                        pt.tilt_y,
                        pt.twist,
                        r_ang_mode,
                        r_ang_jitter,
                    ) + extra_angle_rad;
                    let sub_idx = select_sub_tip_index(
                        self.tip_count,
                        self.config.sub_tip_order,
                        self.dab_counter,
                        self.last_tip_idx,
                        stroke_angle_rad,
                        self.rng.next_f32(),
                    );
                    self.last_tip_idx = sub_idx;
                    let (fx, fy) = resolve_tip_flip_signs(
                        self.config.flip_h,
                        self.config.flip_v,
                        self.dab_counter,
                        self.rng.next_f32(),
                        self.rng.next_f32(),
                    );
                    let (dab_rgb, dab_bg) = Self::eval_dab_colors_split(
                        &self.config,
                        self.stroke_colors,
                        &self.color_jitter_luts,
                        color_input,
                        &mut self.rng,
                    );
                    let flow_j =
                        1.0 - self.rng.next_f32() * self.config.dynamics.flow_jitter.clamp(0.0, 0.95);
                    let dab_a = (flow_alpha * dab_opacity * flow_j).clamp(0.004, 1.0);
                    self.dab_counter = self.dab_counter.wrapping_add(1);

                    out.push(GpuBrushDab {
                        pos_size: [px, py, hw, hh],
                        rot_tip: [
                            angle_rad.cos() as f32,
                            angle_rad.sin() as f32,
                            sub_idx as f32,
                            self.config.hardness.clamp(0.0, 1.0),
                        ],
                        color_rgba: [dab_rgb[0], dab_rgb[1], dab_rgb[2], dab_a],
                        bg_grain: [
                            dab_bg[0],
                            dab_bg[1],
                            dab_bg[2],
                            grain_strength,
                        ],
                        extra: [fx * op_ceiling, fy, pt.pressure, stroke_angle_rad as f32],
                    });
                    if self.record_telemetry {
                        self.last_batch_telemetry.push(telemetry);
                    }
                }
                return;
            }
        }

        // 7. Standard stamp brush + multi-axis jitter (`count` 1..10, scatter, size/angle/roundness/flow jitter)
        let count = self.config.dynamics.count.clamp(1, 10);
        let scatter_amp = self.config.dynamics.scatter.clamp(0.0, 4.0) * diameter;
        let perp_x = -stroke_angle_rad.sin() as f32;
        let perp_y = stroke_angle_rad.cos() as f32;
        let tang_x = stroke_angle_rad.cos() as f32;
        let tang_y = stroke_angle_rad.sin() as f32;

        for _ in 0..count {
            let mut cx = pt.x as f32;
            let mut cy = pt.y as f32;
            if scatter_amp > 0.01 {
                let lat = self.rng.next_signed_f32() * scatter_amp;
                cx += perp_x * lat;
                cy += perp_y * lat;
                if self.config.dynamics.scatter_both_axes {
                    let along = self.rng.next_signed_f32() * scatter_amp;
                    cx += tang_x * along;
                    cy += tang_y * along;
                }
            }

            let size_j =
                1.0 - self.rng.next_f32() * self.config.dynamics.size_jitter.clamp(0.0, 0.95);
            let round_j =
                1.0 - self.rng.next_f32() * self.config.dynamics.roundness_jitter.clamp(0.0, 0.90);
            let flow_j =
                1.0 - self.rng.next_f32() * self.config.dynamics.flow_jitter.clamp(0.0, 0.95);

            let eff_d = (diameter * size_j).max(0.25);
            let eff_thick = (thickness * round_j).clamp(0.05, 20.0);
            let (hw, hh) = compute_tip_stamp_dimensions(
                eff_d,
                eff_thick,
                self.config.thickness_vertical,
                self.tip_aspect,
            );

            let r_ang_mode = self.rng.next_signed_f32();
            let r_ang_jitter = self.rng.next_signed_f32();
            let angle_rad = resolve_dab_angle_rad_independent(
                self.config.custom_tip_angle,
                self.config.custom_tip_angle_dynamics,
                self.config.custom_tip_rotation_random_scale,
                self.config.dynamics.angle_jitter,
                stroke_angle_rad,
                initial_angle,
                pt.tilt_x,
                pt.tilt_y,
                pt.twist,
                r_ang_mode,
                r_ang_jitter,
            ) + extra_angle_rad;

            // TASK-206 proof: in Twist mode the dab angle MUST track
            // pt.twist. Log throttled so "twist frozen" is provable at
            // the dab itself, not inferred from delivery logs.
            if self.config.custom_tip_angle_dynamics == CspAngleDynamicsMode::Twist {
                static TWIST_DAB_COUNT: std::sync::atomic::AtomicU64 =
                    std::sync::atomic::AtomicU64::new(0);
                let m = TWIST_DAB_COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
                if m == 1 || m % 120 == 0 {
                    eprintln!(
                        "[ink-engine] Twist dab #{m} pt_twist={:.2} angle_rad={:.4} base={}",
                        pt.twist, angle_rad, self.config.custom_tip_angle
                    );
                }
            }

            let sub_idx = select_sub_tip_index(
                self.tip_count,
                self.config.sub_tip_order,
                self.dab_counter,
                self.last_tip_idx,
                stroke_angle_rad,
                self.rng.next_f32(),
            );
            self.last_tip_idx = sub_idx;

            let (fx, fy) = resolve_tip_flip_signs(
                self.config.flip_h,
                self.config.flip_v,
                self.dab_counter,
                self.rng.next_f32(),
                self.rng.next_f32(),
            );

            let (dab_rgb, dab_bg) = self.eval_dab_colors(ColorSensorInput {
                pressure: pt.pressure,
                tilt_mag,
                velocity_screen: vel_screen,
                arc_distance: arc_f,
                skip_pressure,
            });
            let dab_a = (flow_alpha * dab_opacity * flow_j).clamp(0.004, 1.0);
            self.dab_counter = self.dab_counter.wrapping_add(1);

            out.push(GpuBrushDab {
                pos_size: [cx, cy, hw, hh],
                rot_tip: [
                    angle_rad.cos() as f32,
                    angle_rad.sin() as f32,
                    sub_idx as f32,
                    self.config.hardness.clamp(0.0, 1.0),
                ],
                color_rgba: [dab_rgb[0], dab_rgb[1], dab_rgb[2], dab_a],
                bg_grain: [
                    dab_bg[0],
                    dab_bg[1],
                    dab_bg[2],
                    grain_strength,
                ],
                extra: [fx * op_ceiling, fy, pt.pressure, stroke_angle_rad as f32],
            });
            if self.record_telemetry {
                self.last_batch_telemetry.push(telemetry);
            }
        }
    }

    #[inline]
    fn eval_dab_colors(&mut self, input: ColorSensorInput) -> ([f32; 3], [f32; 3]) {
        Self::eval_dab_colors_split(
            &self.config,
            self.stroke_colors,
            &self.color_jitter_luts,
            input,
            &mut self.rng,
        )
    }

    #[inline]
    /// Main and second color of one dab.
    fn eval_dab_colors_split(
        config: &NativeBrushConfig,
        stroke_colors: ([f32; 3], [f32; 3]),
        luts: &ColorJitterSensorLuts,
        input: ColorSensorInput,
        rng: &mut Xoshiro256StarStar,
    ) -> ([f32; 3], [f32; 3]) {
        if config.dynamics.color_jitter_enabled && config.dynamics.color_jitter_per_dab {
            let mults = color_jitter_sensor_mults(&config.dynamics, luts, input);
            draw_color_dynamics(stroke_colors.0, stroke_colors.1, &config.dynamics, mults, rng)
        } else {
            stroke_colors
        }
    }
}
