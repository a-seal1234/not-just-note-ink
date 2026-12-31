//! Native Stroke Input & Geometry Pipeline (`crates/ink-engine/src/stroke/`).
//!
//! End-to-end Rust port of InkStudio's stroke pipeline:
//! - `curves.rs`: PCHIP Fritsch–Carlson 256-entry LUT, global/brush pressure curves, gamma,
//!   and light-pressure anti-collapse width calculation.
//! - `stabilizer.rs`: 1-Euro pressure filter, CSP 0..50 stabilization, sharp-corner snapping,
//!   Frenet lateral twitch damping, backtrack spike guard, full-tail catch-up, and CSP
//!   post-correction (0..5).
//! - `spline.rs`: Centripetal Catmull–Rom + provisional Hermite stitching + exact arc-length
//!   carry-over resampler.
//! - `taper.rs`: G-Pen S-curve, ballistic flick taper, and full `CspTaperSettings` evaluator.
//! - `rulers.rs`: Straight ruler & 1/2/3-point perspective ruler snapping.
//! - `prediction.rs`: Ephemeral speculative stroke head prediction rendered natively in `wgpu`.

pub mod curves;
mod pen_trace;
pub mod prediction;
pub mod rulers;
pub mod spline;
pub mod stabilizer;
pub mod taper;

pub use curves::{
    apply_pen_pressure_input_calibration, calculate_stroke_width, evaluate_fast_spline,
    CompiledCurveLut, GlobalPressureCurve,
};
pub use prediction::{build_predicted_segments, build_predicted_segments_at, PredictionConfig};
pub use rulers::{
    ActiveRulerSession, LockedPerspectiveAxis, PerspectiveMode, PerspectiveRulerConfig,
    PerspectiveSnapSession, StraightRulerConfig, StraightRulerSnapSession, SymmetryBranch,
    SymmetryMode, SymmetryRulerConfig, TransformedSymmetryPoint, VanishingPoint,
};
pub use spline::{
    centripetal_catmull_rom_to_bezier, generate_provisional_segment, interpolate_angle_deg_wrap,
    polyline_to_bezier_segments, ArcLengthResampler, ArcLengthTable, CubicBezierSegment,
    ResampledPoint, SplineGenerator,
};
pub use stabilizer::{
    apply_csp_post_correction, CornerConvergencePlan, InputStabilizer, OneEuroAxis,
    StabilizedSample, StabilizerConfig, StabilizerMode,
};
pub use taper::{
    evaluate_csp_taper_factors, CspTaperFactors, CspTaperSettings, FlickTaperConfig, TaperEngine,
};

/// Transforms screen-space stylus tilt `(tilt_x, tilt_y)` (degrees) and barrel twist (`deg`)
/// into document coordinates, compensating for canvas rotation and horizontal/vertical mirror flips.
///
/// Mirrors `Camera::viewport_css_to_doc`: screen-to-doc unrotates by `-camera.rotation` FIRST,
/// then applies `flip_x`/`flip_y`. `twist` is transformed only when `transform_twist` is true
/// (or `twist != 0`) so non-Art-Pen styluses (`twist == 0`) on rotated canvases don't introduce
/// unintended rotation.
pub fn transform_screen_tilt_twist_to_doc(
    tilt_x: f32,
    tilt_y: f32,
    twist_deg: f32,
    camera_rotation_deg: f32,
    flip_x: bool,
    flip_y: bool,
    transform_twist: bool,
) -> (f32, f32, f32) {
    let fx = if flip_x { -1.0f32 } else { 1.0f32 };
    let fy = if flip_y { -1.0f32 } else { 1.0f32 };
    let rad = (-camera_rotation_deg).to_radians();
    let (sin_r, cos_r) = rad.sin_cos();

    let (doc_tx, doc_ty) = if tilt_x.abs() > 1e-5 || tilt_y.abs() > 1e-5 {
        let unrot_x = tilt_x * cos_r - tilt_y * sin_r;
        let unrot_y = tilt_x * sin_r + tilt_y * cos_r;
        (unrot_x * fx, unrot_y * fy)
    } else {
        (0.0, 0.0)
    };

    let doc_twist = if transform_twist || twist_deg.abs() > 1e-4 {
        let handedness = fx * fy;
        (handedness * (twist_deg - camera_rotation_deg)).rem_euclid(360.0)
    } else {
        0.0
    };

    (doc_tx, doc_ty, doc_twist)
}

use crate::types::BrushParams;
use bytemuck::{Pod, Zeroable};
use serde::{Deserialize, Serialize};

/// Canonical document-space stroke sample carrying all stylus telemetry.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StrokePoint {
    pub x: f64,
    pub y: f64,
    pub pressure: f32,
    pub width: f32,
    pub tilt_x: f32,
    pub tilt_y: f32,
    pub twist: f32,
    /// Document-space velocity (`px/ms`).
    pub velocity: f64,
    pub timestamp_ms: f64,
    #[serde(default)]
    pub is_corner: bool,
}

/// Compact committed stroke point emitted in `EngineEvent::StrokeCommitted` for
/// collaboration broadcast and Shift+Click straight-line continuity.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommittedStrokePoint {
    pub x: f32,
    pub y: f32,
    pub pressure: f32,
    pub width: f32,
    pub tilt_x: f32,
    pub tilt_y: f32,
    pub twist: f32,
    pub timestamp_ms: f64,
    #[serde(default)]
    pub is_corner: bool,
}

impl From<StrokePoint> for CommittedStrokePoint {
    fn from(p: StrokePoint) -> Self {
        Self {
            x: p.x as f32,
            y: p.y as f32,
            pressure: p.pressure,
            width: p.width,
            tilt_x: p.tilt_x,
            tilt_y: p.tilt_y,
            twist: p.twist,
            timestamp_ms: p.timestamp_ms,
            is_corner: p.is_corner,
        }
    }
}

/// Parameters controlling [`NativeStrokePipeline`] geometry processing for one stroke.
#[derive(Debug, Clone)]
pub struct StrokePipelineConfig {
    pub base_size: f32,
    pub min_size_factor: f32,
    pub use_pressure: bool,
    pub pressure_curve_gamma: f32,
    pub brush_pressure_lut: Option<CompiledCurveLut>,
    pub pressure_smoothing: f32,
    pub pressure_input_min: f32,
    pub pressure_input_max: f32,
    pub ignore_global_pressure_curve: bool,
    pub global_pressure_curve: GlobalPressureCurve,
    pub global_pressure_lut: Option<CompiledCurveLut>,
    pub stabilization: f32,
    pub sharp_corners: bool,
    pub post_correction: u8,
    pub smoothing: bool,
    pub enable_flick_taper: bool,
    /// Pressure-driven pointed tips for line-art brushes (see [`NativeStrokePipeline`] tip shaping):
    /// pressure built up while the pen rests at touchdown ramps in over a length proportional to
    /// the line width, and the release at pen-up is reshaped into a tapered point.
    pub natural_pressure_tips: bool,
    pub zoom: f64,
    pub straight_ruler: Option<StraightRulerConfig>,
    pub perspective_ruler: Option<PerspectiveRulerConfig>,
}

impl Default for StrokePipelineConfig {
    fn default() -> Self {
        Self {
            base_size: 16.0,
            min_size_factor: 0.05,
            use_pressure: true,
            pressure_curve_gamma: 1.0,
            brush_pressure_lut: None,
            pressure_smoothing: 0.35,
            pressure_input_min: 0.0,
            pressure_input_max: 1.0,
            ignore_global_pressure_curve: false,
            global_pressure_curve: GlobalPressureCurve::default(),
            global_pressure_lut: None,
            stabilization: 0.0,
            sharp_corners: false,
            post_correction: 0,
            smoothing: true,
            enable_flick_taper: false,
            natural_pressure_tips: false,
            zoom: 1.0,
            straight_ruler: None,
            perspective_ruler: None,
        }
    }
}

/// Output from advancing [`NativeStrokePipeline`] with a pointer-down, move, or up sample.
#[derive(Debug, Clone, Default)]
pub struct PipelineStepOutput {
    /// Newly sealed cubic Bézier segments ready for incremental dab generation.
    pub sealed_segments: Vec<CubicBezierSegment>,
    /// True if this was the initial contact dot (single-point stamp before movement).
    pub initial_point: Option<StrokePoint>,
    /// Finalized post-corrected / flick-tapered full point list (populated on `end()`).
    pub finalized_points: Option<Vec<StrokePoint>>,
}

/// Stateful per-stroke geometry pipeline orchestrating:
/// raw sample -> ruler snap -> global pressure curve -> stabilizer -> width calc ->
/// spline sealing -> ephemeral prediction -> catch-up / flick-taper / post-correction on lift.
#[derive(Debug, Clone)]
pub struct NativeStrokePipeline {
    active: bool,
    config: StrokePipelineConfig,
    stabilizer_mode: StabilizerMode,
    pull_string_radius: f32,
    stabilizer: InputStabilizer,
    spline: SplineGenerator,
    ruler: ActiveRulerSession,
    committed_points: Vec<StrokePoint>,
    last_timestamp_ms: f64,
    tips: TipShaping,
    pen_trace: Option<String>,
}

impl Default for NativeStrokePipeline {
    fn default() -> Self {
        Self::new()
    }
}

impl NativeStrokePipeline {
    pub fn new() -> Self {
        Self {
            active: false,
            config: StrokePipelineConfig::default(),
            stabilizer_mode: StabilizerMode::WeightedEma,
            pull_string_radius: 0.0,
            stabilizer: InputStabilizer::new(StabilizerConfig::default()),
            spline: SplineGenerator::new(0.0),
            ruler: ActiveRulerSession::None,
            committed_points: Vec::with_capacity(256),
            last_timestamp_ms: 0.0,
            pen_trace: None,
            tips: TipShaping::default(),
        }
    }

    /// Configures stabilizer mode (`WeightedEma` vs `PullString` "Lazy Mouse") and optional
    /// explicit pull-string radius in screen pixels (`0.0` = derive from `stabilization`).
    pub fn set_stabilizer_mode(&mut self, mode: StabilizerMode, pull_string_radius: f32) {
        self.stabilizer_mode = mode;
        self.pull_string_radius = pull_string_radius.max(0.0);
        self.stabilizer.set_mode(mode, self.pull_string_radius);
    }

    #[inline]
    pub fn is_active(&self) -> bool {
        self.active
    }

    #[inline]
    pub fn committed_points(&self) -> &[StrokePoint] {
        &self.committed_points
    }

    #[inline]
    pub fn stabilizer(&self) -> &InputStabilizer {
        &self.stabilizer
    }

    #[inline]
    pub fn spline(&self) -> &SplineGenerator {
        &self.spline
    }

    /// The knots the live stroke has drawn so far (tests: what the user is looking at).
    #[cfg(test)]
    pub(crate) fn live_points(&self) -> &[StrokePoint] {
        &self.committed_points
    }

    pub fn reset(&mut self) {
        self.active = false;
        self.stabilizer.reset();
        self.spline.reset();
        self.ruler = ActiveRulerSession::None;
        self.committed_points.clear();
        self.last_timestamp_ms = 0.0;
        self.tips = TipShaping::default();
    }

    #[inline]
    fn eval_global_pressure(&self, raw_pressure: f32) -> f32 {
        if self.config.ignore_global_pressure_curve {
            raw_pressure.clamp(0.0, 1.0)
        } else {
            self.config
                .global_pressure_curve
                .evaluate_raw(raw_pressure, self.config.global_pressure_lut.as_ref())
        }
    }

    /// Calibrated pressure and width of an emitted sample, with the stroke-start tip ramp applied
    /// when [`StrokePipelineConfig::natural_pressure_tips`] is on.
    fn eval_shaped_pressure_and_width(
        &mut self,
        x: f64,
        y: f64,
        timestamp_ms: f64,
        stabilized_pressure: f32,
    ) -> (f32, f32) {
        let (cal_p, width) = self.eval_calibrated_pressure_and_width(stabilized_pressure);
        if !self.config.natural_pressure_tips || !self.config.use_pressure {
            return (cal_p, width);
        }
        let env = self
            .tips
            .start_envelope(x, y, timestamp_ms, cal_p, width, self.config.base_size);
        if env >= 1.0 {
            return (cal_p, width);
        }
        let shaped = cal_p * env;
        (shaped, self.width_for_calibrated(shaped))
    }

    /// While the entry ramp is still running and the pen rests (the stabilizer emits nothing),
    /// keeps swelling the last knot as the ramp's hold time advances, so a press-and-hold dot
    /// grows live instead of only at pen-up.
    fn grow_resting_entry_dot(&mut self, timestamp_ms: f64, pressure: f32) -> PipelineStepOutput {
        if !self.config.natural_pressure_tips || !self.config.use_pressure || self.tips.done {
            return PipelineStepOutput::default();
        }
        let Some(&last) = self.committed_points.last() else {
            return PipelineStepOutput::default();
        };
        let (cal_p, width) =
            self.eval_shaped_pressure_and_width(last.x, last.y, timestamp_ms, pressure);
        if width <= last.width + 0.01 * self.config.base_size.max(1.0) {
            return PipelineStepOutput::default();
        }
        let mut pt = last;
        pt.pressure = cal_p;
        pt.width = width;
        pt.timestamp_ms = timestamp_ms;
        if let Some(l) = self.committed_points.last_mut() {
            *l = pt;
        }
        self.spline.update_last_knot_pressure(pt);
        PipelineStepOutput {
            sealed_segments: Vec::new(),
            initial_point: Some(pt),
            finalized_points: None,
        }
    }

    fn width_for_calibrated(&self, cal_p: f32) -> f32 {
        calculate_stroke_width(
            cal_p,
            self.config.base_size,
            self.config.use_pressure,
            self.config.min_size_factor,
            1.0,
            self.config.brush_pressure_lut.as_ref(),
        )
    }

    #[inline]
    fn eval_calibrated_pressure_and_width(&self, stabilized_pressure: f32) -> (f32, f32) {
        let cal_p = apply_pen_pressure_input_calibration(
            stabilized_pressure,
            self.config.pressure_input_min,
            self.config.pressure_input_max,
            self.config.pressure_curve_gamma,
        );
        let width = calculate_stroke_width(
            cal_p,
            self.config.base_size,
            self.config.use_pressure,
            self.config.min_size_factor,
            1.0,
            self.config.brush_pressure_lut.as_ref(),
        );
        (cal_p, width)
    }

    /// Starts a new stroke on pointer-down (optionally connecting from `shift_anchor` for Shift+Click straight lines).
    #[allow(clippy::too_many_arguments)]
    pub fn begin(
        &mut self,
        doc_x: f64,
        doc_y: f64,
        raw_pressure: f32,
        tilt_x: f32,
        tilt_y: f32,
        twist: f32,
        timestamp_ms: f64,
        alt_override: bool,
        shift_anchor: Option<StrokePoint>,
        config: StrokePipelineConfig,
    ) -> PipelineStepOutput {
        self.config = config;
        self.active = true;
        self.committed_points.clear();
        self.tips = TipShaping::default();
        self.spline = SplineGenerator::new(if self.config.smoothing { 0.0 } else { 1.0 });

        self.ruler = ActiveRulerSession::begin(
            self.config.straight_ruler.as_ref(),
            self.config.perspective_ruler.as_ref(),
            doc_x,
            doc_y,
            self.config.zoom,
            alt_override,
        );

        let (sx, sy) = self.ruler.snap(doc_x, doc_y, alt_override);

        // When snapping to a straight/perspective ruler, bypass heavy stabilization lag
        // so the line tracks the ruler cleanly without fighting the constraint.
        let eff_stab = if self.ruler.is_active() {
            self.config.stabilization.min(2.0)
        } else {
            self.config.stabilization
        };
        let eff_mode = if self.ruler.is_active() {
            StabilizerMode::WeightedEma
        } else {
            self.stabilizer_mode
        };
        self.stabilizer = InputStabilizer::new(StabilizerConfig {
            stabilization: eff_stab,
            sharp_corners: self.config.sharp_corners,
            zoom: self.config.zoom as f32,
            pressure_smoothing: self.config.pressure_smoothing.clamp(0.0, 1.0),
        })
        .with_mode(eff_mode, self.pull_string_radius);

        self.pen_trace = pen_trace::start(format_args!(
            "zoom={} size={} min={} stab={} mode={:?} ps={} sharp={} smooth={}",
            self.config.zoom,
            self.config.base_size,
            self.config.min_size_factor,
            eff_stab,
            eff_mode,
            self.config.pressure_smoothing,
            self.config.sharp_corners,
            self.config.smoothing
        ));
        let gp = self.eval_global_pressure(raw_pressure);
        pen_trace::sample(
            &mut self.pen_trace,
            'B',
            doc_x,
            doc_y,
            raw_pressure,
            gp,
            tilt_x,
            tilt_y,
            twist,
            timestamp_ms,
        );
        let sample = self
            .stabilizer
            .process(sx, sy, gp, tilt_x, tilt_y, twist, timestamp_ms);
        let (cal_p, width) =
            self.eval_shaped_pressure_and_width(sample.x, sample.y, timestamp_ms, sample.pressure);
        let pt = StrokePoint {
            x: sample.x,
            y: sample.y,
            pressure: cal_p,
            width,
            tilt_x: sample.tilt_x,
            tilt_y: sample.tilt_y,
            twist: sample.twist,
            velocity: 0.0,
            timestamp_ms,
            is_corner: false,
        };
        self.last_timestamp_ms = timestamp_ms;

        let mut out = PipelineStepOutput::default();
        if let Some(anchor) = shift_anchor {
            // Shift+Click straight line bridge from previous stroke end to current point
            let mut start_pt = anchor;
            start_pt.timestamp_ms = (timestamp_ms - 8.0).max(0.0);
            start_pt.is_corner = true;
            self.committed_points.push(start_pt);
            self.spline.push_knot(start_pt);
            let mut end_pt = pt;
            end_pt.is_corner = true;
            self.committed_points.push(end_pt);
            out.sealed_segments = self.spline.push_knot(end_pt);
        } else {
            self.committed_points.push(pt);
            self.spline.push_knot(pt);
            out.initial_point = Some(pt);
        }
        out
    }

    /// Processes a pointer-move sample in document coordinates.
    #[allow(clippy::too_many_arguments)]
    pub fn push_move(
        &mut self,
        doc_x: f64,
        doc_y: f64,
        raw_pressure: f32,
        tilt_x: f32,
        tilt_y: f32,
        twist: f32,
        timestamp_ms: f64,
        alt_override: bool,
    ) -> PipelineStepOutput {
        if !self.active {
            return PipelineStepOutput::default();
        }
        let (sx, sy) = self.ruler.snap(doc_x, doc_y, alt_override);
        let gp = self.eval_global_pressure(raw_pressure);
        pen_trace::sample(
            &mut self.pen_trace,
            'M',
            doc_x,
            doc_y,
            raw_pressure,
            gp,
            tilt_x,
            tilt_y,
            twist,
            timestamp_ms,
        );
        let sample = self
            .stabilizer
            .process(sx, sy, gp, tilt_x, tilt_y, twist, timestamp_ms);
        self.last_timestamp_ms = timestamp_ms;

        if !sample.should_emit {
            return self.grow_resting_entry_dot(timestamp_ms, sample.pressure);
        }

        let mut sealed_segments = Vec::new();
        let (cal_p, width) =
            self.eval_shaped_pressure_and_width(sample.x, sample.y, timestamp_ms, sample.pressure);

        // Stationary press-and-swell: update last knot's pressure/width in place and surface as
        // a stationary stamp update so pressing harder without moving swells the dot cleanly.
        if sample.is_stationary_pressure_update {
            let pt = StrokePoint {
                x: sample.x,
                y: sample.y,
                pressure: cal_p,
                width,
                tilt_x: sample.tilt_x,
                tilt_y: sample.tilt_y,
                twist: sample.twist,
                velocity: sample.velocity,
                timestamp_ms,
                is_corner: false,
            };
            if let Some(last) = self.committed_points.last_mut() {
                last.pressure = pt.pressure;
                last.width = pt.width;
                last.tilt_x = pt.tilt_x;
                last.tilt_y = pt.tilt_y;
                last.twist = pt.twist;
                last.timestamp_ms = pt.timestamp_ms;
            }
            self.spline.update_last_knot_pressure(pt);
            return PipelineStepOutput {
                sealed_segments,
                initial_point: Some(pt),
                finalized_points: None,
            };
        }

        // If sharp-corner convergence planned a bounded midpoint, push midpoint before apex
        if let Some(conv) = sample.corner_convergence {
            let mid_pt = StrokePoint {
                x: conv.mid_x,
                y: conv.mid_y,
                pressure: cal_p,
                width,
                tilt_x: sample.tilt_x,
                tilt_y: sample.tilt_y,
                twist: sample.twist,
                velocity: sample.velocity,
                timestamp_ms: timestamp_ms - 0.5,
                is_corner: false,
            };
            self.committed_points.push(mid_pt);
            sealed_segments.extend(self.spline.push_knot(mid_pt));
        }

        let pt = StrokePoint {
            x: sample.x,
            y: sample.y,
            pressure: cal_p,
            width,
            tilt_x: sample.tilt_x,
            tilt_y: sample.tilt_y,
            twist: sample.twist,
            velocity: sample.velocity,
            timestamp_ms,
            is_corner: sample.is_corner,
        };
        self.committed_points.push(pt);
        sealed_segments.extend(self.spline.push_knot(pt));

        // Emit outgoing leg right after a snapped sharp corner in the same step
        if let Some((ox, oy)) = sample.corner_outgoing {
            let out_pt = StrokePoint {
                x: ox,
                y: oy,
                pressure: cal_p,
                width,
                tilt_x: sample.tilt_x,
                tilt_y: sample.tilt_y,
                twist: sample.twist,
                velocity: sample.velocity,
                timestamp_ms: timestamp_ms + 0.1,
                is_corner: false,
            };
            self.committed_points.push(out_pt);
            sealed_segments.extend(self.spline.push_knot(out_pt));
        }

        PipelineStepOutput {
            sealed_segments,
            initial_point: None,
            finalized_points: None,
        }
    }

    /// Generates ephemeral predicted head segments WITHOUT mutating committed knots or bounds.
    pub fn build_predicted_head(&self) -> Vec<CubicBezierSegment> {
        self.build_predicted_head_at(self.stabilizer.last_timestamp_ms())
    }

    /// Generates ephemeral predicted head segments at wall-clock `now_ms` with dwell decay &
    /// curvature damping.
    pub fn build_predicted_head_at(&self, now_ms: f64) -> Vec<CubicBezierSegment> {
        if !self.active || self.committed_points.is_empty() {
            return Vec::new();
        }
        build_predicted_segments_at(
            &self.spline,
            &self.stabilizer,
            self.config.zoom,
            now_ms,
            PredictionConfig::default(),
        )
    }

    /// Finalizes the stroke on pen-up:
    /// 1. Snapshots pre-catch-up raw exit velocity & dwell for honest ballistic flick detection,
    /// 2. Flushes stabilizer catch-up all the way to the exact final stylus coordinate,
    /// 3. Optionally extrapolates ballistic exit flick taper,
    /// 4. Seals remaining spline segments,
    /// 5. Applies CSP post-correction (`post_correction` 0..5) and recomputes exact widths.
    pub fn end(&mut self, lift_timestamp_ms: f64) -> PipelineStepOutput {
        if !self.active {
            return PipelineStepOutput::default();
        }
        let mut sealed_segments = Vec::new();

        // Snapshot true pre-catch-up raw stylus motion & dwell BEFORE flush_catch_up mutates state
        let raw_exit_motion = self.stabilizer.raw_exit_motion(lift_timestamp_ms);
        // Last knot the live stroke had reached when the pen lifted.
        let live_drawn = self.committed_points.len().saturating_sub(1);

        // 1. Flush full stabilizer catch-up tail to exact lift coordinate
        let catchup = self.stabilizer.flush_catch_up(lift_timestamp_ms);
        for s in catchup {
            let (cal_p, width) =
                self.eval_shaped_pressure_and_width(s.x, s.y, s.timestamp_ms, s.pressure);
            let pt = StrokePoint {
                x: s.x,
                y: s.y,
                pressure: cal_p,
                width,
                tilt_x: s.tilt_x,
                tilt_y: s.tilt_y,
                twist: s.twist,
                velocity: s.velocity,
                timestamp_ms: s.timestamp_ms,
                is_corner: false,
            };
            self.committed_points.push(pt);
            sealed_segments.extend(self.spline.push_knot(pt));
        }

        // 2. Ballistic flick taper (when enabled and not ruler-constrained)
        // Raw bypass (stabilization <= 0.001): never extrapolate/tail past the raw lift point.
        if self.config.enable_flick_taper
            && self.config.stabilization > 0.001
            && !self.ruler.is_active()
        {
            let flick_pts = TaperEngine::compute_flick_taper_with_raw_motion(
                &self.committed_points,
                lift_timestamp_ms,
                self.config.zoom,
                self.config.base_size as f64,
                FlickTaperConfig::default(),
                raw_exit_motion,
            );
            for fp in flick_pts {
                self.committed_points.push(fp);
                sealed_segments.extend(self.spline.push_knot(fp));
            }
        }

        // 3. Seal trailing spline segments
        sealed_segments.extend(self.spline.finish());

        // 4. CSP Post-Correction + exact width recomputation from post-corrected pressure
        // Raw bypass (stabilization <= 0.001): post-correction would alter raw geometry, so skip.
        let finalized = if self.config.post_correction > 0
            && self.config.stabilization > 0.001
            && self.committed_points.len() >= 4
        {
            let mut corrected =
                apply_csp_post_correction(&self.committed_points, self.config.post_correction);
            for p in &mut corrected {
                p.width = calculate_stroke_width(
                    p.pressure,
                    self.config.base_size,
                    self.config.use_pressure,
                    self.config.min_size_factor,
                    1.0,
                    self.config.brush_pressure_lut.as_ref(),
                );
            }
            corrected
        } else {
            self.committed_points.clone()
        };
        let mut finalized = finalized;
        if self.config.natural_pressure_tips && self.config.use_pressure {
            let cfg = &self.config;
            shape_release_tip(
                &mut finalized,
                live_drawn,
                raw_exit_motion,
                lift_timestamp_ms,
                self.tips.peak_pressure,
                self.tips.d_ref,
                self.config.zoom,
                |p| {
                    calculate_stroke_width(
                        p,
                        cfg.base_size,
                        cfg.use_pressure,
                        cfg.min_size_factor,
                        1.0,
                        cfg.brush_pressure_lut.as_ref(),
                    )
                },
            );
        }

        pen_trace::sample(
            &mut self.pen_trace,
            'E',
            0.0,
            0.0,
            0.0,
            0.0,
            0.0,
            0.0,
            0.0,
            lift_timestamp_ms,
        );
        pen_trace::finish(&mut self.pen_trace, &finalized);
        self.active = false;
        PipelineStepOutput {
            sealed_segments,
            initial_point: None,
            finalized_points: Some(finalized),
        }
    }
}

// =============================================================================
// Pressure-driven pointed tips (`StrokePipelineConfig::natural_pressure_tips`)
// =============================================================================

/// Start tip length, in line widths: pressure built up at touchdown reaches full strength after
/// travelling this many widths (CSP-style long, needle-sharp entry).
const TIP_IN_WIDTHS: f32 = 6.0;
/// Release tip length, in line widths, over which the pen-up is reshaped into a point.
const TIP_OUT_WIDTHS: f32 = 5.0;
/// Time also advances the entry ramp (after [`TIP_IN_GRACE_MS`]), so press-and-hold dots still
/// swell in full.
const TIP_IN_HOLD_MS: f64 = 400.0;
/// The usual pressure build-up while the pen settles at touchdown (~50-100 ms) never thickens
/// the start on its own.
const TIP_IN_GRACE_MS: f64 = 150.0;
/// Floor for the entry ramp reference width as a share of the brush size, so the near-zero
/// width at touchdown cannot shrink the ramp to a few pixels before the real width is known.
const TIP_IN_MIN_SIZE_SHARE: f32 = 0.15;
/// Neither tip may take more than this share of the stroke, so short flicks keep a body.
const TIP_MAX_STROKE_SHARE: f32 = 0.45;
/// Length of the stroke end, in line widths, in which a lift-off curl is replaced by the
/// line's own continuation.
const TIP_CURL_ZONE_WIDTHS: f32 = 5.0;
/// Most the continued tip may keep turning (radians, ~11 deg).
const TIP_CURL_MAX_TURN_RAD: f64 = 0.2;
/// The heading and curvature a tip continues are read from at least this much of the line (screen
/// px). On a thin line a few widths are only a few pixels, where the rounding of the pen position
/// looks like a real bend and the tip of a straight hatch swerved off by several pixels.
const TIP_HEADING_BASELINE_PX: f64 = 48.0;
/// That longer stretch ends where the line turned more than this (radians) from its final heading,
/// so a corner or a tight curve before the tip never steers it.
const TIP_HEADING_MAX_TURN_RAD: f64 = 0.6;
/// A line that bows less than this (screen px) over that stretch counts as straight.
const TIP_STRAIGHT_BOW_PX: f64 = 0.5;
/// Line drawn this recently before the lift (a frame or two) may still become part of the release
/// point; anything shown longer than that stays exactly as the user saw it.
const TIP_OUT_VISIBLE_MS: f64 = 30.0;
/// A pen that rested this long before lifting has no lifting motion: its end stays as drawn.
const TIP_OUT_DWELL_MS: f64 = 24.0;

/// Ease-out ramp `0 -> 1` with a sharp (linear) start and a seamless (zero-slope) join.
#[inline]
fn tip_ramp(u: f32) -> f32 {
    let v = 1.0 - u.clamp(0.0, 1.0);
    1.0 - v * v
}

/// Per-stroke state of the entry ramp.
#[derive(Debug, Clone, Copy, Default)]
struct TipShaping {
    /// Ramp progress `0..1`, advanced by distance (in widths) and by resting time.
    u: f32,
    /// Distance part of the ramp progress.
    u_dist: f32,
    t0: Option<f64>,
    done: bool,
    last: Option<(f64, f64)>,
    /// Widest un-shaped line width seen so far (canvas px).
    d_ref: f32,
    /// Strongest un-shaped calibrated pressure seen so far.
    peak_pressure: f32,
}

impl TipShaping {
    /// Returns the entry-ramp multiplier for a sample at `(x, y, t)` whose un-shaped calibrated
    /// pressure and width are `cal_p` / `width`.
    fn start_envelope(
        &mut self,
        x: f64,
        y: f64,
        t: f64,
        cal_p: f32,
        width: f32,
        base_size: f32,
    ) -> f32 {
        self.peak_pressure = self.peak_pressure.max(cal_p);
        self.d_ref = self.d_ref.max(width);
        if self.done {
            return 1.0;
        }
        if let Some((lx, ly)) = self.last {
            let ds = (x - lx).hypot(y - ly) as f32;
            let ref_w = self.d_ref.max(TIP_IN_MIN_SIZE_SHARE * base_size);
            let span = (TIP_IN_WIDTHS * ref_w).max(1.0);
            self.u_dist += ds / span;
        }
        let t0 = *self.t0.get_or_insert(t);
        let held = ((t - t0 - TIP_IN_GRACE_MS) / TIP_IN_HOLD_MS).max(0.0) as f32;
        self.u = self.u_dist + held;
        self.last = Some((x, y));
        if self.u >= 1.0 {
            self.done = true;
            return 1.0;
        }
        tip_ramp(self.u)
    }
}

/// Reshapes the end of a finished stroke so the release ends in a point instead of the blunt
/// cap left by the last contact sample (tablets stop reporting at ~20% of working pressure).
/// Only the end that was not drawn yet when the pen lifted (after knot `drawn`) or was drawn in
/// the last [`TIP_OUT_VISIBLE_MS`] before `lift_timestamp_ms` is reshaped, and nothing at all
/// after the pen rested before lifting (`exit` dwell), so nothing visibly snaps at pen-up.
/// The last `TIP_OUT_WIDTHS` line widths follow the held pressure times an ease-out ramp that
/// reaches zero exactly at the lift point; a stroke shorter than half a width is a tap and is
/// restored to a full dot instead.
fn shape_release_tip(
    points: &mut [StrokePoint],
    drawn: usize,
    exit: Option<(f64, f64, f64, f64)>,
    lift_timestamp_ms: f64,
    peak_pressure: f32,
    d_ref: f32,
    zoom: f64,
    width_of: impl Fn(f32) -> f32,
) {
    let n = points.len();
    if n < 1 {
        return;
    }
    let mut arc = Vec::with_capacity(n);
    let mut s = 0.0f64;
    arc.push(0.0f64);
    for i in 1..n {
        s += (points[i].x - points[i - 1].x).hypot(points[i].y - points[i - 1].y);
        arc.push(s);
    }
    let total = s as f32;
    let w_all = points.iter().fold(0.0f32, |m, p| m.max(p.width));

    // A tap: nothing to taper, so show the dot at the pressure the pen actually reached.
    if total < 0.5 * w_all.max(d_ref) {
        for p in points.iter_mut() {
            if p.pressure < peak_pressure {
                p.pressure = peak_pressure;
                p.width = width_of(peak_pressure);
            }
        }
        return;
    }

    // Width of the line just before the release (two fixed-point passes over the end zone).
    let mut w_end = w_all;
    for _ in 0..2 {
        let zone = (TIP_OUT_WIDTHS * w_end) as f64;
        w_end = points
            .iter()
            .zip(&arc)
            .filter(|(_, &a)| s - a <= zone)
            .fold(0.0f32, |m, (p, _)| m.max(p.width));
    }
    // When the hand eases off gradually, the end zone above is already thinner than the line,
    // which would make the tip (and the curl zone) too short: measure the width where the final
    // pressure decline starts instead (within the part of the stroke a tip may take).
    let mut k = n - 1;
    while k > 0
        && points[k - 1].pressure + 0.002 >= points[k].pressure
        && ((s - arc[k - 1]) as f32) <= TIP_MAX_STROKE_SHARE * total
    {
        k -= 1;
    }
    w_end = w_end.max(points[k].width);
    let span = (TIP_OUT_WIDTHS * w_end).min(TIP_MAX_STROKE_SHARE * total);
    // Nothing the user has already been looking at may change at pen-up: only the part not drawn
    // yet when the pen lifted (after knot `drawn`) and what was drawn in the last
    // [`TIP_OUT_VISIBLE_MS`] (one or two frames, too short to notice) becomes the point. A quick
    // flick therefore still gets its full point; a slow ending keeps what it showed and gets a
    // shorter point; a pen that rested before lifting keeps its end exactly as drawn.
    if matches!(exit, Some((_, _, _, dwell)) if dwell > TIP_OUT_DWELL_MS) {
        return;
    }
    let cutoff = lift_timestamp_ms - TIP_OUT_VISIBLE_MS;
    let frozen = (0..=drawn.min(n - 1))
        .rev()
        .find(|&i| points[i].timestamp_ms < cutoff)
        .unwrap_or(0);
    let span = span.min((s - arc[frozen]) as f32);
    if span <= 1e-3 {
        return;
    }

    if straighten_release_curl(points, &arc, w_end, frozen, zoom) {
        s = 0.0;
        for i in 1..n {
            s += (points[i].x - points[i - 1].x).hypot(points[i].y - points[i - 1].y);
            arc[i] = s;
        }
    }

    let mut held = 0.0f32;
    for (p, &a) in points.iter_mut().zip(&arc) {
        let d = (s - a) as f32;
        if d >= span {
            continue;
        }
        held = held.max(p.pressure);
        let shaped = held * tip_ramp(d / span);
        p.pressure = shaped;
        p.width = width_of(shaped);
    }
}

/// Removes the lift-off curl: as the hand lifts, the pen swings sideways or back over the last
/// samples while the pressure collapses, which would draw a hook on the pointed tip. From where
/// the final pressure decline starts (within the last [`TIP_CURL_ZONE_WIDTHS`] line widths) the
/// tip instead continues the line itself: same heading and same curvature the line had just
/// before the release, for as far as the pen still travelled forward. A straight line ends in a
/// straight needle, an arc keeps arcing. Returns `true` if any point moved.
fn straighten_release_curl(
    points: &mut [StrokePoint],
    arc: &[f64],
    w_end: f32,
    first: usize,
    zoom: f64,
) -> bool {
    let n = points.len();
    if n < 3 {
        return false;
    }
    let w = (w_end as f64).max(1e-3);
    let total = arc[n - 1];
    let zone = TIP_CURL_ZONE_WIDTHS as f64 * w;
    let zone_start = arc.iter().position(|&a| total - a <= zone).unwrap_or(n - 1).max(first);
    // Start of the final pressure decline (allowing tiny jitter), but not before the zone.
    let mut r = n - 1;
    while r > zone_start && points[r - 1].pressure + 0.002 >= points[r].pressure {
        r -= 1;
    }
    if r == 0 || r >= n - 1 || points[n - 1].pressure > 0.6 * points[r].pressure {
        return false; // no real release at the end
    }

    // Heading and curvature of the line over the last ~2 widths before the release, or over
    // [`TIP_HEADING_BASELINE_PX`] when that is longer and the line runs smoothly that far.
    let at_or_before = |a: f64| arc[..=r].iter().rposition(|&x| x <= a).unwrap_or(0);
    let dir = |a: usize, b: usize| {
        let (dx, dy) = (points[b].x - points[a].x, points[b].y - points[a].y);
        let len = dx.hypot(dy);
        (len > 1e-6).then(|| (dy.atan2(dx), len))
    };
    let wrap = |a: f64| {
        (a + std::f64::consts::PI).rem_euclid(std::f64::consts::TAU) - std::f64::consts::PI
    };
    let near = at_or_before(arc[r] - 2.0 * w);
    let far = at_or_before(arc[r] - TIP_HEADING_BASELINE_PX / zoom.clamp(0.05, 64.0));
    let mut i0 = near;
    if let Some((th_near, _)) = dir(near, r) {
        while i0 > far {
            let turned = dir(i0 - 1, i0)
                .is_some_and(|(th, _)| wrap(th - th_near).abs() > TIP_HEADING_MAX_TURN_RAD);
            if turned {
                break;
            }
            i0 -= 1;
        }
    }
    let i1 = at_or_before(0.5 * (arc[i0] + arc[r])).max(i0);
    let Some((th2, len2)) = dir(i1, r).or_else(|| dir(i0, r)) else {
        return false;
    };
    let mut kappa = match (i0 < i1).then(|| dir(i0, i1)).flatten() {
        Some((th1, len1)) => {
            wrap(th2 - th1) / (0.5 * (len1 + len2)).max(1e-6)
        }
        None => 0.0,
    };
    // A bow no deeper than the rounding of the pen position is a straight line.
    let chord = arc[r] - arc[i0];
    let bow_px = kappa.abs() * chord * chord / 8.0 * zoom;
    kappa *= (1.0 - TIP_STRAIGHT_BOW_PX / bow_px.max(1e-9)).max(0.0);
    // Heading of the line itself at the release start (its curvature carried to that point).
    let theta0 = th2 + kappa * 0.5 * len2;

    // Tip length: how far the pen still went forward along the line.
    let (ox, oy) = (points[r].x, points[r].y);
    let tip_arc = (arc[n - 1] - arc[r]).max(1e-9);
    let fwd = (points[n - 1].x - ox) * theta0.cos() + (points[n - 1].y - oy) * theta0.sin();
    let len = fwd.clamp(0.0, tip_arc);
    // Never curl the tip itself by more than ~45 deg, however tight the line was turning.
    if kappa.abs() * len > TIP_CURL_MAX_TURN_RAD {
        kappa = kappa.signum() * TIP_CURL_MAX_TURN_RAD / len.max(1e-9);
    }

    let mut moved = false;
    for i in (r + 1)..n {
        let s = len * ((arc[i] - arc[r]) / tip_arc).clamp(0.0, 1.0);
        let (nx, ny) = if kappa.abs() < 1e-9 {
            (ox + s * theta0.cos(), oy + s * theta0.sin())
        } else {
            let th = theta0 + kappa * s;
            (
                ox + (th.sin() - theta0.sin()) / kappa,
                oy - (th.cos() - theta0.cos()) / kappa,
            )
        };
        moved |= (nx - points[i].x).abs() + (ny - points[i].y).abs() > 1e-6;
        points[i].x = nx;
        points[i].y = ny;
    }
    moved
}

// =============================================================================
// Legacy Phase 1–3 compatibility types (retained for existing tests / incremental wiring)
// =============================================================================

/// GPU vertex-instance payload for a simple radial dab (`32 bytes`, 16-byte aligned).
#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
pub struct DabInstance {
    pub center_doc: [f32; 2],
    pub radius_doc: f32,
    pub hardness: f32,
    pub color_rgba: [f32; 4],
}

#[derive(Debug, Default)]
pub struct StrokeDabGenerator {
    active: bool,
    last_doc_x: f32,
    last_doc_y: f32,
    last_pressure: f32,
    residual_dist: f32,
    stroke_is_eraser: bool,
}

impl StrokeDabGenerator {
    #[inline]
    pub fn is_active(&self) -> bool {
        self.active
    }

    #[inline]
    pub fn stroke_is_eraser(&self) -> bool {
        self.stroke_is_eraser
    }

    pub fn reset(&mut self) {
        self.active = false;
        self.residual_dist = 0.0;
        self.stroke_is_eraser = false;
    }

    #[inline]
    fn eval_radius(params: &BrushParams, pressure: f32) -> f32 {
        let base_size = params.size.clamp(0.5, 2000.0);
        let p = pressure.clamp(0.0, 1.0);
        let diam = if params.use_pressure_size {
            let min_r = params.min_size_ratio.clamp(0.0, 1.0);
            let scaled = base_size * (min_r + (1.0 - min_r) * p);
            if p > 0.005 {
                scaled.max(0.35_f32.min(base_size))
            } else {
                scaled.max(0.15)
            }
        } else {
            base_size
        };
        (diam * 0.5).max(0.25)
    }

    #[inline]
    fn eval_dab_alpha(params: &BrushParams, pressure: f32, spacing_ratio: f32) -> f32 {
        let base_opacity = params.opacity.clamp(0.01, 1.0);
        let p = pressure.clamp(0.0, 1.0);
        let target = if params.use_pressure_opacity {
            base_opacity * (0.1 + 0.9 * p)
        } else {
            base_opacity
        };
        let flow_scale = if target >= 0.98 {
            1.0
        } else {
            1.0 - (1.0 - target).powf((spacing_ratio * 2.5).clamp(0.15, 1.0))
        };
        flow_scale.clamp(0.01, 1.0)
    }

    pub fn begin(
        &mut self,
        doc_x: f32,
        doc_y: f32,
        pressure: f32,
        inverted_eraser: bool,
        params: &BrushParams,
        out: &mut Vec<DabInstance>,
    ) {
        self.active = true;
        self.last_doc_x = doc_x;
        self.last_doc_y = doc_y;
        self.last_pressure = pressure.clamp(0.0, 1.0);
        self.residual_dist = 0.0;
        self.stroke_is_eraser = params.is_eraser || inverted_eraser;

        let spacing_ratio = params.spacing.clamp(0.03, 1.0);
        let radius = Self::eval_radius(params, self.last_pressure);
        let alpha = Self::eval_dab_alpha(params, self.last_pressure, spacing_ratio);
        out.push(DabInstance {
            center_doc: [doc_x, doc_y],
            radius_doc: radius,
            hardness: params.hardness.clamp(0.0, 1.0),
            color_rgba: [params.color[0], params.color[1], params.color[2], alpha],
        });
    }

    pub fn push_move(
        &mut self,
        doc_x: f32,
        doc_y: f32,
        pressure: f32,
        params: &BrushParams,
        out: &mut Vec<DabInstance>,
    ) {
        if !self.active {
            return;
        }
        let p1 = pressure.clamp(0.0, 1.0);
        let dx = doc_x - self.last_doc_x;
        let dy = doc_y - self.last_doc_y;
        let seg_len = dx.hypot(dy);
        if seg_len < 1e-4 {
            self.last_pressure = p1;
            return;
        }

        let spacing_ratio = params.spacing.clamp(0.03, 1.0);
        let hardness = params.hardness.clamp(0.0, 1.0);
        let p0 = self.last_pressure;
        let x0 = self.last_doc_x;
        let y0 = self.last_doc_y;

        let mut dist = self.residual_dist;
        let mut emitted = 0u32;
        const MAX_DABS_PER_SEGMENT: u32 = 1024;

        while dist <= seg_len && emitted < MAX_DABS_PER_SEGMENT {
            let t = (dist / seg_len).clamp(0.0, 1.0);
            let p = p0 + (p1 - p0) * t;
            let radius = Self::eval_radius(params, p);
            let step = (radius * 2.0 * spacing_ratio).max(0.5);
            if dist > 0.0 || self.residual_dist == 0.0 {
                let cx = x0 + dx * t;
                let cy = y0 + dy * t;
                let alpha = Self::eval_dab_alpha(params, p, spacing_ratio);
                out.push(DabInstance {
                    center_doc: [cx, cy],
                    radius_doc: radius,
                    hardness,
                    color_rgba: [params.color[0], params.color[1], params.color[2], alpha],
                });
                emitted += 1;
            }
            dist += step;
        }

        self.residual_dist = (dist - seg_len).max(0.0);
        self.last_doc_x = doc_x;
        self.last_doc_y = doc_y;
        self.last_pressure = p1;
    }

    pub fn end(&mut self) {
        self.active = false;
        self.residual_dist = 0.0;
    }
}

#[cfg(test)]
mod raw_bypass_tests {
    use super::*;

    /// A stroke with a gentle zig-zag (post-correction would shift its interior points) and a
    /// flick taper / catch-up tail opportunistically enabled. At stabilization 0.0 the finalized
    /// geometry must be exactly the committed raw samples.
    #[test]
    fn pipeline_raw_zero_stabilization_skips_post_correction_and_taper() {
        let cfg = StrokePipelineConfig {
            base_size: 16.0,
            stabilization: 0.0,
            sharp_corners: true,
            post_correction: 2,
            enable_flick_taper: true,
            smoothing: false,
            use_pressure: true,
            zoom: 1.0,
            ..Default::default()
        };
        let mut pipe = NativeStrokePipeline::new();
        pipe.begin(100.0, 100.0, 0.8, 0.0, 0.0, 0.0, 0.0, false, None, cfg);
        for i in 1..=30 {
            // gentle 1.5px lateral zig-zag: Laplacian post-correction (post_correction=2) would
            // visibly flatten it, yet raw bypass must keep every raw point exactly.
            let y = 100.0 + if i % 2 == 0 { 1.5 } else { -1.5 };
            pipe.push_move(100.0 + i as f64 * 5.0, y, 0.8, 0.0, 0.0, 0.0, i as f64 * 4.0, false);
        }
        let out = pipe.end(31.0 * 4.0).finalized_points.unwrap();
        // 31 samples => exactly 31 raw points, no catch-up tail, no flick taper tail.
        assert_eq!(out.len(), 31, "raw bypass must not append catch-up/taper points");
        assert_eq!(out[0].x, 100.0);
        assert_eq!(out[0].y, 100.0);
        for i in 1..=30 {
            let want_y = 100.0 + if i % 2 == 0 { 1.5 } else { -1.5 };
            assert_eq!(out[i].x, 100.0 + i as f64 * 5.0, "raw x at {i}");
            assert_eq!(out[i].y, want_y, "raw y at {i} (post-correction skipped)");
        }
    }
}
