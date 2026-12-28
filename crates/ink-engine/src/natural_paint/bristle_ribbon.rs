//! Multi-Bristle Continuous Ribbon & Hybrid Trajectory Physics (`bristle_ribbon.rs`).
//!
//! Faithful high-precision Rust port of InkStudio's `BristleRibbonEngine.ts` +
//! `SpatialBristleReservoir` bristle geometry & dynamics:
//! - All 7 physical ferrule profiles (`round`, `flat`, `filbert`, `fan`, `rake`, `knife`, `custom`)
//! - Macro clump ribs & carved canyons (`4..64` independent bristle strands with alternating
//!   bold primary oil ribs, delicate secondary hairs, organic hair meander, width/ridge breathing,
//!   flexibility lag, staggered touchdown entry ramp, pressure lift-off, and outer-flank feathering)
//! - Zero detached start stub: anchors frame on pointer-down, aligns cleanly along true initial
//!   stroke direction on first motion (with `flush_pending_tap` for single click-taps)
//! - Parallel-transported local frame `(tangent, normal)` with reversal-safe axis damping
//!   (zero pinwheel artifacts on 180° hairpin zig-zags!) + signed-curvature inner-turn clamp
//! - Cohesive 5-band flat-ribbon under-bed (skipped for `rake`, `fan`, `knife`) with delayed
//!   staggered entry & pressure lift-off so thick oil has solid body while starts & light edges
//!   reveal crisp individual bristles and woven linen tooth
//! - Hybrid mode (`BrushRenderMode::BristleHybrid`) emitting both continuous strands and
//!   tip-modulated stamp capsules for textured bristle / pastel / casein brushes.

use crate::brush::{
    compute_csp_tilt_magnitude, evaluate_csp_sensor_channels, BristleProfilePreset,
    BristleSettings, BrushRenderMode, CompiledSensorLuts, NativeBrushConfig, Xoshiro256StarStar,
};
use crate::natural_paint::pigment::{MAX_BRISTLES, UNDERBED_BANDS, UNDERBED_SLOT_BASE};
use crate::stroke::{evaluate_csp_taper_factors, CompiledCurveLut, CspTaperFactors, StrokePoint};
use bytemuck::{Pod, Zeroable};

/// Outermost under-bed band center, in brush half-widths.
const UNDERBED_SPAN: f32 = 0.62;
/// Under-bed band radius, in brush half-widths (solid cores of neighbouring bands overlap).
const UNDERBED_BAND_RADIUS: f32 = 0.30;

/// GPU-ready bristle capsule segment (`80` bytes, 16-byte aligned) passed directly into
/// `cs_update_bristle_load` and `cs_raster_natural_paint`.
#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
pub struct GpuBristleCapsule {
    /// `[x0, y0, x1, y1]` — segment start/end in document pixel space.
    pub p0_p1: [f32; 4],
    /// `[r0, r1, pressure, alpha1]` — strand radius at start/end, pressure, end contact/flank/entry alpha envelope.
    pub geom: [f32; 4],
    /// `[bristle_idx_f, across_v, flank_drop, flags_f]`
    /// - `bristle_idx_f`: `0..63` real bristles, `64..68` 5-band under-bed
    /// - `across_v`: normalized ferrule offset `[-1..+1]` (for StrokeFlow grain & edge ridges)
    /// - `flank_drop`: outer-flank dry-brush tooth load factor (`0.32..1.0`)
    /// - `flags_f`: bit 0 (1.0): is_underbed, bit 1 (2.0): is_hybrid_stamp, bit 2 (4.0): is_knife
    pub strand: [f32; 4],
    /// `[arc_u0, arc_u1, tilt_mag, tangent_angle]` — continuous stroke arc-length at start/end, tilt, tangent angle.
    pub motion: [f32; 4],
    /// `[alpha0, h0_scale, h1_scale, length_factor]`
    /// - `alpha0`: start contact/flank/entry alpha envelope (smoothly interpolated `alpha0..alpha1`)
    /// - `h0_scale`, `h1_scale`: sculptural height multiplier at start/end (`groove_weight * contact_env * ridge_breath`, or `0.36` for under-bed)
    /// - `length_factor`: per-bristle relative length (`0.32..1.0`, shorter outer bristles deplete paint earlier!)
    pub phys: [f32; 4],
}

impl GpuBristleCapsule {
    /// Document-space AABB `(min_x, min_y, max_x, max_y)` padded by radius + 3px.
    #[inline]
    pub fn doc_bounds(&self) -> (f32, f32, f32, f32) {
        let r = self.geom[0].max(self.geom[1]).max(1.0) + 3.0;
        let min_x = self.p0_p1[0].min(self.p0_p1[2]) - r;
        let min_y = self.p0_p1[1].min(self.p0_p1[3]) - r;
        let max_x = self.p0_p1[0].max(self.p0_p1[2]) + r;
        let max_y = self.p0_p1[1].max(self.p0_p1[3]) + r;
        (min_x, min_y, max_x, max_y)
    }
}

/// Deterministic fast PRNG matching `deterministicBristleRand` in `colorMixingEngine.ts`.
struct BristleRand {
    state: u32,
}

impl BristleRand {
    fn new(seed: u32) -> Self {
        Self { state: seed | 1 }
    }

    #[inline]
    fn next_f32(&mut self) -> f32 {
        self.state = self.state.wrapping_mul(1664525).wrapping_add(1013904223);
        let mut x = self.state;
        x ^= x >> 16;
        x = x.wrapping_mul(0x045D_9F3B);
        x ^= x >> 16;
        (x as f32) / 4_294_967_296.0
    }
}

/// Hermite smoothstep of `x` clamped to `[0, 1]`.
#[inline]
fn smoothstep01(x: f32) -> f32 {
    let t = x.clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

#[inline]
fn wrap_pi(a: f32) -> f32 {
    if !a.is_finite() {
        return 0.0;
    }
    let tau = std::f32::consts::TAU;
    let pi = std::f32::consts::PI;
    (a + pi).rem_euclid(tau) - pi
}

#[derive(Debug, Clone)]
struct BristleStrand {
    index: usize,
    /// Normalized lateral position across ferrule `[-1..+1]` (already pulled toward macro clump center).
    offset: f32,
    /// Relative strand radius share (pre-multiplied by profile separation & organic tuft size variety).
    rel_radius: f32,
    /// Relative length factor `[0.32..1.0]` — shorter/outer strands exhaust paint earlier & lift off first.
    length_factor: f32,
    /// Multi-scale sculptural relief height weight `[0.20..1.85]` (macro clump crest + inner tuft + edge ridge).
    groove_weight: f32,
    /// Staggered touchdown delay `[0..1]` for ragged natural brush starts.
    start_delay: f32,
    /// Organic along-stroke meander phase `[0..2π)`.
    wander_phase: f32,
    /// Organic along-stroke meander spatial frequency `[0.012..0.034]`.
    wander_freq: f32,

    // Dynamic world-space tip state
    lag_x: f32,
    lag_y: f32,
    prev_x: f32,
    prev_y: f32,
    prev_radius: f32,
    prev_alpha: f32,
    prev_h_scale: f32,
    prev_arc_u: f32,
}

#[derive(Debug, Clone)]
struct UnderbedBand {
    /// Normalized band index `[-1..+1]` across the 5 bands.
    u_band: f32,
    /// Normalized ferrule lateral span (`u_band * 0.70`).
    raw_band_off: f32,
    bristle_idx: usize,
    prev_x: f32,
    prev_y: f32,
    prev_radius: f32,
    prev_alpha: f32,
    prev_h_scale: f32,
    prev_arc_u: f32,
    initialized: bool,
}

#[derive(Debug, Clone, Copy)]
struct PendingTap {
    x: f32,
    y: f32,
    pressure: f32,
    width: f32,
    tilt_mag: f32,
    eff_opacity: f32,
    twist_deg: f32,
}

/// Stateful multi-bristle trajectory physics simulator per active stroke.
pub struct BristleRibbonSimulator {
    profile: BristleProfilePreset,
    render_mode: BrushRenderMode,
    settings: BristleSettings,
    dry_brush: f32,
    strands: Vec<BristleStrand>,
    underbed: Vec<UnderbedBand>,

    // Pre-compiled sensor LUTs (compiled ONCE on stroke start — zero per-frame rebuild!)
    brush_pressure_lut: Option<CompiledCurveLut>,
    size_luts: CompiledSensorLuts,
    op_luts: CompiledSensorLuts,
    splay_luts: CompiledSensorLuts,
    rng: Xoshiro256StarStar,
    viewport_zoom: f32,
    taper_total_length: Option<f64>,
    taper_exit_vel_screen: f64,
    batch_vel_sum: f32,
    batch_vel_count: u32,
    last_taper_factors: CspTaperFactors,

    // Parallel-transported stroke frame
    has_frame: bool,
    has_direction: bool,
    emitted_motion: bool,
    pending_tap: Option<PendingTap>,
    last_x: f32,
    last_y: f32,
    last_pressure: f32,
    last_width: f32,
    last_tilt_x: f32,
    last_tilt_y: f32,
    last_twist: f32,
    prev_angle: f32,
    tangent_x: f32,
    tangent_y: f32,
    normal_x: f32,
    normal_y: f32,
    stroke_distance: f32,
    fixed_angle_rad: f32,
    follow_direction: bool,
    hybrid_accum_dist: f32,
}

impl BristleRibbonSimulator {
    /// Initializes a deterministic bristle bundle matching `SpatialBristleReservoir::reset`
    /// in `colorMixingEngine.ts` with macro clump ribs, organic tuft widths, and relief contrast.
    pub fn new(config: &NativeBrushConfig, stroke_seed: u32) -> Self {
        let bs = config.bristle.unwrap_or_default();
        let count = (bs.count as usize).clamp(4, MAX_BRISTLES);
        let clumping = bs.clumping.clamp(0.0, 1.0);
        let irregularity = bs.irregularity.clamp(0.0, 1.0);
        let edge_ridge = bs.edge_ridge.clamp(0.0, 1.0);
        let dry_brush = config
            .natural_paint
            .as_ref()
            .map(|n| n.dry_brush.clamp(0.0, 1.0))
            .unwrap_or(0.0);

        let seed = stroke_seed
            .wrapping_add((count as u32).wrapping_mul(73))
            .wrapping_add(((clumping * 1000.0).round() as u32).wrapping_mul(19))
            .wrapping_add(((irregularity * 1000.0).round() as u32).wrapping_mul(31));
        let mut rand = BristleRand::new(seed);

        // Generate organic macro clump centers so bristles form bold primary oil ribs + fine secondary striations!
        let clump_count = if bs.profile == BristleProfilePreset::Rake {
            ((count as f32 * (0.48 - clumping * 0.24)).round() as usize).max(4)
        } else {
            ((6.0 + (1.0 - clumping) * 7.0).round() as usize).max(4)
        };
        let mut clump_centers = Vec::with_capacity(clump_count);
        let mut clump_heights = Vec::with_capacity(clump_count);
        for c in 0..clump_count {
            let u = if clump_count > 1 {
                ((c as f32 / (clump_count - 1) as f32) * 2.0 - 1.0) * 0.90
            } else {
                0.0
            };
            let center = u + (rand.next_f32() - 0.5) * 0.14 * irregularity.max(0.25);
            clump_centers.push(center.clamp(-0.94, 0.94));
            // Alternating bold high paint ribs & deeper carved canyons between clumps
            clump_heights.push(0.62 + rand.next_f32() * 0.68);
        }

        let mut strands = Vec::with_capacity(count);
        let base_share = 2.0 / (count.max(4) as f32);
        let sep_factor = match bs.profile {
            BristleProfilePreset::Rake => 0.54,
            BristleProfilePreset::Fan => 0.56,
            BristleProfilePreset::Knife => 1.25,
            _ => 0.84 + clumping * 0.22,
        };

        for i in 0..count {
            let u = if count > 1 {
                (i as f32 / (count - 1) as f32) * 2.0 - 1.0
            } else {
                0.0
            };
            let abs_u = u.abs();

            // Pull toward nearest macro clump center
            let mut nearest = u;
            let mut nearest_idx = 0usize;
            let mut best_d = 99.0f32;
            for (c, &cc) in clump_centers.iter().enumerate() {
                let d = (u - cc).abs();
                if d < best_d {
                    best_d = d;
                    nearest = cc;
                    nearest_idx = c;
                }
            }
            let clump_pull = match bs.profile {
                BristleProfilePreset::Rake => clumping * 0.54,
                BristleProfilePreset::Knife => 0.0,
                _ => clumping * 0.72,
            };
            let jitter_scale = if bs.profile == BristleProfilePreset::Rake {
                0.52
            } else {
                0.92
            };
            let mut offset = u + (nearest - u) * clump_pull;
            if bs.profile != BristleProfilePreset::Knife {
                offset += (rand.next_f32() - 0.5) * base_share * jitter_scale * irregularity;
            }
            offset = offset.clamp(-1.0, 1.0);

            // Profile-dependent strand length & density envelope
            let profile_envelope = match bs.profile {
                BristleProfilePreset::Round => (1.0 - abs_u * abs_u * 0.88).max(0.18).sqrt(),
                BristleProfilePreset::Filbert => {
                    (1.0 - abs_u.powf(2.6) * 0.72).max(0.25).powf(0.7)
                }
                BristleProfilePreset::Fan => 0.62 + 0.38 * (1.0 - abs_u * 0.55),
                BristleProfilePreset::Rake => 0.78 + 0.22 * (1.0 - abs_u * 0.30),
                BristleProfilePreset::Knife => 1.0,
                BristleProfilePreset::Flat | BristleProfilePreset::Custom => {
                    1.0 - abs_u.powi(5) * 0.25
                }
            };

            // Shorter/outer bristles exhaust paint earlier -> organic dry-brush fringes!
            let len_var = 1.0 - rand.next_f32() * irregularity * 0.52;
            let length_factor = (profile_envelope * len_var).clamp(0.32, 1.0);

            // Staggered longitudinal entry & organic hair meander (eliminates flat ruler-cut starts!)
            let edge_stagger = if bs.profile == BristleProfilePreset::Knife {
                0.04
            } else {
                abs_u.powf(1.55) * 0.65
            };
            let start_delay = (edge_stagger + rand.next_f32() * (0.28 + irregularity * 0.48))
                .clamp(0.0, 1.0);
            let wander_phase = rand.next_f32() * std::f32::consts::TAU;
            let wander_freq = 0.012 + rand.next_f32() * 0.022;

            // Relative strand radius (varied organic tufts: bold macro paint ribs + delicate fine hairs!)
            let size_mix = if bs.profile == BristleProfilePreset::Knife {
                1.0
            } else {
                0.52 + rand.next_f32().powf(0.8) * 1.05 * irregularity.max(0.35)
            };
            let rel_radius = (base_share * sep_factor * size_mix).max(0.014);

            // Multi-scale sculptural relief: clump macro height + inner strand crown + edge paint ridge!
            let edge_boost = if abs_u > 0.70 {
                ((abs_u - 0.70) / 0.30).powf(1.25) * edge_ridge * 1.35
            } else {
                0.0
            };
            let clump_crest = clump_heights[nearest_idx] * (1.0 - (best_d * 2.4).min(0.65));
            let tuft_contrast = 0.32 + clump_crest * 0.55 + rand.next_f32().powf(0.75) * 0.42;
            let strand_peak = if bs.profile == BristleProfilePreset::Knife {
                0.58 + edge_boost * 1.35
            } else {
                (0.38 + 0.62 * profile_envelope) * tuft_contrast + edge_boost
            };
            let groove_weight = strand_peak.clamp(0.20, 1.85);

            strands.push(BristleStrand {
                index: i,
                offset,
                rel_radius,
                length_factor,
                groove_weight,
                start_delay,
                wander_phase,
                wander_freq,
                lag_x: 0.0,
                lag_y: 0.0,
                prev_x: 0.0,
                prev_y: 0.0,
                prev_radius: 1.0,
                prev_alpha: 0.0,
                prev_h_scale: 0.0,
                prev_arc_u: 0.0,
            });
        }

        // 5-band cohesive flat-ribbon under-bed (skipped for Rake, Fan, AND Knife!).
        // Knife's 16 overlapping flat blade strands already form a 100% solid blade with crisp ridges!
        let mut underbed = Vec::new();
        if !matches!(
            bs.profile,
            BristleProfilePreset::Rake | BristleProfilePreset::Fan | BristleProfilePreset::Knife
        ) {
            for b in 0..UNDERBED_BANDS {
                let u_band = (b as f32 / (UNDERBED_BANDS.saturating_sub(1).max(1) as f32)) * 2.0 - 1.0;
                underbed.push(UnderbedBand {
                    u_band,
                    raw_band_off: u_band * UNDERBED_SPAN,
                    bristle_idx: UNDERBED_SLOT_BASE + b,
                    prev_x: 0.0,
                    prev_y: 0.0,
                    prev_radius: 1.2,
                    prev_alpha: 0.0,
                    prev_h_scale: 0.0,
                    prev_arc_u: 0.0,
                    initialized: false,
                });
            }
        }

        let follow_direction = matches!(
            config.custom_tip_angle_dynamics,
            crate::brush::CspAngleDynamicsMode::Direction
                | crate::brush::CspAngleDynamicsMode::InitialDirection
                | crate::brush::CspAngleDynamicsMode::Tilt
        ) || bs.profile != BristleProfilePreset::Round;

        let brush_pressure_lut = config
            .effective_pressure_curve()
            .map(CompiledCurveLut::compile);
        let size_luts = CompiledSensorLuts::from_sensor_with_fallback(
            config.size_sensor.as_ref(),
            brush_pressure_lut.as_ref(),
        );
        let op_luts = CompiledSensorLuts::from_sensor_with_fallback(
            config.opacity_sensor.as_ref(),
            brush_pressure_lut.as_ref(),
        );
        let splay_luts = CompiledSensorLuts::from_sensor_with_fallback(
            config.bristle_splay_sensor.as_ref(),
            brush_pressure_lut.as_ref(),
        );

        Self {
            profile: bs.profile,
            render_mode: config.render_mode,
            settings: bs,
            dry_brush,
            strands,
            underbed,
            brush_pressure_lut,
            size_luts,
            op_luts,
            splay_luts,
            rng: Xoshiro256StarStar::seed_from_u64((stroke_seed as u64) ^ 0x9E37_79B9_7F4A_7C15),
            viewport_zoom: 1.0,
            taper_total_length: None,
            taper_exit_vel_screen: 0.0,
            batch_vel_sum: 0.0,
            batch_vel_count: 0,
            last_taper_factors: CspTaperFactors::default(),
            has_frame: false,
            has_direction: false,
            emitted_motion: false,
            pending_tap: None,
            last_x: 0.0,
            last_y: 0.0,
            last_pressure: 0.5,
            last_width: config.size.max(2.0),
            last_tilt_x: 0.0,
            last_tilt_y: 0.0,
            last_twist: 0.0,
            prev_angle: config.custom_tip_angle.to_radians(),
            tangent_x: 1.0,
            tangent_y: 0.0,
            normal_x: 0.0,
            normal_y: 1.0,
            stroke_distance: 0.0,
            fixed_angle_rad: config.custom_tip_angle.to_radians(),
            follow_direction,
            hybrid_accum_dist: 0.0,
        }
    }

    /// Number of independent bristle strands in this bundle (`4..=64`).
    #[inline]
    pub fn bristle_count(&self) -> usize {
        self.strands.len()
    }

    #[inline]
    pub fn set_viewport_zoom(&mut self, zoom: f32) {
        self.viewport_zoom = zoom.clamp(0.05, 64.0);
    }

    /// Sets finalize taper context (`total_length`, `exit_vel_doc`) for pen-up re-rasterization.
    #[inline]
    pub fn set_finalize_taper(&mut self, total_length: Option<f64>, exit_vel_doc: f64) {
        self.taper_total_length = total_length;
        self.taper_exit_vel_screen = exit_vel_doc * (self.viewport_zoom as f64);
    }

    /// Returns `(avg_screen_velocity, last_taper_factors)` accumulated during the latest batch
    /// and resets the batch velocity accumulator for `GpuNaturalPaintEngine::set_pending_bristle_context`.
    #[inline]
    pub fn take_batch_context(&mut self) -> (f32, CspTaperFactors) {
        let avg_vel = if self.batch_vel_count > 0 {
            self.batch_vel_sum / self.batch_vel_count as f32
        } else {
            0.0
        };
        self.batch_vel_sum = 0.0;
        self.batch_vel_count = 0;
        (avg_vel, self.last_taper_factors)
    }

    #[inline]
    fn compute_splay(&mut self, config: &NativeBrushConfig, pressure: f32, tilt_mag: f32, velocity: f32) -> f32 {
        let splay_strength = self.settings.splay.clamp(0.0, 1.0);
        let stiffness = self.settings.stiffness.clamp(0.0, 1.0);
        let flex = 1.0 - stiffness * 0.45;
        let splay_val = if let Some(ref s) = config.bristle_splay_sensor {
            let r = self.rng.next_f32();
            evaluate_csp_sensor_channels(
                s,
                Some(&self.splay_luts),
                pressure,
                tilt_mag,
                velocity,
                self.stroke_distance,
                r,
                config.sensors_skip_pressure(),
            )
        } else if config.use_pressure {
            self.brush_pressure_lut
                .as_ref()
                .map(|lut| lut.evaluate(pressure.clamp(0.0, 1.0)))
                .unwrap_or(pressure)
        } else {
            0.5
        };
        let p_splay = 1.0 + (splay_val - 0.5) * splay_strength * 0.65 * flex;
        let tilt_splay = if config.use_tilt {
            tilt_mag * config.tilt_scale.max(0.1) * (0.45 + splay_strength * 0.80)
        } else {
            0.0
        };
        (p_splay + tilt_splay).clamp(0.45, 2.6)
    }

    /// Evaluates effective brush diameter matching `BristleRibbonEngine.ts` (without `0.05` taper floor).
    #[inline]
    fn eval_width(
        &mut self,
        config: &NativeBrushConfig,
        pressure: f32,
        tilt_mag: f32,
        velocity: f32,
        taper_size: f32,
    ) -> f32 {
        let size_factor = if let Some(ref s) = config.size_sensor {
            let skip_pressure = !config.use_pressure;
            let min_bound = if config.use_pressure {
                config.min_size_factor.clamp(0.0, 1.0)
            } else {
                0.0
            };
            let r = self.rng.next_f32();
            evaluate_csp_sensor_channels(
                s,
                Some(&self.size_luts),
                pressure,
                tilt_mag,
                velocity,
                self.stroke_distance,
                r,
                skip_pressure,
            )
            .clamp(min_bound, 4.0)
        } else if config.use_pressure {
            let min_f = config.min_size_factor.clamp(0.0, 1.0);
            let curved = self
                .brush_pressure_lut
                .as_ref()
                .map(|lut| lut.evaluate(pressure.clamp(0.0, 1.0)))
                .unwrap_or(pressure.clamp(0.0, 1.0));
            min_f + (1.0 - min_f) * curved
        } else {
            1.0
        };
        let raw_w = config.size * size_factor * taper_size;
        if raw_w.is_finite() {
            raw_w.clamp(0.5, 2048.0)
        } else {
            config.size.clamp(0.5, 2048.0)
        }
    }

    /// Emits a cohesive single-tap dab if the user clicked & released without dragging.
    pub fn flush_pending_tap(
        &mut self,
        config: &NativeBrushConfig,
        out_capsules: &mut Vec<GpuBristleCapsule>,
    ) {
        if self.emitted_motion {
            self.pending_tap = None;
            return;
        }
        let Some(tap) = self.pending_tap.take() else {
            return;
        };
        let is_knife = self.profile == BristleProfilePreset::Knife;
        let splay = self.compute_splay(config, tap.pressure, tap.tilt_mag, 0.0);
        let half_w = tap.width * 0.5 * splay;
        let twist_rad = tap.twist_deg.to_radians();
        let cos_tw = twist_rad.cos();
        let sin_tw = twist_rad.sin();
        let r_nx = self.normal_x * cos_tw - self.normal_y * sin_tw;
        let r_ny = self.normal_x * sin_tw + self.normal_y * cos_tw;
        let tangent_angle = self.tangent_y.atan2(self.tangent_x);
        let flags = if is_knife { 4.0 } else { 0.0 };

        for st in &self.strands {
            let abs_off = st.offset.abs();
            let long_off = (st.start_delay - 0.35) * tap.width * if is_knife { 0.04 } else { 0.25 };
            let bx = tap.x + r_nx * (st.offset * half_w) + self.tangent_x * long_off;
            let by = tap.y + r_ny * (st.offset * half_w) + self.tangent_y * long_off;
            let strand_rad = (st.rel_radius * half_w * 1.45).max(0.85);
            let entry_fade = if is_knife { 1.0 } else { (1.0 - st.start_delay * 0.65).max(0.15) };
            let flank_fade = if is_knife {
                1.0
            } else {
                1.0 - ((abs_off - 0.55).max(0.0) / 0.45).powf(1.5) * 0.55
            };
            let init_alpha = tap.eff_opacity * entry_fade * flank_fade * 0.70;
            if init_alpha <= 0.01 {
                continue;
            }
            let dab_half = (strand_rad * 0.55).max(0.5);
            let sx0 = bx - self.tangent_x * dab_half;
            let sy0 = by - self.tangent_y * dab_half;
            let sx1 = bx + self.tangent_x * dab_half;
            let sy1 = by + self.tangent_y * dab_half;
            let r_eff = strand_rad * (0.7 + 0.3 * entry_fade) * 0.85;
            let h_scale = st.groove_weight * entry_fade * 0.65;

            out_capsules.push(GpuBristleCapsule {
                p0_p1: [sx0, sy0, sx1, sy1],
                geom: [r_eff, r_eff, tap.pressure, init_alpha],
                strand: [st.index as f32, st.offset, flank_fade, flags],
                motion: [0.0, dab_half * 2.0, tap.tilt_mag, tangent_angle],
                phys: [init_alpha, h_scale, h_scale, st.length_factor],
            });
        }

        if self.render_mode == BrushRenderMode::BristleHybrid {
            let mid_idx = (self.strands.len() / 2) as f32;
            out_capsules.push(GpuBristleCapsule {
                p0_p1: [
                    tap.x,
                    tap.y,
                    tap.x + self.tangent_x * 0.5,
                    tap.y + self.tangent_y * 0.5,
                ],
                geom: [half_w, half_w, tap.pressure, tap.eff_opacity * 0.65],
                strand: [mid_idx, 0.0, 1.0, 2.0],
                motion: [0.0, 0.5, tap.tilt_mag, tangent_angle],
                phys: [tap.eff_opacity * 0.65, 0.45, 0.45, 1.0],
            });
        }
    }

    /// Steps the multi-bristle physical simulation across a slice of stabilized stroke points
    /// and emits continuous GPU capsules (`GpuBristleCapsule`) ready for compute pickup + raster.
    pub fn step_points(
        &mut self,
        points: &[StrokePoint],
        config: &NativeBrushConfig,
        out_capsules: &mut Vec<GpuBristleCapsule>,
    ) {
        for &pt in points {
            self.step_single_point(pt, config, out_capsules);
        }
    }

    fn step_single_point(
        &mut self,
        pt: StrokePoint,
        config: &NativeBrushConfig,
        out_capsules: &mut Vec<GpuBristleCapsule>,
    ) {
        let px = pt.x as f32;
        let py = pt.y as f32;
        if !px.is_finite() || !py.is_finite() {
            return;
        }
        let raw_pressure = if pt.pressure.is_finite() {
            pt.pressure
        } else {
            0.5
        };
        let pressure = if config.use_pressure {
            raw_pressure.clamp(0.002, 1.0)
        } else {
            1.0
        };
        let any_tilt = config.use_tilt
            || config.size_sensor.as_ref().is_some_and(|s| s.use_tilt)
            || config.opacity_sensor.as_ref().is_some_and(|s| s.use_tilt)
            || config.bristle_splay_sensor.as_ref().is_some_and(|s| s.use_tilt)
            || config.amount_of_paint_sensor.as_ref().is_some_and(|s| s.use_tilt)
            || config.density_of_paint_sensor.as_ref().is_some_and(|s| s.use_tilt)
            || config.color_stretch_sensor.as_ref().is_some_and(|s| s.use_tilt)
            || config.paint_load_sensor.as_ref().is_some_and(|s| s.use_tilt)
            || config.grain_penetration_sensor.as_ref().is_some_and(|s| s.use_tilt);
        let tilt_x = if any_tilt && pt.tilt_x.is_finite() {
            pt.tilt_x
        } else {
            0.0
        };
        let tilt_y = if any_tilt && pt.tilt_y.is_finite() {
            pt.tilt_y
        } else {
            0.0
        };
        let tilt_mag = if any_tilt {
            compute_csp_tilt_magnitude(tilt_x, tilt_y)
        } else {
            0.0
        };
        let twist_deg = if pt.twist.is_finite() { pt.twist } else { 0.0 };
        let velocity = if pt.velocity.is_finite() {
            ((pt.velocity as f32) * self.viewport_zoom).clamp(0.0, 20.0)
        } else {
            0.0
        };
        self.batch_vel_sum += velocity;
        self.batch_vel_count = self.batch_vel_count.saturating_add(1);

        let taper_factors = config
            .taper
            .as_ref()
            .map(|t| {
                evaluate_csp_taper_factors(
                    t,
                    self.stroke_distance as f64,
                    self.taper_total_length,
                    self.taper_exit_vel_screen,
                )
            })
            .unwrap_or_default();
        self.last_taper_factors = taper_factors;

        let width = self.eval_width(config, pressure, tilt_mag, velocity, taper_factors.size);
        let op_factor = if let Some(ref s) = config.opacity_sensor {
            let r = self.rng.next_f32();
            evaluate_csp_sensor_channels(
                s,
                Some(&self.op_luts),
                pressure,
                tilt_mag,
                velocity,
                self.stroke_distance,
                r,
                config.sensors_skip_pressure(),
            )
        } else {
            1.0
        };
        let eff_opacity = (config.opacity
            * config.flow
            * op_factor
            * taper_factors.opacity
            * taper_factors.density)
            .clamp(0.004, 1.0);

        if !self.has_frame {
            self.has_frame = true;
            self.has_direction = false;
            self.emitted_motion = false;
            self.last_x = px;
            self.last_y = py;
            self.last_pressure = pressure;
            self.last_width = width;
            self.last_tilt_x = tilt_x;
            self.last_tilt_y = tilt_y;
            self.last_twist = twist_deg;
            let a = self.fixed_angle_rad;
            self.prev_angle = a;
            self.tangent_x = a.cos();
            self.tangent_y = a.sin();
            self.normal_x = -self.tangent_y;
            self.normal_y = self.tangent_x;
            self.pending_tap = Some(PendingTap {
                x: px,
                y: py,
                pressure,
                width,
                tilt_mag,
                eff_opacity,
                twist_deg,
            });
            return;
        }

        let dx = px - self.last_x;
        let dy = py - self.last_y;
        let dist = (dx * dx + dy * dy).sqrt();
        if dist < 0.25 {
            return;
        }

        self.emitted_motion = true;
        self.pending_tap = None;

        let is_knife = self.profile == BristleProfilePreset::Knife;
        let is_rake = self.profile == BristleProfilePreset::Rake;
        let is_fan = self.profile == BristleProfilePreset::Fan;
        let avg_w = ((self.last_width + width) * 0.5).max(2.0);
        let init_entry_zone = if is_knife {
            avg_w * 0.2
        } else {
            (avg_w * 0.95).max(18.0)
        };

        // Match pre-Rust adaptive substepping: denser in the staggered entry zone so bristles fade in smoothly,
        // while scaling the upper clamp proportionally on very large brushes (>= 250px) so 1000-2000px
        // bristle brushes don't emit 4x-6x redundant overlapping capsules per segment.
        let max_w_step = (avg_w * 0.12).clamp(26.0, 110.0);
        let width_step = (avg_w * (config.spacing * 2.8).max(0.14)).clamp(4.0, max_w_step);
        let mut target_step = if self.stroke_distance < init_entry_zone * 1.4 {
            width_step.min((init_entry_zone * 0.18).max(3.5))
        } else {
            width_step
        };
        let p_delta = (pressure - self.last_pressure).abs();
        if p_delta > 0.14 {
            target_step = target_step.min((dist / (p_delta * 10.0).ceil()).max(3.5));
        }
        let steps = ((dist / target_step).ceil() as usize).clamp(1, 24);

        let prev_x = self.last_x;
        let prev_y = self.last_y;
        let prev_p = self.last_pressure;
        let prev_w = self.last_width;
        let prev_tx_tilt = self.last_tilt_x;
        let prev_ty_tilt = self.last_tilt_y;
        let prev_tw = self.last_twist;

        let stiffness = self.settings.stiffness.clamp(0.05, 1.0);
        let base_follow = 0.42 + stiffness * 0.58;
        let follow_rate_k = if base_follow >= 0.995 {
            10.0
        } else {
            -(1.0 - base_follow).ln() * 0.42
        };
        let tuft_width_boost = if is_rake {
            1.38
        } else if is_fan {
            1.24
        } else if is_knife {
            1.18
        } else {
            // The solid under-bed carries coverage, so strands stay narrow enough for every
            // bristle groove to survive inside the macro clump ribs (no merged "fabric" hills).
            1.48
        };
        let irreg = self.settings.irregularity.clamp(0.0, 1.0);
        let strand_flags = if is_knife { 4.0 } else { 0.0 };

        for s in 1..=steps {
            let frac = s as f32 / steps as f32;
            let cx = prev_x + dx * frac;
            let cy = prev_y + dy * frac;
            let sp = (prev_p + (pressure - prev_p) * frac).clamp(0.002, 1.0);
            let sw = (prev_w + (width - prev_w) * frac).max(0.5);
            let stx_tilt = prev_tx_tilt + (tilt_x - prev_tx_tilt) * frac;
            let sty_tilt = prev_ty_tilt + (tilt_y - prev_ty_tilt) * frac;
            let st_mag = if any_tilt {
                compute_csp_tilt_magnitude(stx_tilt, sty_tilt)
            } else {
                0.0
            };
            let stw_deg = prev_tw + (twist_deg - prev_tw) * frac;

            let step_dx = dx / steps as f32;
            let step_dy = dy / steps as f32;
            let step_len = dist / steps as f32;
            if step_len < 0.12 {
                continue;
            }
            let slice_prev_arc = self.stroke_distance;
            self.stroke_distance += step_len;
            let slice_follow = if base_follow >= 0.995 {
                1.0
            } else {
                1.0 - (-follow_rate_k * step_len).exp()
            };

            let inst_tx = step_dx / step_len;
            let inst_ty = step_dy / step_len;
            let inst_angle = inst_ty.atan2(inst_tx);
            let entry_zone = if is_knife {
                sw * 0.2
            } else {
                (sw * 0.95).max(18.0)
            };

            let mut signed_turn = 0.0f32;
            if !self.has_direction {
                self.tangent_x = inst_tx;
                self.tangent_y = inst_ty;
                self.prev_angle = inst_angle;
                self.has_direction = true;

                // Re-align initial bristle anchors to the TRUE stroke direction with organic longitudinal stagger!
                let init_nx = -self.tangent_y;
                let init_ny = self.tangent_x;
                let init_splay = self.compute_splay(config, prev_p, st_mag, velocity);
                let init_half_w = (prev_w * 0.5 * init_splay).max(1.0);
                for st in &mut self.strands {
                    let long_stagger = if is_knife {
                        0.0
                    } else {
                        (st.start_delay - 0.35) * prev_w * 0.38
                    };
                    let ix = prev_x + init_nx * (st.offset * init_half_w) + self.tangent_x * long_stagger;
                    let iy = prev_y + init_ny * (st.offset * init_half_w) + self.tangent_y * long_stagger;
                    st.prev_x = ix;
                    st.prev_y = iy;
                    st.lag_x = ix;
                    st.lag_y = iy;
                    let rake_c = if is_rake {
                        if st.offset.abs() < 0.58 { 1.24 } else { 0.86 }
                    } else {
                        1.0
                    };
                    st.prev_radius = (st.rel_radius * init_half_w * tuft_width_boost * rake_c * 0.72).max(0.75);
                    st.prev_alpha = if is_knife { eff_opacity } else { 0.0 };
                    st.prev_h_scale = if is_knife { st.groove_weight } else { 0.0 };
                    st.prev_arc_u = 0.0;
                }
            } else if self.follow_direction {
                // Reversal-safe physical hand-held brush orientation (zero pinwheel on 180° hairpin reversals!)
                let d_theta = wrap_pi(inst_angle - self.prev_angle);
                if d_theta.abs() > std::f32::consts::PI * 0.58 {
                    let flipped_target = if d_theta > 0.0 {
                        d_theta - std::f32::consts::PI
                    } else {
                        d_theta + std::f32::consts::PI
                    };
                    let max_turn = ((step_len / (sw * 0.75).max(12.0)) * 0.55).min(0.28);
                    signed_turn = (flipped_target * 0.35).clamp(-max_turn, max_turn);
                } else {
                    let max_turn =
                        ((step_len / (sw * 0.45).max(8.0)) * (0.45 + stiffness * 0.45)).min(0.35);
                    signed_turn = (d_theta * (0.45 + stiffness * 0.40)).clamp(-max_turn, max_turn);
                }
                let next_angle = self.prev_angle + signed_turn;
                self.prev_angle = next_angle;
                self.tangent_x = next_angle.cos();
                self.tangent_y = next_angle.sin();
            }

            // Base perpendicular normal (rotated by brush angle / barrel twist / tilt azimuth)
            let mut frame_rot = self.fixed_angle_rad + stw_deg.to_radians();
            if config.use_tilt && st_mag > 0.12 {
                let tilt_az = sty_tilt.atan2(stx_tilt);
                let rel_tilt = wrap_pi(tilt_az - self.prev_angle);
                frame_rot += rel_tilt * st_mag * 0.45;
            }
            let cos_r = frame_rot.cos();
            let sin_r = frame_rot.sin();
            let base_nx = -self.tangent_y;
            let base_ny = self.tangent_x;
            self.normal_x = base_nx * cos_r - base_ny * sin_r;
            self.normal_y = base_nx * sin_r + base_ny * cos_r;

            let splay = self.compute_splay(config, sp, st_mag, velocity);
            let half_w = sw * 0.5 * splay;
            let tangent_angle = self.tangent_y.atan2(self.tangent_x);

            // Signed curvature kappa = dTheta / ds -> clamp inner-turn normal offset to prevent fold-over
            let kappa = signed_turn / step_len.max(0.5);
            let abs_kappa = kappa.abs();
            let max_inner_radius = if abs_kappa > 1e-4 {
                (0.85 / abs_kappa).max(3.0)
            } else {
                f32::INFINITY
            };

            // 1. Emit cohesive 5-band flat-ribbon under-bed FIRST (so bristles rasterize & carve ON TOP!)
            //    Slightly recessed behind leading bristle tips so organic staggered hairs always form the end edge!
            if !self.underbed.is_empty() {
                // Adjacent bands' solid cores (55% of the radius) overlap -> one continuous paint
                // body under the bristle clumps at every brush size; the outermost shoulder ends
                // inside the bristle fringe (0.62 + 0.30 = 0.92 half-width) so ragged hairs form the edge.
                let band_rad = (half_w * UNDERBED_BAND_RADIUS).max(1.2);
                let recess = sw * 0.14;
                let bed_cx = cx - self.tangent_x * recess;
                let bed_cy = cy - self.tangent_y * recess;
                let prev_bed_cx = bed_cx - step_dx;
                let prev_bed_cy = bed_cy - step_dy;

                for band in &mut self.underbed {
                    let mut local_band_span = band.raw_band_off * half_w;
                    if kappa * local_band_span > 0.0 && local_band_span.abs() > max_inner_radius {
                        let excess = local_band_span.abs() - max_inner_radius;
                        local_band_span = local_band_span.signum()
                            * local_band_span.abs().min(max_inner_radius + excess * 0.12);
                    }
                    let bx = bed_cx + self.normal_x * local_band_span;
                    let by = bed_cy + self.normal_y * local_band_span;

                    let abs_ub = band.u_band.abs();
                    let band_entry_delay = abs_ub * 0.28;
                    let bed_entry = ((self.stroke_distance
                        - entry_zone * (0.25 + band_entry_delay))
                        / (entry_zone * 0.55).max(8.0))
                        .clamp(0.0, 1.0);
                    let bed_pressure_lift = ((sp - (0.16 + abs_ub * 0.14)) / 0.28).clamp(0.0, 1.0);
                    let bed_touch = smoothstep01(bed_entry / 0.5);
                    let a_cur = (eff_opacity * 0.95 * bed_touch * bed_pressure_lift).clamp(0.0, 0.98);
                    let h_cur = 0.26 * bed_entry * bed_pressure_lift;
                    let bed_contact = (1.0 - abs_ub * 0.25) * (0.30 + 0.70 * bed_entry);

                    if !band.initialized {
                        band.prev_x = prev_bed_cx + self.normal_x * local_band_span;
                        band.prev_y = prev_bed_cy + self.normal_y * local_band_span;
                        band.prev_radius = band_rad;
                        band.prev_alpha = 0.0;
                        band.prev_h_scale = 0.0;
                        band.prev_arc_u = slice_prev_arc;
                        band.initialized = true;
                    }

                    if a_cur > 0.015 || band.prev_alpha > 0.015 {
                        out_capsules.push(GpuBristleCapsule {
                            p0_p1: [band.prev_x, band.prev_y, bx, by],
                            geom: [band.prev_radius, band_rad, sp, a_cur],
                            strand: [
                                band.bristle_idx as f32,
                                band.raw_band_off,
                                bed_contact,
                                1.0, // bit 0: is_underbed
                            ],
                            motion: [band.prev_arc_u, self.stroke_distance, st_mag, tangent_angle],
                            phys: [band.prev_alpha, band.prev_h_scale, h_cur, 1.0],
                        });
                    }

                    band.prev_x = bx;
                    band.prev_y = by;
                    band.prev_radius = band_rad;
                    band.prev_alpha = a_cur;
                    band.prev_h_scale = h_cur;
                    band.prev_arc_u = self.stroke_distance;
                }
            }

            // 2. Advance every physical bristle strand with meander, tuft stagger, flexibility lag,
            //    staggered entry ramp, pressure lift-off, flank feathering & ridge breathing!
            for st in &mut self.strands {
                let raw_off = st.offset;
                let abs_off = raw_off.abs();

                // Organic bristle hair meander along arc length
                let meander = if is_knife {
                    0.0
                } else {
                    (self.stroke_distance * st.wander_freq + st.wander_phase).sin()
                        * (0.028 + irreg * 0.056)
                };
                let mut local_span = (raw_off + meander).clamp(-0.98, 0.98) * half_w;

                // Inner-turn curvature fold clamp
                if kappa * local_span > 0.0 && local_span.abs() > max_inner_radius {
                    let excess = local_span.abs() - max_inner_radius;
                    local_span = local_span.signum()
                        * local_span.abs().min(max_inner_radius + excess * 0.12);
                }

                // Longitudinal brush tuft stagger so start/end & edge hairs sit naturally forward/back
                let long_offset = if is_knife {
                    0.0
                } else {
                    (st.start_delay - 0.45) * sw * if is_rake { 0.36 } else { 0.24 }
                };
                let target_x = cx + self.normal_x * local_span + self.tangent_x * long_offset;
                let target_y = cy + self.normal_y * local_span + self.tangent_y * long_offset;

                // Step-size-invariant flexibility lag
                let bx = st.lag_x + (target_x - st.lag_x) * slice_follow;
                let by = st.lag_y + (target_y - st.lag_y) * slice_follow;
                st.lag_x = bx;
                st.lag_y = by;

                let bdx = bx - st.prev_x;
                let bdy = by - st.prev_y;
                let strand_dist = (bdx * bdx + bdy * bdy).sqrt();

                // Natural bristle width undulation along stroke length
                let width_breath = if is_knife {
                    1.0
                } else {
                    0.88 + 0.18 * (self.stroke_distance * 0.035 + st.wander_phase * 1.7).sin()
                };
                let rake_center_boost = if is_rake {
                    if abs_off < 0.58 { 1.24 } else { 0.86 }
                } else {
                    1.0
                };
                let strand_rad =
                    (st.rel_radius * half_w * tuft_width_boost * rake_center_boost * width_breath)
                        .max(0.75);

                // Staggered organic entry feathering: each bristle fades in at its own arcLength
                let start_gate = st.start_delay * entry_zone * if is_rake { 0.65 } else { 0.52 };
                let entry_ramp = if !is_knife && self.stroke_distance < start_gate + entry_zone * 0.48
                {
                    let t_entry =
                        (self.stroke_distance - start_gate) / (entry_zone * 0.48).max(4.0);
                    if t_entry <= 0.0 {
                        0.0
                    } else if t_entry >= 1.0 {
                        1.0
                    } else {
                        t_entry * t_entry * (3.0 - 2.0 * t_entry)
                    }
                } else {
                    1.0
                };

                // Physical pressure-driven bristle lift-off
                let lift_thresh = (1.0 - st.length_factor) * (0.28 + self.dry_brush * 0.34);
                let contact_lift = if is_knife {
                    1.0
                } else {
                    ((sp - lift_thresh) / 0.36).clamp(0.0, 1.0)
                };
                let smooth_lift = contact_lift * contact_lift * (3.0 - 2.0 * contact_lift);

                // Outer-flank dry-brush feathering: outer edges naturally reveal woven linen tooth!
                let flank_drop = if is_knife {
                    1.0
                } else {
                    1.0 - ((abs_off - 0.62).max(0.0) / 0.38).powf(1.5)
                        * if is_rake { 0.50 } else { 0.68 }
                };

                // Subtle along-stroke ridge modulation so 3D paint crests breathe organically
                let ridge_breath = if is_knife {
                    1.0
                } else {
                    0.84 + 0.22 * (self.stroke_distance * 0.042 + st.wander_phase).sin()
                };

                let contact_env = entry_ramp * smooth_lift;
                // Bristles reach full coverage quickly on touchdown but start *dry*: early contact
                // leaves a thin film broken up by the canvas tooth (crisp ragged starts, no blur).
                let touch = smoothstep01(contact_env / 0.30);
                let eff_alpha = eff_opacity * touch * (0.72 + 0.28 * flank_drop);
                let eff_rad = (strand_rad * (0.62 + 0.38 * contact_env)).max(0.70);
                let eff_h_scale =
                    st.groove_weight * (0.25 + 0.75 * contact_env) * ridge_breath * touch;
                // Paint-contact factor consumed by the GPU pickup as a per-capsule load multiplier
                let contact_load = (1.0 - (1.0 - flank_drop) * 0.40) * (0.22 + 0.78 * contact_env);

                if (eff_alpha > 0.003 || st.prev_alpha > 0.003) && strand_dist > 0.05 {
                    out_capsules.push(GpuBristleCapsule {
                        p0_p1: [st.prev_x, st.prev_y, bx, by],
                        geom: [st.prev_radius, eff_rad, sp, eff_alpha],
                        strand: [st.index as f32, raw_off, contact_load, strand_flags],
                        motion: [st.prev_arc_u, self.stroke_distance, st_mag, tangent_angle],
                        phys: [st.prev_alpha, st.prev_h_scale, eff_h_scale, st.length_factor],
                    });
                }

                st.prev_x = bx;
                st.prev_y = by;
                st.prev_radius = eff_rad;
                st.prev_alpha = eff_alpha;
                st.prev_h_scale = eff_h_scale;
                st.prev_arc_u = self.stroke_distance;
            }

            // 3. BristleHybrid mode: emit textured stamp-modulated hybrid capsules along spine
            //    Loop while accumulated distance >= hybrid_spacing (interpolating back along the
            //    substep chord, capped at 8 stamps/substep with remainder reduced modulo spacing)
            //    so `hybrid_accum_dist` never winds up unboundedly on fast strokes!
            if self.render_mode == BrushRenderMode::BristleHybrid {
                self.hybrid_accum_dist += step_len;
                let hybrid_spacing = (sw * config.spacing.clamp(0.06, 0.5)).max(2.0);
                let mid_idx = (self.strands.len() / 2) as f32;
                let ha = eff_opacity * 0.65;
                let mut emitted = 0u32;
                while self.hybrid_accum_dist >= hybrid_spacing && emitted < 8 {
                    self.hybrid_accum_dist -= hybrid_spacing;
                    emitted += 1;
                    let back_frac = (self.hybrid_accum_dist / step_len.max(1e-4)).clamp(0.0, 1.0);
                    let hx = cx - step_dx * back_frac;
                    let hy = cy - step_dy * back_frac;
                    let h_arc = (self.stroke_distance - step_len * back_frac).max(slice_prev_arc);
                    out_capsules.push(GpuBristleCapsule {
                        p0_p1: [hx, hy, hx + self.tangent_x * 0.5, hy + self.tangent_y * 0.5],
                        geom: [half_w, half_w, sp, ha],
                        strand: [mid_idx, 0.0, 0.85, 2.0], // bit 1: is_hybrid_stamp
                        motion: [slice_prev_arc, h_arc, st_mag, tangent_angle],
                        phys: [ha, 0.48, 0.48, 1.0],
                    });
                }
                if self.hybrid_accum_dist >= hybrid_spacing {
                    self.hybrid_accum_dist %= hybrid_spacing;
                }
            }
        }

        self.last_x = px;
        self.last_y = py;
        self.last_pressure = pressure;
        self.last_width = width;
        self.last_tilt_x = tilt_x;
        self.last_tilt_y = tilt_y;
        self.last_twist = twist_deg;
    }
}
