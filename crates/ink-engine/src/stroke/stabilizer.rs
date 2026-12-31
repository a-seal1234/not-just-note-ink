//! Native Rust stroke input stabilizer & CSP Post-Correction.
//!
//! Zero-inertia, sample-rate-invariant input stabilizer:
//! - 1-Euro asymmetric attack/decay filter for pen pressure
//! - Smooth zero-offset CSP stabilization curve (`0..50` -> `0..48 px`, no level-1 cliff)
//! - Strictly 1st-order direct spatial tracking (`pos += (eff - pos) * k`): always steers
//!   straight toward the current pen tip with zero directional inertia, zero rubber-band
//!   velocity stretching, zero `inst_vel` gain pumping, and mathematically zero overshoot
//! - Dwell-gated crisp stationary settle (only activates after genuine rest >= 12 ms)
//! - Targeted stylus lift-off coil wobble guard (rejects near-zero-pressure pen-up hooks)
//! - Confirmed sharp-corner snapping (`sharpCorners`, >= ~80 deg) with bounded
//!   `CornerConvergencePlan` sub-steps
//! - Curve-following pen-up catch-up (`flush_catch_up`) blended along recent raw geometry
//! - CSP Post-Correction (`apply_csp_post_correction`, 0..5 passes preserving sharp corners)

use super::StrokePoint;
use serde::{Deserialize, Serialize};

/// Selectable stabilizer physics algorithm.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StabilizerMode {
    /// Crisp 0..50 single-stage isotropic direct spatial smoothing (zero inertial overshoot).
    #[default]
    WeightedEma,
    /// True Pull-String ("Lazy Mouse") fixed-radius deadzone string for ultra-clean comic inking.
    PullString,
}

/// Raw samples kept for the pen-up catch-up (long enough to span the stabilizer lag on slow strokes).
const RAW_HISTORY_LEN: usize = 96;
/// Raw samples sharp-corner detection looks back over.
const CORNER_HISTORY_LEN: usize = 32;
/// 1-Euro derivative cutoff for the pressure filter.
const PRESSURE_DERIVATIVE_CUTOFF_HZ: f64 = 5.0;

#[inline]
fn clamp_f64(v: f64, lo: f64, hi: f64) -> f64 {
    v.clamp(lo, hi)
}

#[inline]
fn exp_ema_alpha(dt_ms: f64, tau_ms: f64) -> f64 {
    1.0 - (-dt_ms.max(0.1) / tau_ms.max(0.1)).exp()
}

#[inline]
fn wrap_angle_delta_deg(delta: f32) -> f32 {
    let mut d = delta % 360.0;
    if d > 180.0 {
        d -= 360.0;
    } else if d <= -180.0 {
        d += 360.0;
    }
    d
}

#[inline]
fn alpha_from_cutoff(dt_sec: f64, cutoff_hz: f64) -> f64 {
    let tau = 1.0 / (2.0 * std::f64::consts::PI * cutoff_hz.max(0.001));
    1.0 / (1.0 + tau / dt_sec.max(1e-4))
}

/// 1-Euro low-pass filter axis with optional asymmetric attack/decay responsiveness
/// (used for fast pen-down attack + smooth lift decay on pressure).
#[derive(Debug, Clone)]
pub struct OneEuroAxis {
    min_cutoff: f64,
    beta: f64,
    d_cutoff: f64,
    x_prev: Option<f64>,
    dx_prev: f64,
}

impl OneEuroAxis {
    pub fn new(min_cutoff: f64, beta: f64, d_cutoff: f64) -> Self {
        Self {
            min_cutoff,
            beta,
            d_cutoff,
            x_prev: None,
            dx_prev: 0.0,
        }
    }

    pub fn reset(&mut self) {
        self.x_prev = None;
        self.dx_prev = 0.0;
    }

    pub fn filter(&mut self, value: f64, dt_sec: f64) -> f64 {
        let Some(prev) = self.x_prev else {
            self.x_prev = Some(value);
            self.dx_prev = 0.0;
            return value;
        };
        let dt = dt_sec.clamp(1.0 / 1000.0, 0.1);
        let raw_dx = (value - prev) / dt;
        let a_d = alpha_from_cutoff(dt, self.d_cutoff);
        let dx_hat = a_d * raw_dx + (1.0 - a_d) * self.dx_prev;

        // Asymmetric pressure responsiveness: faster attack when pressing down
        let speed_boost = if raw_dx > 0.0 { 1.35 } else { 1.0 };
        let cutoff = (self.min_cutoff + self.beta * dx_hat.abs() * speed_boost).max(0.1);
        let a = alpha_from_cutoff(dt, cutoff);
        let x_hat = a * value + (1.0 - a) * prev;

        self.x_prev = Some(x_hat);
        self.dx_prev = dx_hat;
        x_hat
    }
}

#[derive(Debug, Clone, Copy)]
pub struct StabilizerConfig {
    /// CSP stabilization level `0..=50`.
    pub stabilization: f32,
    /// Enable sharp-corner detection and smooth corner convergence.
    pub sharp_corners: bool,
    /// Current viewport zoom (for screen-pixel calibration).
    pub zoom: f32,
    /// Optional pressure smoothing intensity (`0.0..=1.0`, default 0.35).
    pub pressure_smoothing: f32,
}

impl Default for StabilizerConfig {
    fn default() -> Self {
        Self {
            stabilization: 0.0,
            sharp_corners: false,
            zoom: 1.0,
            pressure_smoothing: 0.35,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct StabilizedSample {
    pub x: f64,
    pub y: f64,
    pub pressure: f32,
    pub tilt_x: f32,
    pub tilt_y: f32,
    pub twist: f32,
    pub timestamp_ms: f64,
    /// Document-space speed (`px/ms`).
    pub velocity: f64,
    pub is_corner: bool,
    pub should_emit: bool,
    /// Optional bounded convergence sub-steps before the corner vertex itself.
    pub corner_convergence: Option<CornerConvergencePlan>,
    /// Optional outgoing post-apex point emitted in the same step as a sharp-corner snap.
    pub corner_outgoing: Option<(f64, f64)>,
    /// True when emission was triggered by a stationary pressure change (press-and-swell).
    pub is_stationary_pressure_update: bool,
}

/// Bounded sub-path bridging the lagged stabilizer point smoothly into a detected
/// sharp corner vertex (prevents visual teleports while maintaining exact C0 apex).
#[derive(Debug, Clone, Copy)]
pub struct CornerConvergencePlan {
    pub mid_x: f64,
    pub mid_y: f64,
    pub apex_x: f64,
    pub apex_y: f64,
}

/// Result of a chord-window cusp detection: the bump-free apex (already projected forward past
/// `last_out` when needed), the stylus channels the pen had at the apex, and an optional bounded
/// convergence plan for lagged modes.
#[derive(Debug, Clone, Copy)]
struct CornerSnap {
    apex_x: f64,
    apex_y: f64,
    pressure: f32,
    tilt_x: f32,
    tilt_y: f32,
    twist: f32,
    convergence: Option<CornerConvergencePlan>,
}

#[derive(Debug, Clone, Copy)]
struct RawEntry {
    x: f64,
    y: f64,
    /// Pressure the pen reported here (unfiltered, so the pen-up catch-up replays the release
    /// exactly where it happened) and the smoothed tilt / twist.
    pressure: f32,
    tilt_x: f32,
    tilt_y: f32,
    twist: f32,
    ts_ms: f64,
}

/// CSP-calibrated input stabilizer matching `InputStabilizer.ts` plus Pull-String ("Lazy Mouse") mode.
#[derive(Debug, Clone)]
pub struct InputStabilizer {
    config: StabilizerConfig,
    mode: StabilizerMode,
    pull_string_radius_px: f32,
    pressure_filter: OneEuroAxis,

    // Single-stage direct stabilized position (in document space) — strictly 1st-order
    // so the tip always moves directly toward the pen with zero directional inertia.
    pos_x: f64,
    pos_y: f64,
    // Stylus channels at the stabilized position `(pos_x, pos_y)`. They are smoothed with the
    // same gain as the position, so the width drawn at a spot is the pressure the pen had
    // around that spot. Before this, pressure ran `L` px ahead of the lagging tip: a release
    // landed early and the catch-up tail was drawn as a hair-thin needle (the "shoelace" end).
    pos_pressure: f32,
    pos_tilt_x: f32,
    pos_tilt_y: f32,
    pos_twist: f32,

    // Last emitted point & raw pointer tracking
    last_out_x: f64,
    last_out_y: f64,
    /// Unit direction of the last emitted step (for a kink-free pen-up catch-up tail).
    out_dir: Option<(f64, f64)>,
    last_raw_x: f64,
    last_raw_y: f64,
    motion_anchor_x: f64,
    motion_anchor_y: f64,
    last_timestamp_ms: f64,
    /// Timestamp of the last genuine raw stylus motion (never inflated by stationary rest or catch-up).
    last_motion_ts_ms: f64,
    last_pressure: f32,
    last_emitted_pressure: f32,
    last_raw_pressure: f32,
    pressure_falling_streak: u32,
    last_tilt_x: f32,
    last_tilt_y: f32,
    last_twist: f32,

    // Velocity, tangent & curvature tracking (all time-normalized EMAs)
    ema_vel_doc_per_ms: f64,
    angular_rate_rad_per_ms: f64,
    tangent_x: f64,
    tangent_y: f64,
    has_tangent: bool,
    total_travel_screen: f64,

    // Lift-off wobble guard & sharp-corner / curve-catch-up raw history
    recent_raw: Vec<RawEntry>,
    liftoff_hold_count: u32,
    initialized: bool,
    sample_count: u64,
    last_corner_sample: u64,
}

impl InputStabilizer {
    fn pressure_filter_params(pressure_smoothing: f32) -> (f64, f64) {
        let p_smooth = pressure_smoothing.clamp(0.0, 1.0) as f64;
        // Exact factory default at 0.35 -> (min_cutoff = 4.6 Hz, beta = 14.0)
        // preserving calibrated low-latency G-Pen attack/release & jitter suppression.
        if p_smooth <= 0.35 {
            let t = p_smooth / 0.35;
            let min_cutoff = 40.0 * (4.6 / 40.0_f64).powf(t);
            let beta = 36.0 + (14.0 - 36.0) * t;
            (min_cutoff, beta)
        } else {
            let t = (p_smooth - 0.35) / 0.65;
            let min_cutoff = 4.6 * (1.2 / 4.6_f64).powf(t);
            let beta = 14.0 * (3.5 / 14.0_f64).powf(t);
            (min_cutoff, beta)
        }
    }

    pub fn new(config: StabilizerConfig) -> Self {
        let (min_cutoff, beta) = Self::pressure_filter_params(config.pressure_smoothing);
        Self {
            config,
            mode: StabilizerMode::WeightedEma,
            pull_string_radius_px: 0.0,
            // Derivative cutoff 5 Hz: the filter notices a real press / release within a couple of
            // samples (about half the lag of 1.5 Hz, so line starts and ends are not drawn one
            // sample late and blunt) while resting jitter is still damped about 3x.
            pressure_filter: OneEuroAxis::new(min_cutoff, beta, PRESSURE_DERIVATIVE_CUTOFF_HZ),
            pos_x: 0.0,
            pos_y: 0.0,
            pos_pressure: 0.5,
            pos_tilt_x: 0.0,
            pos_tilt_y: 0.0,
            pos_twist: 0.0,
            last_out_x: 0.0,
            last_out_y: 0.0,
            out_dir: None,
            last_raw_x: 0.0,
            last_raw_y: 0.0,
            motion_anchor_x: 0.0,
            motion_anchor_y: 0.0,
            last_timestamp_ms: 0.0,
            last_motion_ts_ms: 0.0,
            last_pressure: 0.5,
            last_emitted_pressure: 0.5,
            last_raw_pressure: 0.5,
            pressure_falling_streak: 0,
            last_tilt_x: 0.0,
            last_tilt_y: 0.0,
            last_twist: 0.0,
            ema_vel_doc_per_ms: 0.0,
            angular_rate_rad_per_ms: 0.0,
            tangent_x: 1.0,
            tangent_y: 0.0,
            has_tangent: false,
            total_travel_screen: 0.0,
            recent_raw: Vec::with_capacity(RAW_HISTORY_LEN + 1),
            liftoff_hold_count: 0,
            initialized: false,
            sample_count: 0,
            last_corner_sample: 0,
        }
    }

    /// Configures stabilizer mode (`WeightedEma` vs `PullString` "Lazy Mouse") and optional
    /// explicit pull-string radius in screen pixels (0 = derive from `stabilization` slider).
    pub fn with_mode(mut self, mode: StabilizerMode, pull_string_radius_px: f32) -> Self {
        self.mode = mode;
        self.pull_string_radius_px = pull_string_radius_px.max(0.0);
        self
    }

    pub fn set_mode(&mut self, mode: StabilizerMode, pull_string_radius_px: f32) {
        self.mode = mode;
        self.pull_string_radius_px = pull_string_radius_px.max(0.0);
    }

    #[inline]
    pub fn mode(&self) -> StabilizerMode {
        self.mode
    }

    pub fn update_config(&mut self, config: StabilizerConfig) {
        self.config = config;
    }

    pub fn reset(&mut self) {
        self.pressure_filter.reset();
        self.initialized = false;
        self.out_dir = None;
        self.has_tangent = false;
        self.total_travel_screen = 0.0;
        self.ema_vel_doc_per_ms = 0.0;
        self.angular_rate_rad_per_ms = 0.0;
        self.last_motion_ts_ms = 0.0;
        self.last_emitted_pressure = 0.5;
        self.pos_pressure = 0.5;
        self.pos_tilt_x = 0.0;
        self.pos_tilt_y = 0.0;
        self.pos_twist = 0.0;
        self.pressure_falling_streak = 0;
        self.recent_raw.clear();
        self.liftoff_hold_count = 0;
        self.sample_count = 0;
        self.last_corner_sample = 0;
    }

    #[inline]
    pub fn last_output(&self) -> (f64, f64) {
        (self.last_out_x, self.last_out_y)
    }

    #[inline]
    pub fn last_raw(&self) -> (f64, f64) {
        (self.last_raw_x, self.last_raw_y)
    }

    #[inline]
    pub fn last_raw_pressure(&self) -> f32 {
        self.last_raw_pressure
    }

    #[inline]
    pub fn last_timestamp_ms(&self) -> f64 {
        self.last_timestamp_ms
    }

    /// Timestamp of the last genuine pre-catch-up raw stylus motion (`ms`).
    #[inline]
    pub fn last_motion_timestamp_ms(&self) -> f64 {
        self.last_motion_ts_ms
    }

    #[inline]
    pub fn velocity_doc_per_ms(&self) -> f64 {
        self.ema_vel_doc_per_ms
    }

    /// Time-normalized EMA of turn rate (`rad/ms`) for prediction curvature damping.
    #[inline]
    pub fn angular_rate_rad_per_ms(&self) -> f64 {
        self.angular_rate_rad_per_ms
    }

    #[inline]
    pub fn stabilization_level(&self) -> f32 {
        self.config.stabilization
    }

    /// True when `stabilization` is effectively 0.0 in WeightedEma mode: positions are emitted 1:1
    /// (raw bypass) with no smoothing, no min-emit dropping, no lift-off hold, no pressure /
    /// tilt / twist / velocity filtering. Chord-window cusp detection still runs.
    #[inline]
    fn is_raw_bypass(&self) -> bool {
        self.mode == StabilizerMode::WeightedEma && self.config.stabilization <= 0.001
    }

    /// Interior Bézier control points bridging `pos` smoothly toward `last_raw` when opt-in
    /// prediction catch-up is explicitly requested.
    #[inline]
    pub fn cascade_control_points(&self) -> ((f64, f64), (f64, f64)) {
        let c1 = (
            self.pos_x + (self.last_raw_x - self.pos_x) * (1.0 / 3.0),
            self.pos_y + (self.last_raw_y - self.pos_y) * (1.0 / 3.0),
        );
        let c2 = (
            self.pos_x + (self.last_raw_x - self.pos_x) * (2.0 / 3.0),
            self.pos_y + (self.last_raw_y - self.pos_y) * (2.0 / 3.0),
        );
        (c1, c2)
    }

    #[inline]
    pub fn tangent(&self) -> (f64, f64, bool) {
        (self.tangent_x, self.tangent_y, self.has_tangent)
    }

    /// Computes pre-catch-up exit speed (`doc px/ms`), unit direction `(dir_x, dir_y)`, and
    /// genuine dwell duration (`ms`) strictly from raw stylus motion samples before `flush_catch_up`.
    pub fn raw_exit_motion(&self, lift_timestamp_ms: f64) -> Option<(f64, f64, f64, f64)> {
        if !self.initialized {
            return None;
        }
        let safe_zoom = (self.config.zoom as f64).clamp(0.05, 64.0);
        let dwell_ms = (lift_timestamp_ms - self.last_motion_ts_ms).max(0.0);
        if self.recent_raw.len() < 2 {
            // Explicitly report stationary raw velocity so TaperEngine never falls back to flush_catch_up!
            return Some((0.0, 1.0, 0.0, dwell_ms));
        }
        // Find last genuinely moving raw sample (measured in screen px so 1600% zoom flicks work)
        let mut end_idx = self.recent_raw.len() - 1;
        while end_idx > 0 {
            let a = self.recent_raw[end_idx - 1];
            let b = self.recent_raw[end_idx];
            if (b.x - a.x).hypot(b.y - a.y) * safe_zoom > 0.25 {
                break;
            }
            end_idx -= 1;
        }
        let end = self.recent_raw[end_idx];
        // Window spanning ~24 ms (up to 6 raw samples back)
        let mut start_idx = end_idx.saturating_sub(1);
        while start_idx > 0 && end_idx - start_idx < 6 && (end.ts_ms - self.recent_raw[start_idx].ts_ms) < 24.0 {
            start_idx -= 1;
        }
        let start = self.recent_raw[start_idx];
        let dx = end.x - start.x;
        let dy = end.y - start.y;
        let dist = dx.hypot(dy);
        let dt_ms = (end.ts_ms - start.ts_ms).max(1.0);
        if dist * safe_zoom < 1.0 {
            // Recent raw samples were all stationary: return explicit 0 speed + dwell so flick stays suppressed!
            return Some((0.0, 1.0, 0.0, dwell_ms));
        }
        Some((dist / dt_ms, dx / dist, dy / dist, dwell_ms))
    }

    /// Computes smooth, zero-offset stabilization length in screen pixels (`level` in `0..=50`).
    /// Continuous from `0.0 px` at level 0 (`~0.5 px` at level 1, `~5.8 px` at level 10,
    /// `~11.8 px` at level 18, `48.0 px` at level 50) — no jarring cliff jump at low levels.
    #[inline]
    pub fn csp_base_length_px(stabilization: f32) -> f64 {
        let lvl = (stabilization as f64).clamp(0.0, 50.0);
        if lvl <= 0.001 {
            return 0.0;
        }
        let t = lvl / 50.0;
        24.0 * t + 24.0 * t * t
    }

    /// Stationary settle time constant (ms) used ONLY once the nib has come to genuine rest
    /// (`dwell >= 12 ms`). Crisp single-stage decay (`~9 ms` at level 6, `~12 ms` at level 15,
    /// `~17.5 ms` at level 30) so resting tips close promptly onto the cursor without oozing.
    #[inline]
    pub fn settle_tau_ms(stabilization: f32) -> f64 {
        7.0 + 0.35 * (stabilization as f64).clamp(0.0, 50.0)
    }

    /// Processes a single incoming pointer sample in document space.
    #[allow(clippy::too_many_arguments)]
    pub fn process(
        &mut self,
        raw_x: f64,
        raw_y: f64,
        pressure: f32,
        tilt_x: f32,
        tilt_y: f32,
        twist: f32,
        timestamp_ms: f64,
    ) -> StabilizedSample {
        let safe_p = if pressure.is_finite() {
            pressure.clamp(0.0, 1.0)
        } else {
            self.last_pressure
        };
        let safe_zoom = (self.config.zoom as f64).clamp(0.05, 64.0);
        let raw_bypass = self.is_raw_bypass();

        if !self.initialized {
            self.initialized = true;
            self.pos_x = raw_x;
            self.pos_y = raw_y;
            self.last_out_x = raw_x;
            self.last_out_y = raw_y;
            self.out_dir = None;
            self.last_raw_x = raw_x;
            self.last_raw_y = raw_y;
            self.motion_anchor_x = raw_x;
            self.motion_anchor_y = raw_y;
            self.last_timestamp_ms = timestamp_ms;
            self.last_motion_ts_ms = timestamp_ms;
            let p_out = if raw_bypass || self.config.pressure_smoothing <= 0.005 {
                safe_p
            } else {
                (self.pressure_filter.filter(safe_p as f64, 0.008) as f32).clamp(0.0, 1.0)
            };
            self.last_pressure = p_out;
            self.last_emitted_pressure = p_out;
            self.last_raw_pressure = safe_p;
            self.pressure_falling_streak = 0;
            self.last_tilt_x = tilt_x;
            self.last_tilt_y = tilt_y;
            self.last_twist = twist;
            self.pos_pressure = p_out;
            self.pos_tilt_x = tilt_x;
            self.pos_tilt_y = tilt_y;
            self.pos_twist = twist;
            self.ema_vel_doc_per_ms = 0.0;
            self.angular_rate_rad_per_ms = 0.0;
            self.total_travel_screen = 0.0;
            self.liftoff_hold_count = 0;
            self.sample_count = 1;
            self.recent_raw.clear();
            self.recent_raw.push(RawEntry {
                x: raw_x,
                y: raw_y,
                pressure: p_out,
                tilt_x,
                tilt_y,
                twist,
                ts_ms: timestamp_ms,
            });
            return StabilizedSample {
                x: raw_x,
                y: raw_y,
                pressure: p_out,
                tilt_x,
                tilt_y,
                twist,
                timestamp_ms,
                velocity: 0.0,
                is_corner: false,
                should_emit: true,
                corner_convergence: None,
                corner_outgoing: None,
                is_stationary_pressure_update: false,
            };
        }

        self.sample_count += 1;
        let dt_ms = (timestamp_ms - self.last_timestamp_ms).clamp(0.5, 100.0);
        let dt_sec = dt_ms * 0.001;

        let raw_dx = raw_x - self.last_raw_x;
        let raw_dy = raw_y - self.last_raw_y;
        let raw_dist_doc = raw_dx.hypot(raw_dy);
        let raw_dist_screen = raw_dist_doc * safe_zoom;

        // Track strictly falling pressure streak so constant light sketching (e.g. p = 0.012)
        // never triggers lift-off freeze or suppresses sharp corners.
        if safe_p < self.last_raw_pressure - 0.003 {
            self.pressure_falling_streak = self.pressure_falling_streak.saturating_add(1);
        } else if safe_p > self.last_raw_pressure + 0.003 {
            self.pressure_falling_streak = 0;
        }

        // 1. Targeted stylus lift-off wobble guard:
        // Restricted strictly to collapsing near-zero pressure on pen-up so pen-up coil jumps
        // cannot inject a sideways hook, while mid-stroke hatching reversals remain instant.
        let mut eff_x = raw_x;
        let mut eff_y = raw_y;
        let mut held_glitch = false;
        let is_liftoff_pressure = (safe_p <= 0.035 && self.last_raw_pressure > 0.06)
            || (safe_p <= 0.015
                && self.pressure_falling_streak >= 1
                && safe_p < self.last_raw_pressure);

        if !raw_bypass && self.has_tangent && self.total_travel_screen >= 6.0 && raw_dist_screen > 1.5 {
            let ux = raw_dx / raw_dist_doc.max(1e-6);
            let uy = raw_dy / raw_dist_doc.max(1e-6);
            let fwd_dot = ux * self.tangent_x + uy * self.tangent_y;

            if is_liftoff_pressure && fwd_dot < 0.25 && self.liftoff_hold_count < 2 {
                self.liftoff_hold_count += 1;
                eff_x = self.last_raw_x;
                eff_y = self.last_raw_y;
                held_glitch = true;
            } else if !is_liftoff_pressure {
                self.liftoff_hold_count = 0;
            }
        } else if !is_liftoff_pressure {
            self.liftoff_hold_count = 0;
        }

        let step_dx = eff_x - self.last_raw_x;
        let step_dy = eff_y - self.last_raw_y;
        let step_dist_doc = step_dx.hypot(step_dy);
        let step_dist_screen = step_dist_doc * safe_zoom;
        self.total_travel_screen += step_dist_screen;
        if !held_glitch {
            // Rate-invariant motion anchor: detects genuine travel >= 0.6 screen px across any
            // polling rate (60-1000 Hz) while ignoring sub-pixel resting electromagnetic jitter.
            let anchor_dist_screen =
                (eff_x - self.motion_anchor_x).hypot(eff_y - self.motion_anchor_y) * safe_zoom;
            if anchor_dist_screen >= 0.6 {
                self.motion_anchor_x = eff_x;
                self.motion_anchor_y = eff_y;
                self.last_motion_ts_ms = timestamp_ms;
            }
        }

        // Time-normalized EMAs (rate-invariant across 60 Hz mouse, 240 Hz WinInk, 500+ Hz WinTab)
        let inst_vel = step_dist_doc / dt_ms;
        let velocity = if raw_bypass {
            // True 0.0 bypass: direct step velocity, no EMA.
            self.ema_vel_doc_per_ms = inst_vel;
            inst_vel
        } else {
            let vel_alpha = exp_ema_alpha(dt_ms, 12.0);
            self.ema_vel_doc_per_ms += (inst_vel - self.ema_vel_doc_per_ms) * vel_alpha;
            self.ema_vel_doc_per_ms
        };

        // Pressure 1-Euro filtering (0% smoothing = raw instantaneous zero-latency stylus response)
        let filtered_p = if raw_bypass || self.config.pressure_smoothing <= 0.005 {
            safe_p
        } else {
            (self.pressure_filter.filter(safe_p as f64, dt_sec) as f32).clamp(0.0, 1.0)
        };
        // Time-normalized tilt / twist EMA — bypassed entirely in raw mode (raw channels pass through).
        let (smooth_tx, smooth_ty, smooth_twist) = if raw_bypass {
            self.last_tilt_x = tilt_x;
            self.last_tilt_y = tilt_y;
            self.last_twist = twist;
            (tilt_x, tilt_y, twist)
        } else {
            // Time-normalized tilt smoothing (tau = 5 ms)
            let tilt_alpha = exp_ema_alpha(dt_ms, 5.0) as f32;
            let stx = self.last_tilt_x + (tilt_x - self.last_tilt_x) * tilt_alpha;
            let sty = self.last_tilt_y + (tilt_y - self.last_tilt_y) * tilt_alpha;
            self.last_tilt_x = stx;
            self.last_tilt_y = sty;
            // Time-normalized circular EMA for barrel twist (tau = 6 ms, wraps cleanly across 0/360)
            let stw = if (twist - self.last_twist).abs() < 1e-6 {
                twist
            } else {
                let twist_alpha = exp_ema_alpha(dt_ms, 6.0) as f32;
                let d_twist = wrap_angle_delta_deg(twist - self.last_twist);
                (self.last_twist + d_twist * twist_alpha).rem_euclid(360.0)
            };
            self.last_twist = stw;
            (stx, sty, stw)
        };
        self.last_pressure = filtered_p;
        self.last_raw_pressure = safe_p;

        let level = self.config.stabilization.clamp(0.0, 50.0);
        let tan_alpha = exp_ema_alpha(dt_ms, 7.0);
        let ang_alpha = exp_ema_alpha(dt_ms, 16.0);

        // Shared chord-window cusp check for the raw-bypass and Pull-String paths. Those paths
        // return below, so the normal-mode corner block (which sits after them) would never run;
        // detect the apex here instead, under the same guards, and let each path emit it.
        let fast_corner: Option<CornerSnap> = if (raw_bypass || self.mode == StabilizerMode::PullString)
            && self.config.sharp_corners
            && !held_glitch
            && !is_liftoff_pressure
            && self.total_travel_screen >= 12.0
            && self.recent_raw.len() >= 3
            && self.sample_count.saturating_sub(self.last_corner_sample) >= 3
        {
            self.detect_sharp_corner(eff_x, eff_y, safe_zoom)
                .map(|(apex_x, apex_y)| {
                    self.build_corner_snap(apex_x, apex_y, safe_zoom, !raw_bypass)
                })
        } else {
            None
        };

        // True 0.0 bypass (WeightedEma, stabilization <= 0.001): 1:1 raw pointer tracking. No
        // position smoothing, no min-emit point dropping, no lift-off hold, no pressure / tilt /
        // twist / velocity filtering. Internal tracking (history, tangent, travel) still runs so
        // the chord-window cusp detector above can fire; a detected apex is emitted as a corner
        // knot followed by the raw outgoing sample (never positional lag averaging).
        if raw_bypass {
            if let Some(corner) = fast_corner {
                return self.emit_corner_snap(
                    &corner,
                    eff_x,
                    eff_y,
                    safe_p,
                    filtered_p,
                    smooth_tx,
                    smooth_ty,
                    smooth_twist,
                    timestamp_ms,
                    safe_zoom,
                    level,
                    true,
                );
            }
            let out_dx = eff_x - self.last_out_x;
            let out_dy = eff_y - self.last_out_y;
            let out_dist_doc = out_dx.hypot(out_dy);
            if out_dist_doc > 1e-4 && self.total_travel_screen >= 2.0 {
                let nx = out_dx / out_dist_doc;
                let ny = out_dy / out_dist_doc;
                if self.has_tangent {
                    let dot = (self.tangent_x * nx + self.tangent_y * ny).clamp(-1.0, 1.0);
                    let d_theta = dot.acos();
                    self.angular_rate_rad_per_ms +=
                        ((d_theta / dt_ms) - self.angular_rate_rad_per_ms) * ang_alpha;
                    let bx = self.tangent_x * (1.0 - tan_alpha) + nx * tan_alpha;
                    let by = self.tangent_y * (1.0 - tan_alpha) + ny * tan_alpha;
                    let blen = bx.hypot(by);
                    if blen > 1e-5 {
                        self.tangent_x = bx / blen;
                        self.tangent_y = by / blen;
                    }
                } else {
                    self.tangent_x = nx;
                    self.tangent_y = ny;
                    self.has_tangent = true;
                }
            } else {
                self.angular_rate_rad_per_ms *= 1.0 - ang_alpha;
            }

            self.pos_x = eff_x;
            self.pos_y = eff_y;
            self.pos_pressure = filtered_p;
            self.pos_tilt_x = smooth_tx;
            self.pos_tilt_y = smooth_ty;
            self.pos_twist = smooth_twist;
            self.set_last_out(eff_x, eff_y);
            self.last_emitted_pressure = filtered_p;
            self.last_raw_x = eff_x;
            self.last_raw_y = eff_y;
            self.last_timestamp_ms = timestamp_ms;
            self.push_raw_history(eff_x, eff_y, safe_p, smooth_tx, smooth_ty, smooth_twist, timestamp_ms);
            return StabilizedSample {
                x: eff_x,
                y: eff_y,
                pressure: filtered_p,
                tilt_x: smooth_tx,
                tilt_y: smooth_ty,
                twist: smooth_twist,
                timestamp_ms,
                velocity,
                is_corner: false,
                should_emit: true,
                corner_convergence: None,
                corner_outgoing: None,
                is_stationary_pressure_update: false,
            };
        }

        // Pull-String ("Lazy Mouse") mode: tip rests inside fixed deadzone radius until string pulls taut.
        if self.mode == StabilizerMode::PullString {
            if let Some(corner) = fast_corner {
                return self.emit_corner_snap(
                    &corner,
                    eff_x,
                    eff_y,
                    safe_p,
                    filtered_p,
                    smooth_tx,
                    smooth_ty,
                    smooth_twist,
                    timestamp_ms,
                    safe_zoom,
                    level,
                    false,
                );
            }
            let radius_screen = if self.pull_string_radius_px > 0.5 {
                self.pull_string_radius_px as f64
            } else {
                Self::csp_base_length_px(level)
            };
            let radius_doc = (radius_screen / safe_zoom).max(0.0);
            let dx = eff_x - self.pos_x;
            let dy = eff_y - self.pos_y;
            let dist = dx.hypot(dy);
            if dist > radius_doc && dist > 1e-6 {
                let pull = (dist - radius_doc) / dist;
                self.pos_x += dx * pull;
                self.pos_y += dy * pull;
                self.advance_pos_channels(filtered_p, smooth_tx, smooth_ty, smooth_twist, pull as f32);
            } else if dist * safe_zoom < 0.5 {
                // Tip sits on the pen (touchdown, press-and-swell in place): follow the pen directly.
                self.advance_pos_channels(filtered_p, smooth_tx, smooth_ty, smooth_twist, 1.0);
            }
            let out_dx = self.pos_x - self.last_out_x;
            let out_dy = self.pos_y - self.last_out_y;
            let out_dist_doc = out_dx.hypot(out_dy);
            if out_dist_doc > (0.5 / safe_zoom) {
                let nx = out_dx / out_dist_doc;
                let ny = out_dy / out_dist_doc;
                if self.has_tangent {
                    let dot = (self.tangent_x * nx + self.tangent_y * ny).clamp(-1.0, 1.0);
                    let d_theta = dot.acos();
                    self.angular_rate_rad_per_ms +=
                        ((d_theta / dt_ms) - self.angular_rate_rad_per_ms) * ang_alpha;
                    let bx = self.tangent_x * (1.0 - tan_alpha) + nx * tan_alpha;
                    let by = self.tangent_y * (1.0 - tan_alpha) + ny * tan_alpha;
                    let blen = bx.hypot(by);
                    if blen > 1e-5 {
                        self.tangent_x = bx / blen;
                        self.tangent_y = by / blen;
                    }
                } else {
                    self.tangent_x = nx;
                    self.tangent_y = ny;
                    self.has_tangent = true;
                }
            } else {
                self.angular_rate_rad_per_ms *= 1.0 - ang_alpha;
            }
            let min_emit_doc = (0.35 / safe_zoom).max(0.05);
            let moved = out_dist_doc >= min_emit_doc;
            let pressure_swelled =
                !held_glitch && (self.pos_pressure - self.last_emitted_pressure) > 0.03;
            let should_emit = moved || pressure_swelled;
            let is_stationary_pressure_update = !moved && pressure_swelled;
            if moved {
                self.set_last_out(self.pos_x, self.pos_y);
            }
            if should_emit {
                self.last_emitted_pressure = self.pos_pressure;
            }
            self.last_raw_x = eff_x;
            self.last_raw_y = eff_y;
            self.last_timestamp_ms = timestamp_ms;
            if !held_glitch {
                self.push_raw_history(eff_x, eff_y, safe_p, smooth_tx, smooth_ty, smooth_twist, timestamp_ms);
            }
            return StabilizedSample {
                x: if is_stationary_pressure_update {
                    self.last_out_x
                } else {
                    self.pos_x
                },
                y: if is_stationary_pressure_update {
                    self.last_out_y
                } else {
                    self.pos_y
                },
                pressure: self.pos_pressure,
                tilt_x: self.pos_tilt_x,
                tilt_y: self.pos_tilt_y,
                twist: self.pos_twist,
                timestamp_ms,
                velocity: self.ema_vel_doc_per_ms,
                is_corner: false,
                should_emit,
                corner_convergence: None,
                corner_outgoing: None,
                is_stationary_pressure_update,
            };
        }

        // 2. Confirmed sharp-corner detection (before smoothing cascade swallows a genuine apex).
        // Never snaps during initial touchdown travel or during lift-off pressure collapse,
        // and requires either sustained multi-sample outgoing motion or a decisive large turn.
        let mut corner_convergence: Option<CornerConvergencePlan> = None;
        if self.config.sharp_corners
            && !held_glitch
            && !is_liftoff_pressure
            && self.total_travel_screen >= 12.0
            && self.recent_raw.len() >= 3
            && self.sample_count.saturating_sub(self.last_corner_sample) >= 3
        {
            if let Some((apex_x, apex_y)) = self.detect_sharp_corner(eff_x, eff_y, safe_zoom) {
                self.last_corner_sample = self.sample_count;
                let dist_to_apex = (apex_x - self.last_out_x).hypot(apex_y - self.last_out_y);
                let max_direct_step = (3.5 / safe_zoom).max(1.5);
                if dist_to_apex > max_direct_step {
                    // Smooth bounded midpoint convergence instead of hard teleport
                    corner_convergence = Some(CornerConvergencePlan {
                        mid_x: self.last_out_x + (apex_x - self.last_out_x) * 0.55,
                        mid_y: self.last_out_y + (apex_y - self.last_out_y) * 0.55,
                        apex_x,
                        apex_y,
                    });
                }
                // Re-anchor tracker at the detected apex so outgoing leg starts crisp. The stylus
                // channels restart from what the pen had at the apex.
                let apex_entry = self
                    .recent_raw
                    .iter()
                    .min_by(|a, b| {
                        let da = (a.x - apex_x).powi(2) + (a.y - apex_y).powi(2);
                        let db = (b.x - apex_x).powi(2) + (b.y - apex_y).powi(2);
                        da.total_cmp(&db)
                    })
                    .copied();
                if let Some(e) = apex_entry {
                    self.pos_pressure = e.pressure;
                    self.pos_tilt_x = e.tilt_x;
                    self.pos_tilt_y = e.tilt_y;
                    self.pos_twist = e.twist;
                }
                let apex_pressure = self.pos_pressure;
                let apex_tilt = (self.pos_tilt_x, self.pos_tilt_y, self.pos_twist);
                self.pos_x = apex_x;
                self.pos_y = apex_y;
                // Update tangent to outgoing leg direction & advance onto outgoing leg
                let out_dx = eff_x - apex_x;
                let out_dy = eff_y - apex_y;
                let out_len = out_dx.hypot(out_dy);
                if out_len > 1e-4 {
                    self.tangent_x = out_dx / out_len;
                    self.tangent_y = out_dy / out_len;
                    self.has_tangent = true;
                }
                let eff_len_doc = (Self::csp_base_length_px(level) / safe_zoom).max(1e-4);
                let k_out = clamp_f64(out_len / (out_len + eff_len_doc), 0.15, 0.92);
                self.pos_x += (eff_x - self.pos_x) * k_out;
                self.pos_y += (eff_y - self.pos_y) * k_out;
                self.advance_pos_channels(filtered_p, smooth_tx, smooth_ty, smooth_twist, k_out as f32);
                let min_emit_doc = (0.35 / safe_zoom).max(0.05);
                let post_out_dist = (self.pos_x - apex_x).hypot(self.pos_y - apex_y);
                let corner_outgoing = if post_out_dist >= min_emit_doc {
                    self.set_last_out(self.pos_x, self.pos_y);
                    Some((self.pos_x, self.pos_y))
                } else {
                    self.set_last_out(apex_x, apex_y);
                    None
                };
                self.last_emitted_pressure = self.pos_pressure;
                self.last_raw_x = eff_x;
                self.last_raw_y = eff_y;
                self.motion_anchor_x = eff_x;
                self.motion_anchor_y = eff_y;
                self.last_timestamp_ms = timestamp_ms;
                // Reset raw history to start cleanly from the snapped apex
                self.recent_raw.clear();
                self.recent_raw.push(RawEntry {
                    x: apex_x,
                    y: apex_y,
                    pressure: apex_pressure,
                    tilt_x: apex_tilt.0,
                    tilt_y: apex_tilt.1,
                    twist: apex_tilt.2,
                    ts_ms: (timestamp_ms - 1.0).max(0.0),
                });
                self.recent_raw.push(RawEntry {
                    x: eff_x,
                    y: eff_y,
                    pressure: safe_p,
                    tilt_x: smooth_tx,
                    tilt_y: smooth_ty,
                    twist: smooth_twist,
                    ts_ms: timestamp_ms,
                });
                return StabilizedSample {
                    x: apex_x,
                    y: apex_y,
                    pressure: apex_pressure,
                    tilt_x: apex_tilt.0,
                    tilt_y: apex_tilt.1,
                    twist: apex_tilt.2,
                    timestamp_ms,
                    velocity: self.ema_vel_doc_per_ms,
                    is_corner: true,
                    should_emit: true,
                    corner_convergence,
                    corner_outgoing,
                    is_stationary_pressure_update: false,
                };
            }
        }

        // 3. Single-stage zero-inertia direct spatial tracking:
        // - Strictly 1st-order convex update: the brush tip ALWAYS moves straight toward the
        //   current cursor `(eff_x, eff_y)` — zero inertial swing-out on turns/reversals and
        //   mathematically impossible to overshoot.
        // - Constant speed-independent spatial lag `L = csp_base_length_px(level)`: zero
        //   rubber-band rope stretching when decelerating, zero unsmoothed `inst_vel` gain
        //   pumping, and exact sample-rate invariance across 60 Hz, 240 Hz, and 1000 Hz.
        // - Isotropic lateral-spike cap measured against the previous tether vector so a sudden
        //   1-sample sideways digitizer spike cannot inflate scalar gain `k`.
        let base_len_screen = Self::csp_base_length_px(level);
        let eff_len_doc = (base_len_screen / safe_zoom).max(1e-4);

        let mut effective_step_doc = step_dist_doc;
        let prev_lag_dx = self.last_raw_x - self.pos_x;
        let prev_lag_dy = self.last_raw_y - self.pos_y;
        let prev_lag_dist = prev_lag_dx.hypot(prev_lag_dy);
        if step_dist_doc > 1e-4 && prev_lag_dist > (0.5 / safe_zoom) {
            let ux = prev_lag_dx / prev_lag_dist;
            let uy = prev_lag_dy / prev_lag_dist;
            let along = step_dx * ux + step_dy * uy;
            effective_step_doc = step_dist_doc.min(along.max(0.0).max(0.55 * step_dist_doc));
        }

        // Exact sample-rate-invariant 1-stage steady-state lag:
        // `lag = ds * (1 - k) / k = eff_len_doc` => `k_space = ds / (ds + eff_len_doc)`.
        let k_space = effective_step_doc / (effective_step_doc + eff_len_doc);

        // Dwell-gated stationary settle: strictly `0.0` while moving (zero tremor leakage or
        // gain pumping on slow strokes), ramping in smoothly only after >= 12 ms of genuine rest.
        // Midpoint integration (`dwell_ms - 0.5 * dt_ms`) keeps 60/240/1000 Hz settle identical.
        let dwell_ms = (timestamp_ms - self.last_motion_ts_ms).max(0.0);
        let mid_dwell_ms = (dwell_ms - 0.5 * dt_ms).max(0.0);
        let k_time = if mid_dwell_ms > 12.0 {
            let settle_ramp = clamp_f64((mid_dwell_ms - 12.0) / 12.0, 0.0, 1.0);
            let settle_tau = Self::settle_tau_ms(level);
            1.0 - (-dt_ms * settle_ramp / settle_tau).exp()
        } else {
            0.0
        };

        let k = clamp_f64(k_space.max(k_time), 0.0, 0.96);

        // While the tip sits on the pen (touchdown, press-and-swell in place) the stylus channels
        // follow the pen directly; once the tip trails the pen they move with the same gain `k`
        // as the position.
        let tip_on_pen = (eff_x - self.pos_x).hypot(eff_y - self.pos_y) * safe_zoom < 0.5
            && step_dist_screen < 0.5;
        self.pos_x += (eff_x - self.pos_x) * k;
        self.pos_y += (eff_y - self.pos_y) * k;
        let k_channels = if tip_on_pen { 1.0 } else { k as f32 };
        self.advance_pos_channels(filtered_p, smooth_tx, smooth_ty, smooth_twist, k_channels);

        let out_dx = self.pos_x - self.last_out_x;
        let out_dy = self.pos_y - self.last_out_y;
        let out_dist_doc = out_dx.hypot(out_dy);

        // Update smooth time-normalized tangent & angular rate ONLY from meaningful stabilized motion
        if out_dist_doc > (0.5 / safe_zoom) && self.total_travel_screen >= 3.0 {
            let nx = out_dx / out_dist_doc;
            let ny = out_dy / out_dist_doc;
            if self.has_tangent {
                let dot = (self.tangent_x * nx + self.tangent_y * ny).clamp(-1.0, 1.0);
                let d_theta = dot.acos();
                self.angular_rate_rad_per_ms +=
                    ((d_theta / dt_ms) - self.angular_rate_rad_per_ms) * ang_alpha;
                let bx = self.tangent_x * (1.0 - tan_alpha) + nx * tan_alpha;
                let by = self.tangent_y * (1.0 - tan_alpha) + ny * tan_alpha;
                let blen = bx.hypot(by);
                if blen > 1e-5 {
                    self.tangent_x = bx / blen;
                    self.tangent_y = by / blen;
                }
            } else {
                self.tangent_x = nx;
                self.tangent_y = ny;
                self.has_tangent = true;
            }
        } else {
            self.angular_rate_rad_per_ms *= 1.0 - ang_alpha;
        }

        let min_emit_doc = (0.35 / safe_zoom).max(0.05);
        let moved = out_dist_doc >= min_emit_doc;
        // Stationary updates only ever swell the dot. Easing off in place must not rewrite the
        // last committed point thinner: that pulled the previous segment into a short pinch.
        // The pen-up catch-up replays any real release along the real path instead.
        let pressure_swelled =
            !held_glitch && (self.pos_pressure - self.last_emitted_pressure) > 0.03;
        let should_emit = moved || pressure_swelled;
        let is_stationary_pressure_update = !moved && pressure_swelled;
        if moved {
            self.set_last_out(self.pos_x, self.pos_y);
        }
        if should_emit {
            self.last_emitted_pressure = self.pos_pressure;
        }

        self.last_raw_x = eff_x;
        self.last_raw_y = eff_y;
        self.last_timestamp_ms = timestamp_ms;
        if !held_glitch {
            self.push_raw_history(eff_x, eff_y, safe_p, smooth_tx, smooth_ty, smooth_twist, timestamp_ms);
        }

        StabilizedSample {
            x: if is_stationary_pressure_update {
                self.last_out_x
            } else {
                self.pos_x
            },
            y: if is_stationary_pressure_update {
                self.last_out_y
            } else {
                self.pos_y
            },
            pressure: self.pos_pressure,
            tilt_x: self.pos_tilt_x,
            tilt_y: self.pos_tilt_y,
            twist: self.pos_twist,
            timestamp_ms,
            velocity: self.ema_vel_doc_per_ms,
            is_corner: false,
            should_emit,
            corner_convergence: None,
            corner_outgoing: None,
            is_stationary_pressure_update,
        }
    }

    /// Returns the full-tail catch-up target when the pen lifts, converging the lagged
    /// stabilized tip smoothly all the way to the exact final raw stylus coordinate.
    pub fn get_catch_up_target(&self) -> Option<(f64, f64, f64)> {
        if !self.initialized || self.mode == StabilizerMode::PullString || self.is_raw_bypass() {
            return None;
        }
        let dx = self.last_raw_x - self.last_out_x;
        let dy = self.last_raw_y - self.last_out_y;
        let dist = dx.hypot(dy);
        if dist < 0.25 {
            return None;
        }
        Some((self.last_raw_x, self.last_raw_y, dist))
    }

    /// Generates pen-up catch-up samples from the lagging tip (`last_out`) to the exact lift
    /// point (`last_raw`), replaying the real recent stylus path WITH the pressure, tilt and
    /// twist the pen had along it. The tip starts from its own position and pressure and merges
    /// onto the real path within the tail, so the line ends where the pen lifted and tapers the
    /// way the hand released (no blunt end with a hair-thin "needle" behind it). Timestamps
    /// never mask a pre-lift dwell pause.
    pub fn flush_catch_up(&mut self, final_timestamp_ms: f64) -> Vec<StabilizedSample> {
        let Some((tx, ty, dist)) = self.get_catch_up_target() else {
            return Vec::new();
        };
        let safe_zoom = (self.config.zoom as f64).clamp(0.05, 64.0);
        let p0x = self.last_out_x;
        let p0y = self.last_out_y;
        let start_t = self.last_timestamp_ms;
        // Never advance catch-up timestamps past a genuine dwell pause (> 24 ms since last motion)
        let end_t = if final_timestamp_ms - self.last_motion_ts_ms > 24.0 {
            self.last_motion_ts_ms.max(start_t)
        } else {
            final_timestamp_ms.max(start_t)
        };
        let dt_total = (end_t - start_t).max(0.0);
        let start_ch = TailNode {
            x: p0x,
            y: p0y,
            pressure: self.last_emitted_pressure,
            tilt_x: self.pos_tilt_x,
            tilt_y: self.pos_tilt_y,
            twist: self.pos_twist,
            arc_s: 0.0,
        };
        let p_end = self.last_raw_pressure;

        // Cumulative arc-length polyline of the recent raw tail, starting at the raw sample
        // closest to `last_out` (bounded to a recent suffix within 1.4*dist so loops never match
        // an earlier crossing) and ending exactly on the target `(tx, ty)`.
        let mut tail: Vec<TailNode> = Vec::new();
        if self.recent_raw.len() >= 2 {
            let n = self.recent_raw.len();
            let mut best_idx = n - 1;
            let mut best_d2 = (self.recent_raw[n - 1].x - p0x).powi(2)
                + (self.recent_raw[n - 1].y - p0y).powi(2);
            let mut back_arc = 0.0;
            for i in (0..(n - 1)).rev() {
                back_arc += (self.recent_raw[i + 1].x - self.recent_raw[i].x)
                    .hypot(self.recent_raw[i + 1].y - self.recent_raw[i].y);
                let d2 = (self.recent_raw[i].x - p0x).powi(2)
                    + (self.recent_raw[i].y - p0y).powi(2);
                if d2 < best_d2 {
                    best_d2 = d2;
                    best_idx = i;
                }
                if back_arc > dist * 1.4 + (4.0 / safe_zoom) {
                    break;
                }
            }
            if best_idx < n - 1 {
                let mut acc = 0.0;
                for i in best_idx..n {
                    let cur = self.recent_raw[i];
                    if i > best_idx {
                        let prev = self.recent_raw[i - 1];
                        acc += (cur.x - prev.x).hypot(cur.y - prev.y);
                    }
                    tail.push(TailNode {
                        x: cur.x,
                        y: cur.y,
                        pressure: cur.pressure,
                        tilt_x: cur.tilt_x,
                        tilt_y: cur.tilt_y,
                        twist: cur.twist,
                        arc_s: acc,
                    });
                }
                if let Some(last) = tail.last().copied() {
                    let gap = (tx - last.x).hypot(ty - last.y);
                    if gap > 1e-4 {
                        tail.push(TailNode {
                            x: tx,
                            y: ty,
                            arc_s: last.arc_s + gap,
                            ..last
                        });
                    }
                }
            }
        }
        let tail_arc = tail.last().map(|p| p.arc_s).unwrap_or(0.0);
        if tail_arc <= 1e-4 {
            // No usable raw history: straight bridge to the lift point.
            tail.clear();
            tail.push(start_ch);
            tail.push(TailNode {
                x: tx,
                y: ty,
                pressure: p_end,
                tilt_x: self.last_tilt_x,
                tilt_y: self.last_tilt_y,
                twist: self.last_twist,
                arc_s: dist,
            });
        }
        let tail_arc = tail.last().map(|p| p.arc_s).unwrap_or(dist).max(1e-4);
        // ~2 screen px knots so the real pressure release along the tail is reproduced.
        let step_len = (2.0 / safe_zoom).clamp(0.5, 3.0);
        let steps = ((tail_arc / step_len).ceil() as usize).clamp(1, 64);
        let s0 = tail[0];

        // The tail continues the line straight along the heading it already had, for as far as
        // the lift point lies ahead (no kink where the live line meets it). It does not replay
        // the raw path: as the hand lifts, the pen swings sideways over the last samples, and
        // following that would draw a wiggle or hook on the tip, as the stabilized line had
        // smoothed that swing away. Only the pressure, tilt and twist come from the real path.
        // After a reversal (the lift point lies behind the heading) the tail eases onto the real
        // path instead.
        let (cx, cy) = (tx - p0x, ty - p0y);
        let straight_end = self.out_dir.and_then(|(hx, hy)| {
            let along = hx * cx + hy * cy;
            (along > 0.0).then_some((p0x + hx * along, p0y + hy * along))
        });
        let (tx, ty) = straight_end.unwrap_or((tx, ty));
        let (cx_end, cy_end) = (tx - p0x, ty - p0y);

        let mut out = Vec::with_capacity(steps);
        for i in 1..=steps {
            let u = i as f64 / steps as f64;
            let s = sample_tail_at_arc(&tail, u * tail_arc);
            let w = (1.0 - u) * (1.0 - u) * (1.0 + 2.0 * u);
            let wf = w as f32;
            let (x, y) = if i == steps {
                (tx, ty)
            } else if straight_end.is_some() {
                (p0x + cx_end * u, p0y + cy_end * u)
            } else {
                (
                    s.x + (start_ch.x - s0.x) * w,
                    s.y + (start_ch.y - s0.y) * w,
                )
            };
            let pressure = if i == steps {
                p_end
            } else {
                s.pressure + (start_ch.pressure - s0.pressure) * wf
            };
            let d_tw = wrap_angle_delta_deg(start_ch.twist - s0.twist);
            out.push(StabilizedSample {
                x,
                y,
                pressure: pressure.clamp(0.0, 1.0),
                tilt_x: s.tilt_x + (start_ch.tilt_x - s0.tilt_x) * wf,
                tilt_y: s.tilt_y + (start_ch.tilt_y - s0.tilt_y) * wf,
                twist: (s.twist + d_tw * wf).rem_euclid(360.0),
                timestamp_ms: start_t + dt_total * u,
                velocity: self.ema_vel_doc_per_ms,
                is_corner: false,
                should_emit: true,
                corner_convergence: None,
                corner_outgoing: None,
                is_stationary_pressure_update: false,
            });
        }

        self.pos_x = tx;
        self.pos_y = ty;
        self.last_out_x = tx;
        self.last_out_y = ty;
        self.pos_pressure = p_end;
        self.pos_tilt_x = self.last_tilt_x;
        self.pos_tilt_y = self.last_tilt_y;
        self.pos_twist = self.last_twist;
        self.last_pressure = p_end;
        self.last_emitted_pressure = p_end;
        out
    }

    /// Moves the emitted tip to `(x, y)`, remembering the direction of that step.
    #[inline]
    fn set_last_out(&mut self, x: f64, y: f64) {
        let (dx, dy) = (x - self.last_out_x, y - self.last_out_y);
        let len = dx.hypot(dy);
        if len > 1e-6 {
            self.out_dir = Some((dx / len, dy / len));
        }
        self.last_out_x = x;
        self.last_out_y = y;
    }

    /// Moves the stylus channels at the stabilized position toward the pen's current filtered
    /// values with gain `k` (the same gain that moved the position).
    #[inline]
    fn advance_pos_channels(&mut self, pressure: f32, tilt_x: f32, tilt_y: f32, twist: f32, k: f32) {
        let k = k.clamp(0.0, 1.0);
        self.pos_pressure = (self.pos_pressure + (pressure - self.pos_pressure) * k).clamp(0.0, 1.0);
        self.pos_tilt_x += (tilt_x - self.pos_tilt_x) * k;
        self.pos_tilt_y += (tilt_y - self.pos_tilt_y) * k;
        let d_tw = wrap_angle_delta_deg(twist - self.pos_twist);
        self.pos_twist = (self.pos_twist + d_tw * k).rem_euclid(360.0);
    }

    #[allow(clippy::too_many_arguments)]
    fn push_raw_history(
        &mut self,
        x: f64,
        y: f64,
        pressure: f32,
        tilt_x: f32,
        tilt_y: f32,
        twist: f32,
        ts_ms: f64,
    ) {
        self.recent_raw.push(RawEntry {
            x,
            y,
            pressure,
            tilt_x,
            tilt_y,
            twist,
            ts_ms,
        });
        if self.recent_raw.len() > RAW_HISTORY_LEN {
            self.recent_raw.remove(0);
        }
    }

    /// Builds the state-independent part of a cusp snapshot from a detected apex: the stylus
    /// channels the pen had at the apex and, for lagged modes, a bounded convergence plan when
    /// the gap from `last_out` is too large for a direct snap. Raw bypass never converges (it
    /// emits the apex directly with no positional smoothing).
    fn build_corner_snap(
        &self,
        apex_x: f64,
        apex_y: f64,
        zoom: f64,
        allow_convergence: bool,
    ) -> CornerSnap {
        let apex_entry = self
            .recent_raw
            .iter()
            .min_by(|a, b| {
                let da = (a.x - apex_x).powi(2) + (a.y - apex_y).powi(2);
                let db = (b.x - apex_x).powi(2) + (b.y - apex_y).powi(2);
                da.total_cmp(&db)
            })
            .copied();
        let (pressure, tilt_x, tilt_y, twist) = match apex_entry {
            Some(e) => (e.pressure, e.tilt_x, e.tilt_y, e.twist),
            None => (
                self.last_pressure,
                self.last_tilt_x,
                self.last_tilt_y,
                self.last_twist,
            ),
        };
        let dist_to_apex = (apex_x - self.last_out_x).hypot(apex_y - self.last_out_y);
        let max_direct_step = (3.5 / zoom).max(1.5);
        let convergence = if allow_convergence && dist_to_apex > max_direct_step {
            Some(CornerConvergencePlan {
                mid_x: self.last_out_x + (apex_x - self.last_out_x) * 0.55,
                mid_y: self.last_out_y + (apex_y - self.last_out_y) * 0.55,
                apex_x,
                apex_y,
            })
        } else {
            None
        };
        CornerSnap {
            apex_x,
            apex_y,
            pressure,
            tilt_x,
            tilt_y,
            twist,
            convergence,
        }
    }

    /// Emits a detected cusp as a corner knot. In raw bypass (`raw_mode`) the apex is emitted
    /// directly with `is_corner: true` and no positional smoothing, followed by the raw outgoing
    /// sample in `corner_outgoing` so no raw sample is lost. In lagged modes the tip is advanced
    /// onto the outgoing leg using the same bounded gain as the normal-mode corner handling.
    #[allow(clippy::too_many_arguments)]
    fn emit_corner_snap(
        &mut self,
        corner: &CornerSnap,
        eff_x: f64,
        eff_y: f64,
        raw_p: f32,
        filtered_p: f32,
        smooth_tx: f32,
        smooth_ty: f32,
        smooth_twist: f32,
        timestamp_ms: f64,
        zoom: f64,
        level: f32,
        raw_mode: bool,
    ) -> StabilizedSample {
        let apex_x = corner.apex_x;
        let apex_y = corner.apex_y;
        let apex_pressure = corner.pressure;
        let apex_tilt_x = corner.tilt_x;
        let apex_tilt_y = corner.tilt_y;
        let apex_twist = corner.twist;

        self.last_corner_sample = self.sample_count;
        self.pos_pressure = apex_pressure;
        self.pos_tilt_x = apex_tilt_x;
        self.pos_tilt_y = apex_tilt_y;
        self.pos_twist = apex_twist;
        self.pos_x = apex_x;
        self.pos_y = apex_y;

        // Outgoing leg tangent.
        let out_dx = eff_x - apex_x;
        let out_dy = eff_y - apex_y;
        let out_len = out_dx.hypot(out_dy);
        if out_len > 1e-4 {
            self.tangent_x = out_dx / out_len;
            self.tangent_y = out_dy / out_len;
            self.has_tangent = true;
        }

        let min_emit_doc = (0.35 / zoom).max(0.05);
        let corner_outgoing = if raw_mode {
            // No lag averaging: emit the apex as the corner knot and keep the raw outgoing
            // sample intact as a separate post-apex point.
            self.pos_x = eff_x;
            self.pos_y = eff_y;
            if out_len >= min_emit_doc {
                self.set_last_out(eff_x, eff_y);
                Some((eff_x, eff_y))
            } else {
                self.set_last_out(apex_x, apex_y);
                None
            }
        } else {
            let eff_len_doc = (Self::csp_base_length_px(level) / zoom).max(1e-4);
            let k_out = clamp_f64(out_len / (out_len + eff_len_doc), 0.15, 0.92);
            self.pos_x += (eff_x - self.pos_x) * k_out;
            self.pos_y += (eff_y - self.pos_y) * k_out;
            self.advance_pos_channels(filtered_p, smooth_tx, smooth_ty, smooth_twist, k_out as f32);
            let post_out_dist = (self.pos_x - apex_x).hypot(self.pos_y - apex_y);
            if post_out_dist >= min_emit_doc {
                self.set_last_out(self.pos_x, self.pos_y);
                Some((self.pos_x, self.pos_y))
            } else {
                self.set_last_out(apex_x, apex_y);
                None
            }
        };

        self.last_emitted_pressure = self.pos_pressure;
        self.last_raw_x = eff_x;
        self.last_raw_y = eff_y;
        self.motion_anchor_x = eff_x;
        self.motion_anchor_y = eff_y;
        self.last_timestamp_ms = timestamp_ms;
        // Reset raw history to start cleanly from the snapped apex + raw outgoing sample.
        self.recent_raw.clear();
        self.recent_raw.push(RawEntry {
            x: apex_x,
            y: apex_y,
            pressure: apex_pressure,
            tilt_x: apex_tilt_x,
            tilt_y: apex_tilt_y,
            twist: apex_twist,
            ts_ms: (timestamp_ms - 1.0).max(0.0),
        });
        self.recent_raw.push(RawEntry {
            x: eff_x,
            y: eff_y,
            pressure: raw_p,
            tilt_x: smooth_tx,
            tilt_y: smooth_ty,
            twist: smooth_twist,
            ts_ms: timestamp_ms,
        });

        StabilizedSample {
            x: apex_x,
            y: apex_y,
            pressure: apex_pressure,
            tilt_x: apex_tilt_x,
            tilt_y: apex_tilt_y,
            twist: apex_twist,
            timestamp_ms,
            velocity: self.ema_vel_doc_per_ms,
            is_corner: true,
            should_emit: true,
            corner_convergence: corner.convergence,
            corner_outgoing,
            is_stationary_pressure_update: false,
        }
    }

    /// Detects a genuine intentional sharp corner (>= ~80 deg directional turn) while strictly
    /// rejecting 1-sample digitizer twitches, touchdown wobbles, and smooth tight curves at any
    /// zoom level (including zoomed-out 50–83% canvases where screen-space chords span a wider
    /// arc of document geometry).
    ///
    /// Two confirmation paths:
    /// - Path A (decisive single excursion): straight incoming leg >= 10 screen px AND outgoing
    ///   excursion >= 14 screen px at >= ~80 deg (handles 60 Hz mouse / fast flick corners).
    /// - Path B (multi-sample confirmed corner for 240–500 Hz tablets): candidate apex 1–7 samples
    ///   back with straight incoming & outgoing legs, sharp local vertex angle (>= ~75 deg right
    ///   at the apex), and no same-sense pre/post curvature indicating a smooth arc.
    ///
    /// Returns a bump-free snap apex (projected forward onto the outgoing ray if `last_out` has
    /// already progressed past `apex`, so snapping never backtracks into an "ink bump" / hook).
    fn detect_sharp_corner(&self, cur_x: f64, cur_y: f64, zoom: f64) -> Option<(f64, f64)> {
        // Corner detection keeps its original 32-sample view; the longer history only serves
        // the pen-up catch-up.
        let raw = &self.recent_raw[self.recent_raw.len().saturating_sub(CORNER_HISTORY_LEN)..];
        let n = raw.len();
        if n < 3 {
            return None;
        }
        let in_min_doc = (10.0 / zoom).max(3.0);
        let single_out_min_doc = (14.0 / zoom).max(5.0);
        let multi_out_min_doc = (8.0 / zoom).max(2.5);
        // Tiny local neighborhood to skip sub-pixel resting micro-jitter without spanning across
        // smooth curve samples when zoomed out (capped at 1.5 doc px).
        let local_min_doc = (0.75 / zoom).clamp(0.5, 1.5);
        // Global leg turning angle >= ~80 degrees (cos < 0.17)
        const MAX_CORNER_COS: f64 = 0.17;
        // Immediate local vertex turning angle right at apex >= ~75 degrees (cos < 0.26)
        const MAX_LOCAL_CORNER_COS: f64 = 0.26;
        // Incoming & outgoing legs must stay low-curvature (<= ~28 deg chord-to-tangent bend)
        const MIN_LEG_ALIGN_COS: f64 = 0.88;
        // Adjacent segments turning >= ~35 deg in the same winding direction indicate a smooth arc
        const MAX_ADJACENT_CURVE_COS: f64 = 0.82;

        let check_candidate = |apex_idx: usize, min_out_doc: f64| -> Option<(f64, f64)> {
            let apex = raw[apex_idx];
            let odx = cur_x - apex.x;
            let ody = cur_y - apex.y;
            let olen = odx.hypot(ody);
            if olen < min_out_doc {
                return None;
            }

            // 1. Locate incoming chord endpoint >= in_min_doc behind apex
            let mut in_idx = None;
            for i in (0..apex_idx).rev() {
                let cand = raw[i];
                if (apex.x - cand.x).hypot(apex.y - cand.y) >= in_min_doc {
                    in_idx = Some(i);
                    break;
                }
            }
            let in_idx = in_idx?;
            let cand = raw[in_idx];
            let in_dx = apex.x - cand.x;
            let in_dy = apex.y - cand.y;
            let in_len = in_dx.hypot(in_dy);
            if in_len < 1e-6 {
                return None;
            }
            let uix = in_dx / in_len;
            let uiy = in_dy / in_len;

            // Global leg turn >= ~80 deg
            let uox = odx / olen;
            let uoy = ody / olen;
            let cos_glob = (uix * uox + uiy * uoy).clamp(-1.0, 1.0);
            if cos_glob >= MAX_CORNER_COS {
                return None;
            }

            // 2. Verify incoming leg is coherent & low-curvature (rejects smooth curved approaches)
            let mut prev_in_proj = 0.0f64;
            for j in (in_idx + 1)..apex_idx {
                let pt = raw[j];
                let rx = pt.x - cand.x;
                let ry = pt.y - cand.y;
                let proj = rx * uix + ry * uiy;
                let perp = (rx * (-uiy) + ry * uix).abs();
                if proj < prev_in_proj - (0.5 / zoom) || perp > in_len * 0.14 + (0.75 / zoom) {
                    return None;
                }
                prev_in_proj = proj;
            }

            // Immediate local incoming direction entering apex
            let mut loc_in_idx = in_idx;
            for i in (in_idx..apex_idx).rev() {
                let pt = raw[i];
                if (apex.x - pt.x).hypot(apex.y - pt.y) >= local_min_doc {
                    loc_in_idx = i;
                    break;
                }
            }
            let loc_in_pt = raw[loc_in_idx];
            let lidx = apex.x - loc_in_pt.x;
            let lidy = apex.y - loc_in_pt.y;
            let lilen = lidx.hypot(lidy);
            if lilen < 1e-6 {
                return None;
            }
            let ulix = lidx / lilen;
            let uliy = lidy / lilen;
            if uix * ulix + uiy * uliy < MIN_LEG_ALIGN_COS {
                return None;
            }

            // 3. Verify outgoing leg is coherent & low-curvature and extract local outgoing tangent
            let mut prev_out_proj = 0.0f64;
            let mut loc_out: Option<(f64, f64, usize)> = None;
            for j in (apex_idx + 1)..n {
                let pt = raw[j];
                let rx = pt.x - apex.x;
                let ry = pt.y - apex.y;
                let proj = rx * uox + ry * uoy;
                let perp = (rx * (-uoy) + ry * uox).abs();
                if proj < prev_out_proj - (0.5 / zoom) || perp > olen * 0.14 + (0.75 / zoom) {
                    return None;
                }
                prev_out_proj = proj;
                if loc_out.is_none() {
                    let rlen = rx.hypot(ry);
                    if rlen >= local_min_doc {
                        loc_out = Some((rx / rlen, ry / rlen, j));
                    }
                }
            }
            if apex_idx < n - 1 && olen <= prev_out_proj {
                return None;
            }
            let (ulox, uloy, loc_out_idx) = loc_out.unwrap_or((uox, uoy, n));
            if uox * ulox + uoy * uloy < MIN_LEG_ALIGN_COS {
                return None;
            }

            // 4. Local vertex turn right at apex must be genuinely sharp (not distributed over an arc)
            let cos_loc = (ulix * ulox + uliy * uloy).clamp(-1.0, 1.0);
            if cos_loc >= MAX_LOCAL_CORNER_COS {
                return None;
            }

            // 5. Same-sense adjacent curvature guard: if the step right before `loc_in_idx` or right
            // after `loc_out_idx` is already turning >= ~35 deg in the SAME winding direction, this is
            // a fast sparsely-sampled smooth curve (e.g. tight top/bottom loop of a '3'), not a corner.
            let cur_cross = ulix * uloy - uliy * ulox;
            if loc_in_idx > 0 {
                for i in (0..loc_in_idx).rev() {
                    let prev_pt = raw[i];
                    let pdx = loc_in_pt.x - prev_pt.x;
                    let pdy = loc_in_pt.y - prev_pt.y;
                    let plen = pdx.hypot(pdy);
                    if plen >= local_min_doc {
                        let upx = pdx / plen;
                        let upy = pdy / plen;
                        let prev_cos = upx * ulix + upy * uliy;
                        let prev_cross = upx * uliy - upy * ulix;
                        if prev_cos < MAX_ADJACENT_CURVE_COS && prev_cross * cur_cross > 0.0 {
                            return None;
                        }
                        break;
                    }
                }
            }
            if loc_out_idx < n {
                let loc_out_pt = raw[loc_out_idx];
                let mut next_vec: Option<(f64, f64, f64)> = None;
                for j in (loc_out_idx + 1)..n {
                    let pt = raw[j];
                    let ndx = pt.x - loc_out_pt.x;
                    let ndy = pt.y - loc_out_pt.y;
                    let nlen = ndx.hypot(ndy);
                    if nlen >= local_min_doc {
                        next_vec = Some((ndx, ndy, nlen));
                        break;
                    }
                }
                if next_vec.is_none() {
                    let ndx = cur_x - loc_out_pt.x;
                    let ndy = cur_y - loc_out_pt.y;
                    let nlen = ndx.hypot(ndy);
                    if nlen >= local_min_doc {
                        next_vec = Some((ndx, ndy, nlen));
                    }
                }
                if let Some((ndx, ndy, nlen)) = next_vec {
                    let unx = ndx / nlen;
                    let uny = ndy / nlen;
                    let next_cos = ulox * unx + uloy * uny;
                    let next_cross = ulox * uny - uloy * unx;
                    if next_cos < MAX_ADJACENT_CURVE_COS && next_cross * cur_cross > 0.0 {
                        return None;
                    }
                }
            }

            // 6. Anti-backtrack / anti-bump projection: if `last_out` has already progressed past
            // `apex` along the outgoing ray while waiting for confirmation samples, project the snap
            // vertex forward along `u_out` so snapping never yanks backwards into a protruding hook.
            let backtrack_out = (self.last_out_x - apex.x) * uox + (self.last_out_y - apex.y) * uoy;
            let shift = backtrack_out.max(0.0);
            if shift > olen * 0.55 {
                return None;
            }
            let snap_x = apex.x + uox * shift;
            let snap_y = apex.y + uoy * shift;
            let to_sx = snap_x - self.last_out_x;
            let to_sy = snap_y - self.last_out_y;
            let d_snap = to_sx.hypot(to_sy);
            if d_snap > (1.0 / zoom).max(0.5) && (to_sx * uix + to_sy * uiy) / d_snap < 0.15 {
                return None;
            }

            Some((snap_x, snap_y))
        };

        // Path A: Decisive single excursion from the most recent raw point
        if let Some(snap) = check_candidate(n - 1, single_out_min_doc) {
            return Some(snap);
        }

        // Path B: Multi-sample confirmed corner (apex 1..=7 samples back, >= 2 coherent outgoing steps)
        let max_back = (n - 1).min(8);
        for back in 2..=max_back {
            if let Some(snap) = check_candidate(n - back, multi_out_min_doc) {
                return Some(snap);
            }
        }

        None
    }
}

/// One node of the pen-up catch-up tail: a point on the real stylus path plus the stylus
/// channels the pen had there, at cumulative arc length `arc_s`.
#[derive(Debug, Clone, Copy)]
struct TailNode {
    x: f64,
    y: f64,
    pressure: f32,
    tilt_x: f32,
    tilt_y: f32,
    twist: f32,
    arc_s: f64,
}

/// Samples a catch-up tail polyline at arc length `target_s` (linear in position and channels).
#[inline]
fn sample_tail_at_arc(pts: &[TailNode], target_s: f64) -> TailNode {
    let Some(&first) = pts.first() else {
        return TailNode {
            x: 0.0,
            y: 0.0,
            pressure: 0.0,
            tilt_x: 0.0,
            tilt_y: 0.0,
            twist: 0.0,
            arc_s: 0.0,
        };
    };
    if pts.len() == 1 || target_s <= first.arc_s {
        return first;
    }
    for w in pts.windows(2) {
        if target_s <= w[1].arc_s {
            let span = (w[1].arc_s - w[0].arc_s).max(1e-9);
            let frac = ((target_s - w[0].arc_s) / span).clamp(0.0, 1.0);
            let ff = frac as f32;
            let d_tw = wrap_angle_delta_deg(w[1].twist - w[0].twist);
            return TailNode {
                x: w[0].x + (w[1].x - w[0].x) * frac,
                y: w[0].y + (w[1].y - w[0].y) * frac,
                pressure: w[0].pressure + (w[1].pressure - w[0].pressure) * ff,
                tilt_x: w[0].tilt_x + (w[1].tilt_x - w[0].tilt_x) * ff,
                tilt_y: w[0].tilt_y + (w[1].tilt_y - w[0].tilt_y) * ff,
                twist: (w[0].twist + d_tw * ff).rem_euclid(360.0),
                arc_s: target_s,
            };
        }
    }
    pts[pts.len() - 1]
}

/// CSP Post-Correction (`postCorrection` 0..=5):
/// Applies gentle Laplacian / Gaussian-weighted polyline smoothing on pen-up while
/// strictly pinning endpoints and sharp corners (`is_corner == true` or turning angle >= 55°).
pub fn apply_csp_post_correction(points: &[StrokePoint], level: u8) -> Vec<StrokePoint> {
    let clamped = level.min(5);
    if clamped == 0 || points.len() < 4 {
        return points.to_vec();
    }

    let mut cur = points.to_vec();
    let n = cur.len();

    // Pre-identify pinned sharp corners
    let mut pinned = vec![false; n];
    pinned[0] = true;
    pinned[n - 1] = true;
    for i in 1..(n - 1) {
        if cur[i].is_corner {
            pinned[i] = true;
            continue;
        }
        let ax = cur[i].x - cur[i - 1].x;
        let ay = cur[i].y - cur[i - 1].y;
        let bx = cur[i + 1].x - cur[i].x;
        let by = cur[i + 1].y - cur[i].y;
        let la = ax.hypot(ay);
        let lb = bx.hypot(by);
        if la > 4.0 && lb > 4.0 {
            let cos_a = ((ax * bx + ay * by) / (la * lb)).clamp(-1.0, 1.0);
            // Only auto-pin genuine sharp geometric corners (>= ~78.5 deg); allow small
            // high-frequency hand jitter oscillations to smooth cleanly.
            if cos_a < 0.20 {
                pinned[i] = true;
            }
        }
    }

    // Passes & weight calibrated to CSP Post Correction 1..5
    let passes = (clamped as usize) * 2;
    let weight = 0.22 + (clamped as f64) * 0.05;
    let mut next = cur.clone();

    for _ in 0..passes {
        for i in 1..(n - 1) {
            if pinned[i] {
                next[i] = cur[i];
                continue;
            }
            let avg_x = 0.25 * cur[i - 1].x + 0.5 * cur[i].x + 0.25 * cur[i + 1].x;
            let avg_y = 0.25 * cur[i - 1].y + 0.5 * cur[i].y + 0.25 * cur[i + 1].y;
            let avg_p = 0.25 * cur[i - 1].pressure + 0.5 * cur[i].pressure + 0.25 * cur[i + 1].pressure;
            let avg_w = 0.25 * cur[i - 1].width + 0.5 * cur[i].width + 0.25 * cur[i + 1].width;
            next[i] = cur[i];
            next[i].x = cur[i].x + (avg_x - cur[i].x) * weight;
            next[i].y = cur[i].y + (avg_y - cur[i].y) * weight;
            next[i].pressure = cur[i].pressure + (avg_p - cur[i].pressure) * (weight as f32 * 0.5);
            next[i].width = cur[i].width + (avg_w - cur[i].width) * (weight as f32 * 0.5);
        }
        std::mem::swap(&mut cur, &mut next);
    }

    cur
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw_stab() -> InputStabilizer {
        InputStabilizer::new(StabilizerConfig {
            stabilization: 0.0,
            sharp_corners: false,
            zoom: 1.0,
            pressure_smoothing: 0.35,
        })
    }

    #[test]
    fn raw_zero_stabilization_passes_samples_through_unfiltered() {
        let mut stab = raw_stab();
        let mut t = 0.0;
        for i in 0..12 {
            stab.process(100.0 + i as f64 * 8.0, 100.0, 0.5 + i as f32 * 0.01, 0.0, 0.0, 0.0, t);
            t += 4.0;
        }
        // Sub-0.35px steps would have been dropped under the old min_emit_doc gate, and the
        // pressure alternates strongly so a 1-Euro filter would visibly lag and smooth it.
        let samples: Vec<(f64, f64, f32, f32, f32, f32, f64)> = [
            (200.0, 100.0, 0.25, 7.0, -3.0, 42.0),
            (200.2, 100.0, 0.75, -5.0, 4.0, 250.0),
            (200.4, 100.0, 0.30, 9.0, -2.0, 120.0),
            (200.4, 100.0, 0.90, 1.0, 1.0, 300.0),
        ]
        .into_iter()
        .enumerate()
        .map(|(i, (x, y, p, tx, ty, tw))| {
            let ts = t + i as f64 * 4.0;
            let s = stab.process(x, y, p, tx, ty, tw, ts);
            assert!(s.should_emit, "raw mode must emit every sample (i={i})");
            assert!(!s.is_corner);
            assert!(!s.is_stationary_pressure_update);
            (
                s.x, s.y, s.pressure, s.tilt_x, s.tilt_y, s.twist, s.velocity,
            )
        })
        .collect();
        let expected = [
            // First new sample is a 12px jump from the last loop point at x=188.
            (200.0, 100.0, 0.25, 7.0, -3.0, 42.0, 12.0 / 4.0),
            (200.2, 100.0, 0.75, -5.0, 4.0, 250.0, 0.2 / 4.0),
            (200.4, 100.0, 0.30, 9.0, -2.0, 120.0, 0.2 / 4.0),
            (200.4, 100.0, 0.90, 1.0, 1.0, 300.0, 0.0),
        ];
        for (i, (got, want)) in samples.iter().zip(expected).enumerate() {
            assert_eq!(got.0, want.0, "raw x pass-through i={i}");
            assert_eq!(got.1, want.1, "raw y pass-through i={i}");
            assert_eq!(got.2, want.2, "raw pressure pass-through i={i}");
            assert_eq!(got.3, want.3, "raw tilt_x pass-through i={i}");
            assert_eq!(got.4, want.4, "raw tilt_y pass-through i={i}");
            assert_eq!(got.5, want.5, "raw twist pass-through i={i}");
            assert!(
                (got.6 - want.6).abs() < 1e-9,
                "raw velocity must be direct step dt (i={i}): {} vs {}",
                got.6,
                want.6
            );
        }
        assert_eq!(stab.get_catch_up_target(), None);
        assert!(stab.flush_catch_up(100.0).is_empty());
    }

    #[test]
    fn raw_zero_stabilization_still_detects_chord_window_cusp() {
        let mut stab = InputStabilizer::new(StabilizerConfig {
            stabilization: 0.0,
            sharp_corners: true,
            zoom: 1.0,
            pressure_smoothing: 0.35,
        });
        let mut t = 0.0;
        // Straight horizontal leg (>= 10 screen px incoming chord).
        for i in 0..12 {
            stab.process(100.0 + i as f64 * 8.0, 100.0, 0.7, 0.0, 0.0, 0.0, t);
            t += 4.0;
        }
        let apex_x = 100.0 + 11.0 * 8.0;
        // 90-degree turn straight down, single decisive outgoing excursion (>= 14 screen px).
        let corner = stab.process(apex_x, 124.0, 0.7, 0.0, 0.0, 0.0, t);
        assert!(corner.is_corner, "90 deg cusp must set is_corner at stab 0.0");
        assert_eq!(corner.x, apex_x, "raw mode must not smooth the apex position");
        assert_eq!(corner.y, 100.0, "apex y is the raw corner point");
        assert_eq!(corner.corner_outgoing, Some((apex_x, 124.0)));
        assert!(corner.should_emit);
        assert_eq!(corner.velocity, 24.0 / 4.0);
    }

    #[test]
    fn pull_string_mode_detects_cusp() {
        let mut stab = InputStabilizer::new(StabilizerConfig {
            stabilization: 0.0,
            sharp_corners: true,
            zoom: 1.0,
            pressure_smoothing: 0.35,
        })
        .with_mode(StabilizerMode::PullString, 4.0);
        let mut t = 0.0;
        for i in 0..12 {
            stab.process(100.0 + i as f64 * 8.0, 100.0, 0.7, 0.0, 0.0, 0.0, t);
            t += 4.0;
        }
        let apex_x = 100.0 + 11.0 * 8.0;
        // Pull-String holds inside the radius; a long 90-degree drop pulls taut and exposes the
        // corner in the same sample.
        let corner = stab.process(apex_x, 150.0, 0.7, 0.0, 0.0, 0.0, t);
        assert!(
            corner.is_corner,
            "Pull-String must detect the cusp instead of returning early"
        );
        assert_eq!(corner.x, apex_x);
        assert_eq!(corner.y, 100.0);
        assert!(corner.should_emit && corner.corner_outgoing.is_some());
    }
}
