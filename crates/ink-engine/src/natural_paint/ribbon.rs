//! Continuous UV-Mapped Ribbon Mesh Engine (`ribbon.rs`).
//!
//! Direct native Rust + `wgpu` port of `src/engine/RibbonBrushEngine.ts`:
//! - Continuous UV-mapped ribbon quads along stabilized spline spines with seamless tiling
//! - Exact CSP `angle - 90°` orientation convention & aspect-preserving `tilePeriod`/`ribbonWidth`
//! - Miter clamping (`1.45`) + automatic bevel corner fan subdivision (`> 0.22 rad`)
//! - Anti-bowtie inner-edge clamping so tight 90°/150°/180° hairpin turns never invert triangles
//! - Exact integer tile-U boundary splitting so each tile picks its own `subTip` (`Sequential`,
//!   `Random`, `Reverse`, `RandomNoRepeat`, `Initial`, `Cyclic`) & `flipH`/`flipV` signs cleanly
//! - Supports `RibbonRepeatMode::{Repeat, Reverse, Once}`, `isColorTip`, `isDualToneTip`,
//!   all 9 `CspPaperTextureMode` paper grain blends, AA `0..=3`, and Dual Brush ribbons!

use crate::brush::{
    apply_color_dynamics, compute_csp_tilt_magnitude, evaluate_csp_sensor_channels,
    resolve_tip_flip_signs, select_sub_tip_index, CompiledSensorLuts, CspPaperTextureMode,
    GpuPaperTexture, GpuTipArray, NativeBrushConfig, RibbonRepeatMode, Xoshiro256StarStar,
};
use crate::stroke::{evaluate_csp_taper_factors, CompiledCurveLut, StrokePoint};
use crate::tiles::{TileCoord, TILE_SIZE};
use bytemuck::{Pod, Zeroable};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::f32::consts::PI;
use std::num::NonZeroU64;
use std::sync::{Arc, OnceLock};

const RIBBON_UNIFORM_STRIDE: u64 = 256;

pub const MAX_MITER_RATIO: f32 = 1.45;
pub const BEVEL_ANGLE_THRESHOLD_RAD: f32 = 0.22;
/// Ribbon meshes reach this many pixels past the nominal half width, with the cross UV running
/// past `0..1` to match, so the fragment shader can compute exact coverage of the two long edges.
const RIBBON_EDGE_PAD_PX: f32 = 0.5;

/// Single vertex of a continuous UV-mapped ribbon triangle (`48` bytes).
#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
pub struct RibbonVertex {
    /// Document pixel coordinates `(x, y)`.
    pub doc_pos: [f32; 2],
    /// Local UV `(u, v)` in `[0..1, 0..1]` for the tile segment (already flipped & repeated).
    pub uv: [f32; 2],
    /// Straight sRGB foreground color + effective opacity `[r, g, b, a]`.
    pub fg_alpha: [f32; 4],
    /// `[sub_tip_slice_f, bg_r, bg_g, bg_b]`
    pub sub_bg: [f32; 4],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct RibbonTileUniforms {
    /// `[tile_origin_x, tile_origin_y, tile_span, anti_alias_f]`
    tile_rect: [f32; 4],
    /// `[is_color_tip, is_dual_tone_tip, has_tip_tex, has_paper_tex]`
    flags: [u32; 4],
    /// `[paper_density, paper_mode_u, paper_scale, paper_rot_rad]`
    paper0: [f32; 4],
    /// `[paper_offset_x, paper_offset_y, paper_brightness, paper_contrast]`
    paper1: [f32; 4],
    /// `[paper_invert, emphasize_density, cross_axis_is_u, _pad]`
    paper2: [f32; 4],
}

/// WGSL continuous ribbon triangle renderer writing premultiplied `Rgba16Float` directly into
/// sparse `256×256` stroke tiles.
pub const RIBBON_MESH_WGSL: &str = r#"
struct RibbonTileUniforms {
    tile_rect: vec4<f32>,
    flags: vec4<u32>,
    paper0: vec4<f32>,
    paper1: vec4<f32>,
    paper2: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: RibbonTileUniforms;
@group(0) @binding(1) var tip_array: texture_2d_array<f32>;
@group(0) @binding(2) var paper_tex: texture_2d<f32>;
@group(0) @binding(3) var lin_sampler: sampler;
@group(0) @binding(4) var paper_sampler: sampler;

struct VertIn {
    @location(0) doc_pos: vec2<f32>,
    @location(1) uv: vec2<f32>,
    @location(2) fg_alpha: vec4<f32>,
    @location(3) sub_bg: vec4<f32>,
};

struct VsOut {
    @builtin(position) clip_pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) doc_pos: vec2<f32>,
    @location(2) fg_alpha: vec4<f32>,
    @location(3) sub_bg: vec4<f32>,
};

@vertex
fn vs_main(v: VertIn) -> VsOut {
    let local = (v.doc_pos - u.tile_rect.xy) / max(u.tile_rect.z, 1.0);
    let ndc = vec2<f32>(local.x * 2.0 - 1.0, 1.0 - local.y * 2.0);
    var out: VsOut;
    out.clip_pos = vec4<f32>(ndc, 0.0, 1.0);
    out.uv = v.uv;
    out.doc_pos = v.doc_pos;
    out.fg_alpha = v.fg_alpha;
    out.sub_bg = v.sub_bg;
    return out;
}

fn eval_paper_grain(doc_pos: vec2<f32>, base_alpha: f32) -> f32 {
    if (u.flags.w == 0u || u.paper0.x <= 1e-4) {
        return base_alpha;
    }
    let scale = max(u.paper0.z, 0.05);
    let rot = u.paper0.w;
    let c = cos(rot);
    let s = sin(rot);
    let p_dims = max(vec2<f32>(textureDimensions(paper_tex, 0)), vec2<f32>(1.0));
    let shifted = doc_pos - vec2<f32>(u.paper1.x, u.paper1.y);
    let rx = (shifted.x * c - shifted.y * s) / (p_dims.x * scale);
    let ry = (shifted.x * s + shifted.y * c) / (p_dims.y * scale);
    let p_uv = fract(vec2<f32>(rx, ry));
    let p_lod = max(0.0, log2(1.0 / scale));
    var g = textureSampleLevel(paper_tex, paper_sampler, p_uv, p_lod).r;
    let b_norm = clamp(u.paper1.z * 0.01, -1.0, 1.0);
    let c_norm = clamp(u.paper1.w * 0.01, -0.95, 0.99);
    let contrast = clamp((1.0 + c_norm) / max(0.05, 1.0 - c_norm * 0.85), 0.1, 3.0);
    g = clamp((g - 0.5) * contrast + 0.5 + b_norm * 0.5, 0.0, 1.0);
    if (u.paper2.x > 0.5) {
        g = 1.0 - g;
    }

    let density = clamp(u.paper0.x, 0.0, 1.0);
    let mode = u32(u.paper0.y + 0.5);
    var out_a = base_alpha;
    if (mode == 0u) {
        // Multiply
        out_a = base_alpha * mix(1.0, g, density);
    } else if (mode == 1u) {
        // Subtract (CSP default paper tooth)
        out_a = clamp(base_alpha - (1.0 - g) * density, 0.0, 1.0);
    } else if (mode == 2u) {
        // Compare
        out_a = select(0.0, base_alpha, base_alpha >= (1.0 - g) * density);
    } else if (mode == 3u) {
        // LinearBurn
        out_a = clamp(base_alpha + g * density - density, 0.0, 1.0);
    } else if (mode == 4u) {
        // Height
        let thr = 1.0 - base_alpha;
        out_a = clamp((g - thr) * (1.0 + density * 2.0) + base_alpha * (1.0 - density), 0.0, 1.0);
    } else if (mode == 5u) {
        // Outline
        let edge = 1.0 - abs(g - 0.5) * 2.0;
        out_a = base_alpha * mix(1.0, edge, density);
    } else if (mode == 6u) {
        // Overlay
        let ov = select(1.0 - 2.0 * (1.0 - base_alpha) * (1.0 - g), 2.0 * base_alpha * g, base_alpha < 0.5);
        out_a = mix(base_alpha, ov, density);
    } else if (mode == 7u) {
        // Normal (linear mix toward paper texture density)
        out_a = mix(base_alpha, base_alpha * g, density * 0.85);
    } else if (mode == 8u) {
        // ColorBurn
        let cb = clamp(1.0 - (1.0 - base_alpha) / max(g, 0.08), 0.0, 1.0);
        out_a = mix(base_alpha, cb, density);
    } else {
        out_a = base_alpha * mix(1.0, g, density);
    }
    return clamp(out_a, 0.0, 1.0);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    // Compute screen-space UV derivatives unconditionally in uniform control flow
    let duv_dx = dpdx(in.uv);
    let duv_dy = dpdy(in.uv);
    // Exact pixel coverage of the two long ribbon edges (the along-stroke axis is seamless)
    let cross_is_u = u.paper2.z > 0.5;
    let cross_t = select(in.uv.y, in.uv.x, cross_is_u);
    let cross_grad = select(
        vec2<f32>(duv_dx.y, duv_dy.y),
        vec2<f32>(duv_dx.x, duv_dy.x),
        cross_is_u,
    );
    let width_px = 1.0 / max(length(cross_grad), 1e-5);
    let from_edges_px = vec2<f32>(cross_t, 1.0 - cross_t) * width_px;
    var edge_cov = clamp(
        min(from_edges_px.x, 0.5) + min(from_edges_px.y, 0.5),
        0.0,
        1.0,
    );
    if (u.tile_rect.w < 0.5) {
        edge_cov = select(0.0, 1.0, cross_t >= 0.0 && cross_t <= 1.0);
    }
    if (edge_cov <= 0.0) {
        discard;
    }
    let uv = clamp(in.uv, vec2<f32>(0.0), vec2<f32>(1.0));
    var out_rgb = in.fg_alpha.rgb;
    var mask_a = 1.0;

    if (u.flags.z != 0u) {
        let slice = i32(in.sub_bg.x + 0.5);
        // Anisotropic: tips squeezed by ribbon thickness stay sharp along their long side
        let tex = textureSampleGrad(tip_array, lin_sampler, uv, slice, duv_dx, duv_dy);
        // flags.z == 2u indicates a 1-channel R8Unorm alpha-mask tip (alpha in .r, white RGB);
        // flags.z == 1u indicates a premultiplied Rgba8Unorm tip (unpremultiplied for color/dual-tone).
        let is_r8_tip = (u.flags.z >= 2u);
        let tip_alpha = select(tex.a, tex.r, is_r8_tip);
        let straight = select(
            select(
                vec3<f32>(0.0),
                clamp(tex.rgb / max(tex.a, 1e-5), vec3<f32>(0.0), vec3<f32>(1.0)),
                tex.a > 1e-5,
            ),
            select(vec3<f32>(1.0), vec3<f32>(0.0), u.flags.z == 3u),
            is_r8_tip,
        );
        if (u.flags.x != 0u) {
            // Full-color tip image (`isColorTip`)
            out_rgb = straight;
            mask_a = tip_alpha;
        } else if (u.flags.y != 0u) {
            // Dual-tone tip (`isDualToneTip`: dark luminance -> fg, bright luminance -> bg)
            let lum = dot(straight, vec3<f32>(0.299, 0.587, 0.114));
            out_rgb = mix(in.fg_alpha.rgb, in.sub_bg.yzw, lum);
            mask_a = tip_alpha;
        } else {
            // Alpha mask tip
            mask_a = tip_alpha;
        }
    } else {
        // Analytical soft-edge ribbon strip when no custom tip texture is bound
        let edge_dist = abs(clamp(cross_t, 0.0, 1.0) - 0.5) * 2.0;
        mask_a = 1.0 - smoothstep(0.82, 1.0, edge_dist);
    }

    var final_a = clamp(mask_a * edge_cov * in.fg_alpha.a, 0.0, 1.0);
    final_a = eval_paper_grain(in.doc_pos, final_a);

    // Binary 1-bit manga ink threshold when anti_alias == 0
    if (u.tile_rect.w < 0.5) {
        final_a = select(0.0, 1.0, final_a >= 0.5);
    }
    if (final_a <= 1e-4) {
        discard;
    }
    return vec4<f32>(out_rgb * final_a, final_a);
}
"#;

/// Computed ribbon geometry metrics matching `RibbonBrushEngine.ts` (`angle - 90°` convention).
#[derive(Debug, Clone, Copy)]
pub struct RibbonMetrics {
    pub ribbon_width: f32,
    pub tile_period: f32,
    pub swap_uv_axes: bool,
}

/// Computes aspect-preserving ribbon width and UV tile repeat period from brush size,
/// tip aspect ratio `(tip_w, tip_h)`, `thickness`, `thickness_vertical`, and `custom_tip_angle`.
pub fn compute_ribbon_metrics(
    brush_size: f32,
    thickness: f32,
    thickness_vertical: bool,
    custom_tip_angle_deg: f32,
    tip_w: u32,
    tip_h: u32,
) -> RibbonMetrics {
    let tw = (tip_w.max(1)) as f32;
    let th = (tip_h.max(1)) as f32;
    let base_aspect = tw / th;

    // CSP convention: tip angle 0° means vertical tip axis along stroke normal;
    // `angle - 90°` aligns tip U along stroke tangent when angle is 90° (or 270°).
    let norm_angle = custom_tip_angle_deg.rem_euclid(360.0);
    let rotated_90 =
        ((norm_angle - 90.0).abs() < 45.0) || ((norm_angle - 270.0).abs() < 45.0);

    let eff_thick = thickness.clamp(0.05, 20.0);
    let (mut w_px, mut l_px) = if rotated_90 {
        // Tip X runs along stroke length, tip Y runs across ribbon width
        let width = brush_size;
        let period = (brush_size * base_aspect).max(2.0);
        (width, period)
    } else {
        // Tip Y runs along stroke length, tip X runs across ribbon width
        let width = brush_size;
        let period = (brush_size / base_aspect).max(2.0);
        (width, period)
    };

    if thickness_vertical {
        l_px = (l_px * eff_thick).clamp(2.0, (brush_size * 20.0).max(2.0));
    } else if eff_thick <= 1.0 {
        w_px = (w_px * eff_thick).max(0.5);
    } else {
        // Preserve aspect ratio for CSP thickness > 100% (e.g., Rough Pen 1.5, .sut up to 2000%)
        l_px = (l_px / eff_thick).max(2.0);
    }

    RibbonMetrics {
        ribbon_width: w_px,
        tile_period: l_px,
        swap_uv_axes: !rotated_90,
    }
}

#[derive(Debug, Clone, Copy)]
struct SpineNode {
    x: f32,
    y: f32,
    half_width: f32,
    opacity: f32,
    fg_rgb: [f32; 3],
    arc_len: f32,
    u_coord: f32,
}

/// Stateful incremental continuous ribbon mesh builder with exact integer-tile splitting,
/// bevel corner subdivision, and anti-bowtie guard.
pub struct RibbonMeshBuilder {
    nodes: Vec<SpineNode>,
    /// Incremental unit segment tangent directions (`dirs[i]` = unit vector from `nodes[i]` to `nodes[i+1]`).
    /// Maintained in O(1) per pushed node so `triangulate_range` is strictly `O(new_nodes)`!
    dirs: Vec<(f32, f32)>,
    emitted_seg_count: usize,
    tip_w: u32,
    tip_h: u32,
    sub_tip_count: usize,
    last_sub_tip: usize,
    rng: Xoshiro256StarStar,
    viewport_zoom: f32,
    frozen_stroke_color: Option<[f32; 3]>,
    total_arc_len: f32,
    accum_u: f32,
    tile_meta_cache: Vec<(usize, bool, bool)>, // (sub_tip_idx, flip_h, flip_v) per integer tile index
    /// Pre-compiled CSP sensor LUTs (compiled ONCE on first `push_points`, ZERO per-frame rebuilds!).
    cached_brush_pressure_lut: Option<CompiledCurveLut>,
    cached_size_luts: Option<CompiledSensorLuts>,
    cached_op_luts: Option<CompiledSensorLuts>,
    cached_density_luts: Option<CompiledSensorLuts>,
    luts_initialized: bool,
    /// Incremental geometry + arc-length cache for `RibbonRepeatMode::Once` so UV re-normalization
    /// never recomputes finalized segments' miters, bevels, or positions!
    once_cached_verts: Vec<RibbonVertex>,
    once_vert_arcs: Vec<f32>,
    once_finalized_seg_count: usize,
    once_finalized_vert_count: usize,
}

impl RibbonMeshBuilder {
    pub fn new(tip_w: u32, tip_h: u32, sub_tip_count: usize, seed: u64) -> Self {
        Self {
            nodes: Vec::with_capacity(256),
            dirs: Vec::with_capacity(256),
            emitted_seg_count: 0,
            tip_w: tip_w.max(1),
            tip_h: tip_h.max(1),
            sub_tip_count: sub_tip_count.max(1),
            last_sub_tip: 0,
            rng: Xoshiro256StarStar::seed_from_u64(seed),
            viewport_zoom: 1.0,
            frozen_stroke_color: None,
            total_arc_len: 0.0,
            accum_u: 0.0,
            tile_meta_cache: Vec::new(),
            cached_brush_pressure_lut: None,
            cached_size_luts: None,
            cached_op_luts: None,
            cached_density_luts: None,
            luts_initialized: false,
            once_cached_verts: Vec::new(),
            once_vert_arcs: Vec::new(),
            once_finalized_seg_count: 0,
            once_finalized_vert_count: 0,
        }
    }

    #[inline]
    pub fn set_viewport_zoom(&mut self, zoom: f32) {
        self.viewport_zoom = zoom.clamp(0.05, 64.0);
    }

    /// Appends stabilized spine points and returns newly triangulated [`RibbonVertex`] triangles
    /// plus the touched document AABB. For `RibbonRepeatMode::Once`, call `finish` on finalize.
    pub fn push_points(
        &mut self,
        points: &[StrokePoint],
        config: &NativeBrushConfig,
        out_verts: &mut Vec<RibbonVertex>,
    ) -> Option<(f32, f32, f32, f32)> {
        self.push_points_with_taper(points, config, None, 0.0, out_verts)
    }

    /// Appends stabilized spine points with optional CSP Starting/Ending taper finalize context.
    pub fn push_points_with_taper(
        &mut self,
        points: &[StrokePoint],
        config: &NativeBrushConfig,
        total_length: Option<f64>,
        exit_vel_doc: f64,
        out_verts: &mut Vec<RibbonVertex>,
    ) -> Option<(f32, f32, f32, f32)> {
        if points.is_empty() {
            return None;
        }
        let metrics_unit = compute_ribbon_metrics(
            1.0,
            config.thickness,
            config.thickness_vertical,
            config.custom_tip_angle,
            self.tip_w,
            self.tip_h,
        );
        if !self.luts_initialized {
            self.cached_brush_pressure_lut = config
                .effective_pressure_curve()
                .map(CompiledCurveLut::compile);
            self.cached_size_luts = config.size_sensor.as_ref().map(|s| {
                CompiledSensorLuts::from_sensor_with_fallback(
                    Some(s),
                    self.cached_brush_pressure_lut.as_ref(),
                )
            });
            self.cached_op_luts = config.opacity_sensor.as_ref().map(|s| {
                CompiledSensorLuts::from_sensor_with_fallback(
                    Some(s),
                    self.cached_brush_pressure_lut.as_ref(),
                )
            });
            self.cached_density_luts = config.density_sensor.as_ref().map(|s| {
                CompiledSensorLuts::from_sensor_with_fallback(
                    Some(s),
                    self.cached_brush_pressure_lut.as_ref(),
                )
            });
            if config.dynamics.color_jitter_enabled && !config.dynamics.color_jitter_per_dab {
                self.frozen_stroke_color = Some(apply_color_dynamics(
                    config.fg_color,
                    config.bg_color,
                    &config.dynamics,
                    self.rng.next_f32(),
                    self.rng.next_signed_f32(),
                    self.rng.next_signed_f32(),
                    self.rng.next_signed_f32(),
                    self.rng.next_signed_f32(),
                ));
            }
            self.luts_initialized = true;
        }

        let exit_vel_screen = exit_vel_doc * (self.viewport_zoom as f64);

        for &raw_pt in points {
            // A single NaN / ±Inf input point would poison the spine (arc length, bounds and
            // every later vertex): drop it, and neutralize non-finite sensor channels.
            if !(raw_pt.x.is_finite() && raw_pt.y.is_finite()) {
                continue;
            }
            let mut pt = raw_pt;
            if !pt.pressure.is_finite() {
                pt.pressure = 1.0;
            }
            if !pt.velocity.is_finite() {
                pt.velocity = 0.0;
            }
            if !pt.tilt_x.is_finite() {
                pt.tilt_x = 0.0;
            }
            if !pt.tilt_y.is_finite() {
                pt.tilt_y = 0.0;
            }
            if !pt.twist.is_finite() {
                pt.twist = 0.0;
            }
            if !pt.width.is_finite() {
                pt.width = 0.0;
            }
            let px = pt.x as f32;
            let py = pt.y as f32;
            if !(px.is_finite() && py.is_finite()) {
                continue;
            }
            let pressure = if config.use_pressure {
                pt.pressure.clamp(0.0, 1.0)
            } else {
                1.0
            };
            let raw_sensor_pressure = pt.pressure.clamp(0.0, 1.0);
            let tilt_mag = compute_csp_tilt_magnitude(pt.tilt_x, pt.tilt_y);
            let vel_screen = ((pt.velocity as f32) * self.viewport_zoom).clamp(0.0, 20.0);

            let mut size_f = if let Some(ref s) = config.size_sensor {
                let skip_pressure = !config.use_pressure;
                let base_min = if config.use_pressure {
                    config.min_size_factor.clamp(0.0, 1.0)
                } else {
                    0.0
                };
                evaluate_csp_sensor_channels(
                    s,
                    self.cached_size_luts.as_ref(),
                    pressure,
                    tilt_mag,
                    vel_screen,
                    self.total_arc_len,
                    self.rng.next_f32(),
                    skip_pressure,
                )
                .clamp(base_min, 4.0)
            } else if config.use_pressure {
                let min_f = config.min_size_factor.clamp(0.0, 1.0);
                let curved = self
                    .cached_brush_pressure_lut
                    .as_ref()
                    .map(|lut| lut.evaluate(pressure))
                    .unwrap_or(pressure);
                min_f + (1.0 - min_f) * curved
            } else {
                1.0
            };
            if config.use_tilt && tilt_mag > 0.01 {
                let spread = 1.0 + tilt_mag * (config.tilt_scale.clamp(0.5, 4.0) - 1.0).max(0.0);
                size_f *= spread;
            }

            let taper_factors = config
                .taper
                .as_ref()
                .map(|t| {
                    evaluate_csp_taper_factors(
                        t,
                        self.total_arc_len as f64,
                        total_length,
                        exit_vel_screen,
                    )
                })
                .unwrap_or_default();

            let op_f = if let Some(ref s) = config.opacity_sensor {
                evaluate_csp_sensor_channels(
                    s,
                    self.cached_op_luts.as_ref(),
                    raw_sensor_pressure,
                    tilt_mag,
                    vel_screen,
                    self.total_arc_len,
                    self.rng.next_f32(),
                    config.sensors_skip_pressure(),
                )
            } else {
                1.0
            };
            let dens_f = if let Some(ref s) = config.density_sensor {
                evaluate_csp_sensor_channels(
                    s,
                    self.cached_density_luts.as_ref(),
                    raw_sensor_pressure,
                    tilt_mag,
                    vel_screen,
                    self.total_arc_len,
                    self.rng.next_f32(),
                    config.sensors_skip_pressure(),
                )
            } else {
                1.0
            };

            let brush_size = (config.size * size_f * taper_factors.size).clamp(0.25, 2000.0);
            let half_w = (brush_size * metrics_unit.ribbon_width * 0.5).max(0.25);
            let period = (brush_size * metrics_unit.tile_period).max(2.0);
            // Do NOT multiply `config.opacity` here: `TILE_COMMIT_COMPUTE_WGSL` & `LIVE_STROKE_MERGE_WGSL`
            // apply stroke-level `config.opacity` ONCE (fixing the `opacity^2` double-application bug!).
            let eff_opacity = (config.flow.clamp(0.01, 1.0)
                * config.brush_density.clamp(0.01, 1.0)
                * op_f
                * dens_f
                * taper_factors.opacity
                * taper_factors.density)
                .clamp(0.004, 1.0);

            let fg_rgb = if let Some(frozen) = self.frozen_stroke_color {
                frozen
            } else if config.dynamics.color_jitter_enabled && config.dynamics.color_jitter_per_dab {
                apply_color_dynamics(
                    config.fg_color,
                    config.bg_color,
                    &config.dynamics,
                    self.rng.next_f32(),
                    self.rng.next_signed_f32(),
                    self.rng.next_signed_f32(),
                    self.rng.next_signed_f32(),
                    self.rng.next_signed_f32(),
                )
            } else {
                config.fg_color
            };

            if let Some(last) = self.nodes.last() {
                let dx = px - last.x;
                let dy = py - last.y;
                let d = (dx * dx + dy * dy).sqrt();
                if d < 0.4 {
                    continue;
                }
                self.dirs.push((dx / d.max(1e-5), dy / d.max(1e-5)));
                self.total_arc_len += d;
                // Keep UV aspect ratio locked locally even as pressure changes brush width!
                let avg_period = ((last.half_width * 2.0 / metrics_unit.ribbon_width.max(0.05))
                    * metrics_unit.tile_period
                    + period)
                    * 0.5;
                self.accum_u += d / avg_period.max(2.0);
            }

            self.nodes.push(SpineNode {
                x: px,
                y: py,
                half_width: half_w,
                opacity: eff_opacity,
                fg_rgb,
                arc_len: self.total_arc_len,
                u_coord: self.accum_u,
            });
        }

        // For Repeat & Reverse modes we incrementally emit finalized segments up to `len - 2`
        // (leaving 1 lookahead segment so miter joints stay exact as the next point arrives!).
        if self.nodes.len() < 2 {
            return None;
        }
        if config.ribbon_repeat_mode == RibbonRepeatMode::Once {
            return self.emit_once_incremental(config, metrics_unit.swap_uv_axes, false, out_verts);
        }

        let target_seg_end = if self.nodes.len() >= 3 {
            self.nodes.len() - 2
        } else {
            0
        };

        if target_seg_end <= self.emitted_seg_count {
            return None;
        }

        let start_vert = out_verts.len();
        self.triangulate_range(
            self.emitted_seg_count,
            target_seg_end,
            config,
            metrics_unit.swap_uv_axes,
            out_verts,
            None,
        );
        self.emitted_seg_count = target_seg_end;
        compute_verts_bounds(&out_verts[start_vert..])
    }

    /// Incrementally updates geometry for `RibbonRepeatMode::Once` (triangulating ONLY newly
    /// appended segments + the 1 lookahead tail segment) and re-normalizes ONLY the U coordinate
    /// across cached vertices in O(V) without recomputing any finalized miters or bevels!
    fn emit_once_incremental(
        &mut self,
        config: &NativeBrushConfig,
        swap_uv: bool,
        is_finish: bool,
        out_verts: &mut Vec<RibbonVertex>,
    ) -> Option<(f32, f32, f32, f32)> {
        let total_segs = self.nodes.len().saturating_sub(1);
        if total_segs == 0 {
            return None;
        }
        // Discard only the previous transient tail segment (keeping all finalized segments intact!)
        self.once_cached_verts.truncate(self.once_finalized_vert_count);
        self.once_vert_arcs.truncate(self.once_finalized_vert_count);

        let finalize_end = if is_finish {
            total_segs
        } else {
            total_segs.saturating_sub(1)
        };

        let mut cached_verts = std::mem::take(&mut self.once_cached_verts);
        let mut cached_arcs = std::mem::take(&mut self.once_vert_arcs);

        if finalize_end > self.once_finalized_seg_count {
            self.triangulate_range(
                self.once_finalized_seg_count,
                finalize_end,
                config,
                swap_uv,
                &mut cached_verts,
                Some(&mut cached_arcs),
            );
            self.once_finalized_seg_count = finalize_end;
            self.once_finalized_vert_count = cached_verts.len();
        }
        if total_segs > finalize_end {
            self.triangulate_range(
                finalize_end,
                total_segs,
                config,
                swap_uv,
                &mut cached_verts,
                Some(&mut cached_arcs),
            );
        }

        // Fast O(V) UV-only re-normalization across the full stroke (`u = arc_len / total_arc`)
        let inv_total_arc = 1.0 / self.total_arc_len.max(1e-4);
        let init_ang = self
            .dirs
            .first()
            .map(|d| (d.1 as f64).atan2(d.0 as f64))
            .unwrap_or(0.0);
        let (_, flip_h, _) = self.tile_meta_for(0, init_ang, config);
        for (v, &arc) in cached_verts.iter_mut().zip(cached_arcs.iter()) {
            let mut lu = (arc * inv_total_arc).clamp(0.0, 1.0);
            if flip_h {
                lu = 1.0 - lu;
            }
            if swap_uv {
                v.uv[1] = lu;
            } else {
                v.uv[0] = lu;
            }
        }

        out_verts.clear();
        out_verts.extend_from_slice(&cached_verts);

        self.once_cached_verts = cached_verts;
        self.once_vert_arcs = cached_arcs;
        self.emitted_seg_count = total_segs;
        compute_verts_bounds(out_verts)
    }

    /// Flushes the final lookahead segment on pointer-up (or full stretch for `Once`).
    pub fn finish(
        &mut self,
        config: &NativeBrushConfig,
        out_verts: &mut Vec<RibbonVertex>,
    ) -> Option<(f32, f32, f32, f32)> {
        if self.nodes.len() < 2 {
            return None;
        }
        let metrics_unit = compute_ribbon_metrics(
            1.0,
            config.thickness,
            config.thickness_vertical,
            config.custom_tip_angle,
            self.tip_w,
            self.tip_h,
        );
        if config.ribbon_repeat_mode == RibbonRepeatMode::Once {
            return self.emit_once_incremental(config, metrics_unit.swap_uv_axes, true, out_verts);
        }
        let seg_end = self.nodes.len() - 1;
        if seg_end <= self.emitted_seg_count {
            return None;
        }
        let start_vert = out_verts.len();
        self.triangulate_range(
            self.emitted_seg_count,
            seg_end,
            config,
            metrics_unit.swap_uv_axes,
            out_verts,
            None,
        );
        self.emitted_seg_count = seg_end;
        compute_verts_bounds(&out_verts[start_vert..])
    }

    fn tile_meta_for(
        &mut self,
        tile_idx: usize,
        stroke_angle_rad: f64,
        config: &NativeBrushConfig,
    ) -> (usize, bool, bool) {
        // Bound the per-repeat cache: an absurd `tile_idx` (e.g. from a saturated float cast) would
        // otherwise grow this Vec until OOM. Real strokes stay far below this many tip repeats.
        const MAX_RIBBON_TILE_META: usize = 1 << 20;
        let tile_idx = tile_idx.min(MAX_RIBBON_TILE_META);
        while self.tile_meta_cache.len() <= tile_idx {
            let idx = self.tile_meta_cache.len();
            let sub = select_sub_tip_index(
                self.sub_tip_count,
                config.sub_tip_order,
                idx as u32,
                self.last_sub_tip,
                stroke_angle_rad,
                self.rng.next_f32(),
            );
            self.last_sub_tip = sub;
            let (fh, fv) = resolve_tip_flip_signs(
                config.flip_h,
                config.flip_v,
                idx as u32,
                self.rng.next_f32(),
                self.rng.next_f32(),
            );
            self.tile_meta_cache.push((sub, fh < 0.0, fv < 0.0));
        }
        self.tile_meta_cache[tile_idx]
    }

    #[allow(clippy::type_complexity)]
    fn compute_node_edges(
        nodes: &[SpineNode],
        dirs: &[(f32, f32)],
        idx: usize,
        seg_dir: (f32, f32),
    ) -> ((f32, f32), (f32, f32), bool, (f32, f32)) {
        let n = nodes.len();
        let node = nodes[idx];
        let half_width = node.half_width + RIBBON_EDGE_PAD_PX;
        let norm = (-seg_dir.1, seg_dir.0);
        if idx == 0 || idx + 1 >= n {
            let left = (node.x + norm.0 * half_width, node.y + norm.1 * half_width);
            let right = (node.x - norm.0 * half_width, node.y - norm.1 * half_width);
            return (left, right, false, norm);
        }
        let d0 = dirs[idx - 1];
        let d1 = dirs[idx];
        let n0 = (-d0.1, d0.0);
        let n1 = (-d1.1, d1.0);
        let dot = (d0.0 * d1.0 + d0.1 * d1.1).clamp(-1.0, 1.0);
        let turn_angle = dot.acos();

        if turn_angle > BEVEL_ANGLE_THRESHOLD_RAD || dot < -0.5 {
            let left = (node.x + norm.0 * half_width, node.y + norm.1 * half_width);
            let right = (node.x - norm.0 * half_width, node.y - norm.1 * half_width);
            return (left, right, true, norm);
        }

        let mx = n0.0 + n1.0;
        let my = n0.1 + n1.1;
        let mlen = (mx * mx + my * my).sqrt();
        if mlen < 1e-4 {
            let left = (node.x + norm.0 * half_width, node.y + norm.1 * half_width);
            let right = (node.x - norm.0 * half_width, node.y - norm.1 * half_width);
            return (left, right, true, norm);
        }
        let miter_dir = (mx / mlen, my / mlen);
        let cos_half = (miter_dir.0 * n0.0 + miter_dir.1 * n0.1).max(0.25);
        let miter_len = (half_width / cos_half).min(half_width * MAX_MITER_RATIO);
        let left = (node.x + miter_dir.0 * miter_len, node.y + miter_dir.1 * miter_len);
        let right = (node.x - miter_dir.0 * miter_len, node.y - miter_dir.1 * miter_len);
        (left, right, false, miter_dir)
    }

    fn triangulate_range(
        &mut self,
        seg_start: usize,
        seg_end: usize,
        config: &NativeBrushConfig,
        swap_uv: bool,
        out_verts: &mut Vec<RibbonVertex>,
        mut out_arcs: Option<&mut Vec<f32>>,
    ) {
        let n = self.nodes.len();
        if n < 2 || seg_start >= seg_end {
            return;
        }
        let total_arc = self.total_arc_len.max(1e-4);

        for seg in seg_start..seg_end {
            let a = self.nodes[seg];
            let b = self.nodes[seg + 1];
            let d = self.dirs[seg];
            let (pad_a, pad_b) = (cross_uv_pad(a.half_width), cross_uv_pad(b.half_width));
            let (mut l0, mut r0, _bev0, _) =
                Self::compute_node_edges(&self.nodes, &self.dirs, seg, d);
            let (mut l1, mut r1, bev1, _) =
                Self::compute_node_edges(&self.nodes, &self.dirs, seg + 1, d);

            // Anti-bowtie winding guard: if left or right edge crosses backward along segment tangent,
            // clamp the offending inner corner cleanly to prevent self-intersecting bowtie quads!
            let seg_dx = b.x - a.x;
            let seg_dy = b.y - a.y;
            let l_dot = (l1.0 - l0.0) * seg_dx + (l1.1 - l0.1) * seg_dy;
            if l_dot < 0.0 {
                let mid = ((l0.0 + l1.0) * 0.5, (l0.1 + l1.1) * 0.5);
                l0 = mid;
                l1 = mid;
            }
            let r_dot = (r1.0 - r0.0) * seg_dx + (r1.1 - r0.1) * seg_dy;
            if r_dot < 0.0 {
                let mid = ((r0.0 + r1.0) * 0.5, (r0.1 + r1.1) * 0.5);
                r0 = mid;
                r1 = mid;
            }

            // Compute raw U span for this segment
            let (u0_raw, u1_raw) = if config.ribbon_repeat_mode == RibbonRepeatMode::Once {
                (a.arc_len / total_arc, b.arc_len / total_arc)
            } else {
                (a.u_coord, b.u_coord)
            };

            // Split cleanly across integer tile-U boundaries so multi-subTip & flip transitions
            // happen at exact UV 0/1 seams with zero stretching!
            if !u0_raw.is_finite() || !u1_raw.is_finite() {
                // Degenerate arc length (zero-length stroke / NaN pressure): no valid UVs.
                continue;
            }
            let u_span = (u1_raw - u0_raw).max(1e-6);
            let mut split_ts: Vec<f32> = Vec::with_capacity(4);
            split_ts.push(0.0);
            if config.ribbon_repeat_mode != RibbonRepeatMode::Once {
                let first_int = (u0_raw.floor() as i32).saturating_add(1);
                // A single segment never legitimately spans thousands of tip repeats; bound the
                // loop so a pathological span cannot hang the render thread.
                let last_int = (u1_raw.floor() as i32).min(first_int.saturating_add(4096));
                for k in first_int..=last_int {
                    let t = ((k as f32 - u0_raw) / u_span).clamp(0.0, 1.0);
                    if t > 1e-4 && t < 1.0 - 1e-4 {
                        split_ts.push(t);
                    }
                }
            }
            split_ts.push(1.0);

            for win in split_ts.windows(2) {
                let t0 = win[0];
                let t1 = win[1];
                if t1 - t0 <= 1e-5 {
                    continue;
                }
                let ua = u0_raw + u_span * t0;
                let ub = u0_raw + u_span * t1;
                let tile_idx = (ua + 1e-5).floor().max(0.0) as usize;
                let seg_angle_rad = (d.1 as f64).atan2(d.0 as f64);
                let (sub_tip, flip_h, flip_v) = self.tile_meta_for(tile_idx, seg_angle_rad, config);

                let mut lu0 = (ua - tile_idx as f32).clamp(0.0, 1.0);
                let mut lu1 = (ub - tile_idx as f32).clamp(0.0, 1.0);
                if lu1 < lu0 {
                    lu1 = 1.0;
                }

                // Ping-pong reverse every odd tile when RibbonRepeatMode::Reverse
                if config.ribbon_repeat_mode == RibbonRepeatMode::Reverse && (tile_idx & 1) == 1 {
                    lu0 = 1.0 - lu0;
                    lu1 = 1.0 - lu1;
                }
                if flip_h {
                    lu0 = 1.0 - lu0;
                    lu1 = 1.0 - lu1;
                }
                let cross_uv = |pad: f32| if flip_v { (1.0 + pad, -pad) } else { (-pad, 1.0 + pad) };
                let (v_left0, v_right0) = cross_uv(pad_a + (pad_b - pad_a) * t0);
                let (v_left1, v_right1) = cross_uv(pad_a + (pad_b - pad_a) * t1);

                let pl0 = lerp2(l0, l1, t0);
                let pr0 = lerp2(r0, r1, t0);
                let pl1 = lerp2(l0, l1, t1);
                let pr1 = lerp2(r0, r1, t1);

                let c0 = lerp_rgba(
                    [a.fg_rgb[0], a.fg_rgb[1], a.fg_rgb[2], a.opacity],
                    [b.fg_rgb[0], b.fg_rgb[1], b.fg_rgb[2], b.opacity],
                    t0,
                );
                let c1 = lerp_rgba(
                    [a.fg_rgb[0], a.fg_rgb[1], a.fg_rgb[2], a.opacity],
                    [b.fg_rgb[0], b.fg_rgb[1], b.fg_rgb[2], b.opacity],
                    t1,
                );
                let sub_bg = [
                    sub_tip as f32,
                    config.bg_color[0],
                    config.bg_color[1],
                    config.bg_color[2],
                ];

                let uv_l0 = if swap_uv { [v_left0, lu0] } else { [lu0, v_left0] };
                let uv_r0 = if swap_uv { [v_right0, lu0] } else { [lu0, v_right0] };
                let uv_l1 = if swap_uv { [v_left1, lu1] } else { [lu1, v_left1] };
                let uv_r1 = if swap_uv { [v_right1, lu1] } else { [lu1, v_right1] };

                push_quad(
                    out_verts,
                    RibbonVertex { doc_pos: [pl0.0, pl0.1], uv: uv_l0, fg_alpha: c0, sub_bg },
                    RibbonVertex { doc_pos: [pr0.0, pr0.1], uv: uv_r0, fg_alpha: c0, sub_bg },
                    RibbonVertex { doc_pos: [pl1.0, pl1.1], uv: uv_l1, fg_alpha: c1, sub_bg },
                    RibbonVertex { doc_pos: [pr1.0, pr1.1], uv: uv_r1, fg_alpha: c1, sub_bg },
                );
                if let Some(arcs) = out_arcs.as_deref_mut() {
                    let arc0 = a.arc_len + (b.arc_len - a.arc_len) * t0;
                    let arc1 = a.arc_len + (b.arc_len - a.arc_len) * t1;
                    arcs.extend_from_slice(&[arc0, arc0, arc1, arc0, arc1, arc1]);
                }
            }

            // Soft start and end caps: a one-pixel opacity ramp instead of a stair-stepped cut
            let start_cap = (seg == 0).then_some((a, l0, r0, pad_a, u0_raw, -1.0f32));
            let end_cap = (seg + 1 == self.dirs.len()).then_some((b, l1, r1, pad_b, u1_raw, 1.0f32));
            for (node, l, r, pad, u, outward) in [start_cap, end_cap].into_iter().flatten() {
                if config.anti_alias == 0 {
                    break;
                }
                // The cap continues the tip repeat it is attached to
                let tile_idx = (u - 1e-5 * outward).floor().max(0.0) as usize;
                let angle = (d.1 as f64).atan2(d.0 as f64);
                let (sub_tip, flip_h, flip_v) = self.tile_meta_for(tile_idx, angle, config);
                let mut lu = (u - tile_idx as f32).clamp(0.0, 1.0);
                if config.ribbon_repeat_mode == RibbonRepeatMode::Reverse && (tile_idx & 1) == 1 {
                    lu = 1.0 - lu;
                }
                if flip_h {
                    lu = 1.0 - lu;
                }
                let (v_left, v_right) = if flip_v { (1.0 + pad, -pad) } else { (-pad, 1.0 + pad) };
                let vertex = |p: (f32, f32), v: f32, along: f32, opacity: f32| RibbonVertex {
                    doc_pos: [p.0 + d.0 * along, p.1 + d.1 * along],
                    uv: if swap_uv { [v, lu] } else { [lu, v] },
                    fg_alpha: [node.fg_rgb[0], node.fg_rgb[1], node.fg_rgb[2], opacity],
                    sub_bg: [
                        sub_tip as f32,
                        config.bg_color[0],
                        config.bg_color[1],
                        config.bg_color[2],
                    ],
                };
                push_quad(
                    out_verts,
                    vertex(l, v_left, 0.0, node.opacity),
                    vertex(r, v_right, 0.0, node.opacity),
                    vertex(l, v_left, outward, 0.0),
                    vertex(r, v_right, outward, 0.0),
                );
                if let Some(arcs) = out_arcs.as_deref_mut() {
                    arcs.extend_from_slice(&[node.arc_len; 6]);
                }
            }

            // Emit bevel fan bridge on sharp corners (`seg + 1` joining `dirs[seg]` -> `dirs[seg + 1]`)
            if bev1 && seg + 1 < self.dirs.len() {
                let d0 = self.dirs[seg];
                let d1 = self.dirs[seg + 1];
                let cross = d0.0 * d1.1 - d0.1 * d1.0;
                if cross.abs() > 1e-4 {
                    let n0 = (-d0.1, d0.0);
                    let n1 = (-d1.1, d1.0);
                    // `cross > 0` turns towards the left normal, so the gap opens on the right
                    let outer_sign = if cross > 0.0 { -1.0 } else { 1.0 };
                    let a0 = (n0.1 * outer_sign).atan2(n0.0 * outer_sign);
                    let a1 = (n1.1 * outer_sign).atan2(n1.0 * outer_sign);
                    let raw_delta = a1 - a0;
                    let delta = if raw_delta.is_finite() {
                        (raw_delta + PI).rem_euclid(2.0 * PI) - PI
                    } else {
                        0.0
                    };
                    let steps = ((delta.abs() / BEVEL_ANGLE_THRESHOLD_RAD).ceil() as usize).clamp(1, 8);
                    let tile_idx = (u1_raw + 1e-5).floor().max(0.0) as usize;
                    let bevel_angle_rad = (d0.1 as f64).atan2(d0.0 as f64);
                    let (sub_tip, flip_h, flip_v) =
                        self.tile_meta_for(tile_idx, bevel_angle_rad, config);
                    let mut u_corner = (u1_raw - tile_idx as f32).clamp(0.0, 1.0);
                    if config.ribbon_repeat_mode == RibbonRepeatMode::Reverse && (tile_idx & 1) == 1 {
                        u_corner = 1.0 - u_corner;
                    }
                    if flip_h {
                        u_corner = 1.0 - u_corner;
                    }
                    let v_outer = if (outer_sign > 0.0) ^ flip_v { -pad_b } else { 1.0 + pad_b };
                    let half_width = b.half_width + RIBBON_EDGE_PAD_PX;
                    let v_center = 0.5;
                    let uv_c = if swap_uv { [v_center, u_corner] } else { [u_corner, v_center] };
                    let uv_o = if swap_uv { [v_outer, u_corner] } else { [u_corner, v_outer] };
                    let col = [b.fg_rgb[0], b.fg_rgb[1], b.fg_rgb[2], b.opacity];
                    let sub_bg = [
                        sub_tip as f32,
                        config.bg_color[0],
                        config.bg_color[1],
                        config.bg_color[2],
                    ];
                    let center_v = RibbonVertex {
                        doc_pos: [b.x, b.y],
                        uv: uv_c,
                        fg_alpha: col,
                        sub_bg,
                    };
                    for k in 0..steps {
                        let ang_a = a0 + delta * (k as f32 / steps as f32);
                        let ang_b = a0 + delta * ((k + 1) as f32 / steps as f32);
                        let pa = [b.x + ang_a.cos() * half_width, b.y + ang_a.sin() * half_width];
                        let pb = [b.x + ang_b.cos() * half_width, b.y + ang_b.sin() * half_width];
                        out_verts.push(center_v);
                        out_verts.push(RibbonVertex {
                            doc_pos: pa,
                            uv: uv_o,
                            fg_alpha: col,
                            sub_bg,
                        });
                        out_verts.push(RibbonVertex {
                            doc_pos: pb,
                            uv: uv_o,
                            fg_alpha: col,
                            sub_bg,
                        });
                        if let Some(arcs) = out_arcs.as_deref_mut() {
                            arcs.extend_from_slice(&[b.arc_len, b.arc_len, b.arc_len]);
                        }
                    }
                }
            }
        }
    }
}

/// Cross-UV overshoot matching [`RIBBON_EDGE_PAD_PX`] for a ribbon of this half width.
#[inline]
fn cross_uv_pad(half_width: f32) -> f32 {
    RIBBON_EDGE_PAD_PX * 0.5 / half_width.max(1e-3)
}

#[inline]
fn lerp2(a: (f32, f32), b: (f32, f32), t: f32) -> (f32, f32) {
    (a.0 + (b.0 - a.0) * t, a.1 + (b.1 - a.1) * t)
}

#[inline]
fn lerp_rgba(a: [f32; 4], b: [f32; 4], t: f32) -> [f32; 4] {
    [
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
        a[3] + (b[3] - a[3]) * t,
    ]
}

#[inline]
fn push_quad(
    out: &mut Vec<RibbonVertex>,
    l0: RibbonVertex,
    r0: RibbonVertex,
    l1: RibbonVertex,
    r1: RibbonVertex,
) {
    out.push(l0);
    out.push(r0);
    out.push(l1);
    out.push(r0);
    out.push(r1);
    out.push(l1);
}

fn compute_verts_bounds(verts: &[RibbonVertex]) -> Option<(f32, f32, f32, f32)> {
    if verts.is_empty() {
        return None;
    }
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for v in verts {
        min_x = min_x.min(v.doc_pos[0]);
        min_y = min_y.min(v.doc_pos[1]);
        max_x = max_x.max(v.doc_pos[0]);
        max_y = max_y.max(v.doc_pos[1]);
    }
    Some((min_x - 2.0, min_y - 2.0, max_x + 2.0, max_y + 2.0))
}

/// Computes the set of `256×256` [`TileCoord`]s overlapped by `verts` triangles.
/// Tiles covered by the ribbon triangles, clamped to the `doc_width × doc_height` canvas.
/// Triangles with non-finite vertices (NaN / ±Inf from degenerate input) are skipped: their
/// bounding box would otherwise saturate to `i32::MIN..=i32::MAX` and allocate billions of tiles.
pub fn collect_ribbon_touched_tiles(
    verts: &[RibbonVertex],
    doc_width: u32,
    doc_height: u32,
) -> HashSet<TileCoord> {
    let mut touched = HashSet::new();
    let ts = TILE_SIZE as i32;
    let max_tx = (doc_width.max(1).saturating_sub(1) / TILE_SIZE as u32) as i32;
    let max_ty = (doc_height.max(1).saturating_sub(1) / TILE_SIZE as u32) as i32;
    for tri in verts.as_chunks::<3>().0 {
        if tri
            .iter()
            .any(|v| !v.doc_pos[0].is_finite() || !v.doc_pos[1].is_finite())
        {
            continue;
        }
        let min_x = tri[0].doc_pos[0].min(tri[1].doc_pos[0]).min(tri[2].doc_pos[0]) - 1.0;
        let min_y = tri[0].doc_pos[1].min(tri[1].doc_pos[1]).min(tri[2].doc_pos[1]) - 1.0;
        let max_x = tri[0].doc_pos[0].max(tri[1].doc_pos[0]).max(tri[2].doc_pos[0]) + 1.0;
        let max_y = tri[0].doc_pos[1].max(tri[1].doc_pos[1]).max(tri[2].doc_pos[1]) + 1.0;
        let tx0 = (min_x.floor() as i32).div_euclid(ts).max(0);
        let ty0 = (min_y.floor() as i32).div_euclid(ts).max(0);
        let tx1 = (max_x.ceil() as i32).div_euclid(ts).min(max_tx);
        let ty1 = (max_y.ceil() as i32).div_euclid(ts).min(max_ty);
        if tx0 > tx1 || ty0 > ty1 {
            continue;
        }
        for ty in ty0..=ty1 {
            for tx in tx0..=tx1 {
                touched.insert(TileCoord::new(tx, ty));
            }
        }
    }
    touched
}

pub(crate) struct RibbonCompiledPipelines {
    pipeline_alpha_over: wgpu::RenderPipeline,
    pipeline_max: wgpu::RenderPipeline,
}

/// Compiled `wgpu` render pipeline rendering [`RibbonVertex`] meshes directly into sparse
/// `256×256` `Rgba16Float` stroke tiles (supporting both primary ribbons and Dual Brush ribbons!)
/// with per-tile triangle index binning and cached `BindGroup`s.
pub struct GpuRibbonPipeline {
    bgl: wgpu::BindGroupLayout,
    pipelines: Arc<OnceLock<RibbonCompiledPipelines>>,
    linear_sampler: wgpu::Sampler,
    repeat_sampler: wgpu::Sampler,
    uniform_buf: wgpu::Buffer,
    uniform_cap: usize,
    uniform_buf_gen: u64,
    vert_buf: wgpu::Buffer,
    vert_capacity: usize,
    index_buf: wgpu::Buffer,
    index_capacity: usize,
    uniform_staging: Vec<u8>,
    index_staging: Vec<u32>,
    cached_bg: Option<((u64, u64, u64), wgpu::BindGroup)>,
    pub last_batch_binned_indices: usize,
    pub last_batch_unbinned_indices: usize,
    pub bind_group_rebuilds: u64,
}

impl GpuRibbonPipeline {
    pub fn new(device: &wgpu::Device) -> Self {
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-ribbon-bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: true,
                        min_binding_size: NonZeroU64::new(
                            std::mem::size_of::<RibbonTileUniforms>() as u64,
                        ),
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2Array,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 3,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 4,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        });

        let pipelines = Arc::new(OnceLock::new());

        let linear_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("ink-ribbon-linear-sampler"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Linear,
            anisotropy_clamp: 8,
            ..Default::default()
        });
        let repeat_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("ink-ribbon-repeat-sampler"),
            address_mode_u: wgpu::AddressMode::Repeat,
            address_mode_v: wgpu::AddressMode::Repeat,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Linear,
            ..Default::default()
        });

        let uniform_cap = 64usize;
        let uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-ribbon-uniforms-dyn"),
            size: uniform_cap as u64 * RIBBON_UNIFORM_STRIDE,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let vert_capacity = 4096usize;
        let vert_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-ribbon-verts"),
            size: (vert_capacity * std::mem::size_of::<RibbonVertex>()) as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let index_capacity = 8192usize;
        let index_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-ribbon-binned-indices"),
            size: (index_capacity * std::mem::size_of::<u32>()) as u64,
            usage: wgpu::BufferUsages::INDEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        Self {
            bgl,
            pipelines,
            linear_sampler,
            repeat_sampler,
            uniform_buf,
            uniform_cap,
            uniform_buf_gen: 1,
            vert_buf,
            vert_capacity,
            index_buf,
            index_capacity,
            uniform_staging: Vec::with_capacity(64 * RIBBON_UNIFORM_STRIDE as usize),
            index_staging: Vec::with_capacity(4096),
            cached_bg: None,
            last_batch_binned_indices: 0,
            last_batch_unbinned_indices: 0,
            bind_group_rebuilds: 0,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_shared_pipelines(
        mut self,
        bgl: wgpu::BindGroupLayout,
        pipelines: Arc<OnceLock<RibbonCompiledPipelines>>,
    ) -> Self {
        self.bgl = bgl;
        self.pipelines = pipelines;
        self.cached_bg = None;
        self
    }

    pub(crate) fn prewarm_handles(
        &self,
    ) -> (wgpu::BindGroupLayout, Arc<OnceLock<RibbonCompiledPipelines>>) {
        (self.bgl.clone(), Arc::clone(&self.pipelines))
    }

    pub(crate) fn compile_pipelines(
        device: &wgpu::Device,
        bgl: &wgpu::BindGroupLayout,
    ) -> RibbonCompiledPipelines {
        let _stall = crate::shader_stall::compiling("pipelines");
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-ribbon-mesh-wgsl"),
            source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(RIBBON_MESH_WGSL)),
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-ribbon-pl"),
            bind_group_layouts: &[Some(bgl)],
            immediate_size: 0,
        });

        let vert_layout = wgpu::VertexBufferLayout {
            array_stride: std::mem::size_of::<RibbonVertex>() as wgpu::BufferAddress,
            step_mode: wgpu::VertexStepMode::Vertex,
            attributes: &[
                wgpu::VertexAttribute {
                    offset: 0,
                    shader_location: 0,
                    format: wgpu::VertexFormat::Float32x2,
                },
                wgpu::VertexAttribute {
                    offset: 8,
                    shader_location: 1,
                    format: wgpu::VertexFormat::Float32x2,
                },
                wgpu::VertexAttribute {
                    offset: 16,
                    shader_location: 2,
                    format: wgpu::VertexFormat::Float32x4,
                },
                wgpu::VertexAttribute {
                    offset: 32,
                    shader_location: 3,
                    format: wgpu::VertexFormat::Float32x4,
                },
            ],
        };

        let make_pipe = |label: &str, blend: wgpu::BlendState| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(label),
                layout: Some(&pl),
                vertex: wgpu::VertexState {
                    module: &shader,
                    entry_point: Some("vs_main"),
                    buffers: &[Some(vert_layout.clone())],
                    compilation_options: Default::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &shader,
                    entry_point: Some("fs_main"),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: wgpu::TextureFormat::Rgba16Float,
                        blend: Some(blend),
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                    compilation_options: Default::default(),
                }),
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            })
        };

        let pipeline_alpha_over = make_pipe(
            "ink-ribbon-alpha-over",
            wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING,
        );
        let pipeline_max = make_pipe(
            "ink-ribbon-max",
            wgpu::BlendState {
                color: wgpu::BlendComponent {
                    src_factor: wgpu::BlendFactor::One,
                    dst_factor: wgpu::BlendFactor::One,
                    operation: wgpu::BlendOperation::Max,
                },
                alpha: wgpu::BlendComponent {
                    src_factor: wgpu::BlendFactor::One,
                    dst_factor: wgpu::BlendFactor::One,
                    operation: wgpu::BlendOperation::Max,
                },
            },
        );
        RibbonCompiledPipelines {
            pipeline_alpha_over,
            pipeline_max,
        }
    }

    /// Renders `verts` into a batch of `256×256` `Rgba16Float` target tile views with per-tile
    /// triangle index binning, cached `BindGroup`, and **ONE vertex upload + ONE index upload +
    /// ONE dynamic uniform upload + ONE `CommandEncoder` + ONE `queue.submit`**!
    #[allow(clippy::too_many_arguments)]
    pub fn render_into_tiles_batch(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        targets: &[(TileCoord, &wgpu::TextureView, bool)],
        verts: &[RibbonVertex],
        config: &NativeBrushConfig,
        tip_arr: Option<&GpuTipArray>,
        dummy_tip_view: &wgpu::TextureView,
        paper_tex: Option<&GpuPaperTexture>,
        dummy_paper_view: &wgpu::TextureView,
        use_max_blend: bool,
    ) {
        if verts.is_empty() || targets.is_empty() {
            return;
        }
        if verts.len() > self.vert_capacity {
            self.vert_capacity = verts.len().next_power_of_two();
            self.vert_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-ribbon-verts"),
                size: (self.vert_capacity * std::mem::size_of::<RibbonVertex>()) as u64,
                usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
        }
        queue.write_buffer(&self.vert_buf, 0, bytemuck::cast_slice(verts));

        // 1. Bin triangles strictly into the tiles they overlap (ZERO full-mesh redraw per tile!)
        let mut target_map: HashMap<TileCoord, usize> = HashMap::with_capacity(targets.len());
        for (i, &(coord, _, _)) in targets.iter().enumerate() {
            target_map.insert(coord, i);
        }
        // Bounds of the target tiles: a triangle's tile range is clamped to them, so one huge
        // (or ±Inf / NaN) triangle can never turn the binning loop into billions of iterations.
        let (mut bx0, mut by0, mut bx1, mut by1) = (i32::MAX, i32::MAX, i32::MIN, i32::MIN);
        for &(coord, _, _) in targets {
            bx0 = bx0.min(coord.tx);
            by0 = by0.min(coord.ty);
            bx1 = bx1.max(coord.tx);
            by1 = by1.max(coord.ty);
        }
        let mut tile_bins: Vec<Vec<u32>> = vec![Vec::new(); targets.len()];
        for (tri_idx, tri) in verts.as_chunks::<3>().0.iter().enumerate() {
            if !tri
                .iter()
                .all(|v| v.doc_pos[0].is_finite() && v.doc_pos[1].is_finite())
            {
                continue;
            }
            let min_x = tri[0].doc_pos[0].min(tri[1].doc_pos[0]).min(tri[2].doc_pos[0]) - 1.0;
            let min_y = tri[0].doc_pos[1].min(tri[1].doc_pos[1]).min(tri[2].doc_pos[1]) - 1.0;
            let max_x = tri[0].doc_pos[0].max(tri[1].doc_pos[0]).max(tri[2].doc_pos[0]) + 1.0;
            let max_y = tri[0].doc_pos[1].max(tri[1].doc_pos[1]).max(tri[2].doc_pos[1]) + 1.0;
            // `as i32` saturates for huge finite values, then the range is clamped to targets.
            let tx0 = (min_x.floor() as i32).div_euclid(TILE_SIZE as i32).max(bx0);
            let ty0 = (min_y.floor() as i32).div_euclid(TILE_SIZE as i32).max(by0);
            let tx1 = (max_x.ceil() as i32).div_euclid(TILE_SIZE as i32).min(bx1);
            let ty1 = (max_y.ceil() as i32).div_euclid(TILE_SIZE as i32).min(by1);
            if tx0 > tx1 || ty0 > ty1 {
                continue;
            }
            let base = (tri_idx * 3) as u32;
            for ty in ty0..=ty1 {
                for tx in tx0..=tx1 {
                    if let Some(&t_idx) = target_map.get(&TileCoord::new(tx, ty)) {
                        tile_bins[t_idx].extend_from_slice(&[base, base + 1, base + 2]);
                    }
                }
            }
        }

        self.index_staging.clear();
        let mut tile_ranges: Vec<(u32, u32)> = Vec::with_capacity(targets.len());
        for bin in &tile_bins {
            let start = self.index_staging.len() as u32;
            let count = bin.len() as u32;
            self.index_staging.extend_from_slice(bin);
            tile_ranges.push((start, count));
        }
        self.last_batch_binned_indices = self.index_staging.len();
        self.last_batch_unbinned_indices = targets.len() * verts.len();

        if !self.index_staging.is_empty() {
            if self.index_staging.len() > self.index_capacity {
                self.index_capacity = self.index_staging.len().next_power_of_two().max(8192);
                self.index_buf = device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("ink-ribbon-binned-indices"),
                    size: (self.index_capacity * std::mem::size_of::<u32>()) as u64,
                    usage: wgpu::BufferUsages::INDEX | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                });
            }
            queue.write_buffer(&self.index_buf, 0, bytemuck::cast_slice(&self.index_staging));
        }

        if targets.len() > self.uniform_cap {
            self.uniform_cap = targets.len().next_power_of_two().max(64);
            self.uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-ribbon-uniforms-dyn"),
                size: self.uniform_cap as u64 * RIBBON_UNIFORM_STRIDE,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            self.uniform_buf_gen = self.uniform_buf_gen.saturating_add(1);
        }

        let paper_mode_u = match config.paper_texture_mode {
            CspPaperTextureMode::Multiply => 0.0,
            CspPaperTextureMode::Subtract => 1.0,
            CspPaperTextureMode::Compare | CspPaperTextureMode::HardMix => 2.0,
            CspPaperTextureMode::LinearBurn => 3.0,
            CspPaperTextureMode::Height | CspPaperTextureMode::HeightLinear => 4.0,
            CspPaperTextureMode::Outline => 5.0,
            CspPaperTextureMode::Overlay | CspPaperTextureMode::ColorDodge => 6.0,
            CspPaperTextureMode::Normal => 7.0,
            CspPaperTextureMode::ColorBurn => 8.0,
        };
        let (tip_view, tip_id, has_tip) = match tip_arr {
            Some(t) => (&t.view, t.id, t.tip_mode()),
            None => (dummy_tip_view, 0u64, 0u32),
        };
        let cross_axis_is_u = compute_ribbon_metrics(
            1.0,
            config.thickness,
            config.thickness_vertical,
            config.custom_tip_angle,
            1,
            1,
        )
        .swap_uv_axes;
        let (paper_view, paper_id, has_paper) = match paper_tex {
            Some(p) if config.effective_grain_strength() > 1e-4 => (&p.view, p.id, 1u32),
            _ => (dummy_paper_view, 0u64, 0u32),
        };

        let stride = RIBBON_UNIFORM_STRIDE as usize;
        self.uniform_staging.clear();
        self.uniform_staging.resize(targets.len() * stride, 0u8);
        for (i, &(coord, _, _)) in targets.iter().enumerate() {
            let uniforms = RibbonTileUniforms {
                tile_rect: [
                    (coord.tx * TILE_SIZE as i32) as f32,
                    (coord.ty * TILE_SIZE as i32) as f32,
                    TILE_SIZE as f32,
                    config.anti_alias as f32,
                ],
                flags: [
                    u32::from(config.is_color_tip),
                    u32::from(config.is_dual_tone_tip),
                    has_tip,
                    has_paper,
                ],
                paper0: [
                    config.effective_grain_strength(),
                    paper_mode_u,
                    config.paper_texture_scale.max(0.05),
                    config.paper_texture_rotate.to_radians(),
                ],
                paper1: [
                    config.paper_texture_offset_x,
                    config.paper_texture_offset_y,
                    config.paper_texture_brightness,
                    config.paper_texture_contrast,
                ],
                paper2: [
                    if config.paper_texture_invert { 1.0 } else { 0.0 },
                    if config.emphasize_density { 1.0 } else { 0.0 },
                    if cross_axis_is_u { 1.0 } else { 0.0 },
                    0.0,
                ],
            };
            let src = bytemuck::bytes_of(&uniforms);
            self.uniform_staging[i * stride..i * stride + src.len()].copy_from_slice(src);
        }
        queue.write_buffer(&self.uniform_buf, 0, &self.uniform_staging);

        // Cached BindGroup keyed by (uniform_buf_gen, tip_id, paper_id) — ZERO per-frame churn!
        let bg_key = (self.uniform_buf_gen, tip_id, paper_id);
        if self
            .cached_bg
            .as_ref()
            .map(|(k, _)| *k != bg_key)
            .unwrap_or(true)
        {
            let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("ink-ribbon-bg"),
                layout: &self.bgl,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                            buffer: &self.uniform_buf,
                            offset: 0,
                            size: NonZeroU64::new(std::mem::size_of::<RibbonTileUniforms>() as u64),
                        }),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(tip_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: wgpu::BindingResource::TextureView(paper_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 3,
                        resource: wgpu::BindingResource::Sampler(&self.linear_sampler),
                    },
                    wgpu::BindGroupEntry {
                        binding: 4,
                        resource: wgpu::BindingResource::Sampler(&self.repeat_sampler),
                    },
                ],
            });
            self.cached_bg = Some((bg_key, bg));
            self.bind_group_rebuilds += 1;
        }
        let bg = &self.cached_bg.as_ref().expect("ribbon bg cached").1;

        let compiled = self
            .pipelines
            .get_or_init(|| Self::compile_pipelines(device, &self.bgl));
        let pipeline = if use_max_blend {
            &compiled.pipeline_max
        } else {
            &compiled.pipeline_alpha_over
        };
        let vert_bytes = std::mem::size_of_val(verts) as u64;
        let idx_bytes = (self.index_staging.len() * std::mem::size_of::<u32>()) as u64;

        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ink-ribbon-batch-enc"),
        });
        for (i, &(_, target_view, clear_first)) in targets.iter().enumerate() {
            let (start_idx, count) = tile_ranges[i];
            if count == 0 && !clear_first {
                continue;
            }
            let dyn_off = (i as u32) * (RIBBON_UNIFORM_STRIDE as u32);
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("ink-ribbon-tile-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: target_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: if clear_first {
                            wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT)
                        } else {
                            wgpu::LoadOp::Load
                        },
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            if count > 0 {
                pass.set_pipeline(pipeline);
                pass.set_bind_group(0, bg, &[dyn_off]);
                pass.set_vertex_buffer(0, self.vert_buf.slice(0..vert_bytes));
                pass.set_index_buffer(self.index_buf.slice(0..idx_bytes), wgpu::IndexFormat::Uint32);
                pass.draw_indexed(start_idx..(start_idx + count), 0, 0..1);
            }
        }
        queue.submit(Some(encoder.finish()));
    }

    /// Renders `verts` into a single `256×256` `Rgba16Float` target tile view at `coord`.
    #[allow(clippy::too_many_arguments)]
    pub fn render_into_tile(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        target_view: &wgpu::TextureView,
        coord: TileCoord,
        verts: &[RibbonVertex],
        config: &NativeBrushConfig,
        tip_arr: Option<&GpuTipArray>,
        dummy_tip_view: &wgpu::TextureView,
        paper_tex: Option<&GpuPaperTexture>,
        dummy_paper_view: &wgpu::TextureView,
        clear_first: bool,
        use_max_blend: bool,
    ) {
        self.render_into_tiles_batch(
            device,
            queue,
            &[(coord, target_view, clear_first)],
            verts,
            config,
            tip_arr,
            dummy_tip_view,
            paper_tex,
            dummy_paper_view,
            use_max_blend,
        );
    }
}
